// Read-only canvas overviews for the Files screen, using the editor's renderer.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createBrowser } from './browser.mjs';
import { PNG } from 'pngjs';
import { isGenericFamily } from '../core/css.mjs';
import { BASE_CSS, esc, familiesIn, fontFaceCSS, renderNode, snapTextWidths, tokenCSS } from '../core/render.mjs';
import { fileSummary, previewPage } from '../core/document.mjs';

const WIDTH = 600, HEIGHT = 380, PADDING = 14;
const CACHE_VERSION = 4;
const hash = value => createHash('sha256').update(value).digest('hex');
const prefixOf = fileId => hash(fileId).slice(0, 16) + '-';
const cacheName = (fileId, key) => prefixOf(fileId) + hash(key).slice(0, 24) + '.png';
const closedError = () => Error('File previews are closed');


export function createFilePreviews({ ws, fonts, origin, cacheDir, browser, readinessTimeoutMs = 5000 } = {}) {
  const cache = new Map(), pending = new Map(), deleted = new Map();
  const shutdown = new AbortController(), activeWrites = new Set();
  const ownsBrowser = !browser;
  browser ||= createBrowser(fonts);
  let queue = Promise.resolve(), maintenance = Promise.resolve(), activePage = null, closed = false, closing = null;

  async function prune(keep, onlyPrefix) {
    if (!cacheDir) return;
    const names = await fs.readdir(cacheDir).catch(() => []);
    await Promise.all(names.filter(name => /^[a-f0-9]{16}-[a-f0-9]{24}\.png(?:\.[\w-]+\.tmp)?$/.test(name)
      && (!onlyPrefix || name.startsWith(onlyPrefix)) && !activeWrites.has(name) && !keep(name)).map(name => fs.rm(path.join(cacheDir, name), { force: true }).catch(() => {})));
  }
  // Reconcile caches left behind while Sheet was closed, without delaying disk hits.
  if (cacheDir && ws.list) {
    maintenance = maintenance.then(() => {
      const living = new Set(ws.list().map(file => prefixOf(file.id)));
      return prune(name => !name.endsWith('.tmp') && living.has(name.slice(0, 17)));
    }).catch(() => {});
  }
  const onChange = ({ op, fileId }) => {
    if (op !== 'delete') return;
    cache.delete(fileId);
    deleted.set(fileId, (deleted.get(fileId) || 0) + 1);
    maintenance = maintenance.then(() => prune(() => false, prefixOf(fileId))).catch(() => {});
  };
  ws.events?.on('change', onChange);

  function check(fileId, epoch) {
    if (closed) throw closedError();
    if ((deleted.get(fileId) || 0) !== epoch) throw Error(`File was deleted: ${fileId}`);
    summaryOf(fileId); // a queued render must never recreate a deleted file's cache
  }

  // Font discovery can wait on several network requests. It must not hold up
  // every card, or delay quitting while no preview browser has even started.
  function fontCSS(families) {
    if (closed) return Promise.reject(closedError());
    if (!families.length) return Promise.resolve({ css: '', degraded: false });
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        shutdown.signal.removeEventListener('abort', abort);
        callback(value);
      };
      const abort = () => finish(reject, closedError());
      const timer = setTimeout(() => finish(resolve, { css: '', degraded: true }), readinessTimeoutMs);
      shutdown.signal.addEventListener('abort', abort, { once: true });
      // Keep handlers attached after timeout/cancellation: the shared font
      // service may still finish or fail after this render has moved on.
      Promise.resolve().then(async () => {
        if (closed) throw closedError();
        // Strict resolution distinguishes unavailable font data from the valid
        // empty CSS returned for system/local/unknown families.
        return fonts.css(families, { strict: true });
      }).then(
        css => finish(resolve, { css, degraded: false }),
        error => finish(closed ? reject : resolve, closed ? closedError() : { css: '', degraded: true }),
      );
    });
  }

  async function render(file, selected) {
    const boards = (selected?.children || []).filter(n => !n.hidden);
    const own = new Set((file.fonts || []).map(f => f.family.toLowerCase()));
    const families = new Set();
    for (const board of boards) familiesIn(board, families);
    const font = boards.length ? await fontCSS([...families].filter(f => !own.has(String(f).toLowerCase()) && !isGenericFamily(f))) : { css: '', degraded: false };
    if (closed) throw closedError();
    const page = await browser.openPreviewPage({ width: WIDTH, height: HEIGHT });
    activePage = page;
    try {
      if (closed) throw closedError();
      let failedResource = font.degraded;
      const imageBodies = [];
      const resource = request => ['image', 'font', 'stylesheet'].includes(request.resourceType());
      page.on('requestfailed', request => { if (resource(request)) failedResource = true; });
      page.on('response', response => {
        if (resource(response.request()) && response.status() >= 400) failedResource = true;
        if (response.request().resourceType() === 'image' && response.status() >= 200 && response.status() < 300) {
          // CSS backgrounds and masks never appear in document.images. Validate
          // their actual response bytes as well; HTTP 200 alone says nothing
          // about whether the browser can decode an image.
          imageBodies.push(response.body().then(bytes => ({ data: bytes.toString('base64'), type: (response.headers()['content-type'] || 'image/png').split(';')[0] }), () => null));
        }
      });
      const html = `<!doctype html><html><head><meta charset="utf-8">${origin ? `<base href="${esc(origin)}/">` : ''}<style>`
        + `${font.css}\n${fontFaceCSS(file.fonts)}\n${tokenCSS(file.tokens)}\n${BASE_CSS}`
        + `html,body{margin:0;width:${WIDTH}px;height:${HEIGHT}px;overflow:hidden;background:${esc(selected?.background || '#1E1E1E')}}`
        + '#preview-plane{position:absolute;left:0;top:0;transform-origin:0 0}.preview-board{position:absolute;display:inline-block}'
        + '</style></head><body><div id="preview-plane">'
        + boards.map(board => `<div class="sheet-root preview-board" style="left:${parseFloat(board.styles?.left) || 0}px;top:${parseFloat(board.styles?.top) || 0}px">${renderNode(board, { ids: true, artboard: true })}</div>`).join('')
        + '</div></body></html>';
      // All asset waits share one deadline, including stylesheet loading and
      // response bodies. An unavailable asset still leaves a useful canvas PNG.
      const deadline = Date.now() + readinessTimeoutMs;
      const remaining = () => Math.max(1, deadline - Date.now());
      try {
        await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: remaining() });
        await page.waitForLoadState('load', { timeout: remaining() });
      } catch (error) {
        if (error.name !== 'TimeoutError') throw error;
        failedResource = true;
      }
      let bodyTimer;
      const delivered = await Promise.race([
        Promise.all(imageBodies),
        new Promise(resolve => { bodyTimer = setTimeout(() => { failedResource = true; resolve([]); }, remaining()); }),
      ]).finally(() => clearTimeout(bodyTimer));
      const ready = await page.evaluate(async ({ delivered, timeout }) => {
        document.body.offsetHeight;
        let timer;
        try {
          return await Promise.race([
            Promise.all([document.fonts.ready, ...[...document.images].map(i => i.decode().then(() => true, () => false)), ...delivered.map(image => {
              if (!image) return false;
              const probe = new Image();
              probe.src = `data:${image.type};base64,${image.data}`;
              return probe.decode().then(() => true, () => false);
            })])
              .then(([, ...images]) => images.every(Boolean) && ![...document.fonts].some(face => face.status === 'error')),
            new Promise(resolve => { timer = setTimeout(() => resolve(false), timeout); }),
          ]);
        } finally { clearTimeout(timer); }
      }, { delivered, timeout: remaining() });
      if (!ready) failedResource = true;
      if (Date.now() >= deadline) {
        failedResource = true;
        await page.evaluate(() => {
          window.stop();
          // Screenshot also waits for fonts.ready. Drop only still-loading
          // faces after the deadline so an offline font cannot extend it.
          for (const face of document.fonts) if (face.status === 'loading') document.fonts.delete(face);
        });
      }
      for (const root of await page.locator('.preview-board').elementHandles()) {
        try { await root.evaluate(snapTextWidths); } finally { await root.dispose(); }
      }
      await page.evaluate(({ width, height, padding }) => {
        const boxes = [...document.querySelectorAll('.preview-board')].map(el => el.getBoundingClientRect()).filter(r => r.width > 0 && r.height > 0);
        if (!boxes.length) return;
        const left = Math.min(...boxes.map(r => r.left)), top = Math.min(...boxes.map(r => r.top));
        const right = Math.max(...boxes.map(r => r.right)), bottom = Math.max(...boxes.map(r => r.bottom));
        const scale = Math.min((width - padding * 2) / (right - left), (height - padding * 2) / (bottom - top));
        const x = (width - (right - left) * scale) / 2 - left * scale;
        const y = (height - (bottom - top) * scale) / 2 - top * scale;
        document.querySelector('#preview-plane').style.transform = `translate(${x}px,${y}px) scale(${scale})`;
        for (const animation of document.getAnimations()) { animation.pause(); animation.currentTime = 0; }
      }, { width: WIDTH, height: HEIGHT, padding: PADDING });
      const bytes = await page.screenshot({ type: 'png', animations: 'disabled', clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT } });
      return { bytes, degraded: failedResource };
    } finally {
      if (activePage === page) activePage = null;
      await page.close().catch(() => {});
    }
  }

  function remember(fileId, key, bytes) {
    cache.delete(fileId);
    const result = { bytes, degraded: false };
    cache.set(fileId, { key, result });
    if (cache.size > 64) cache.delete(cache.keys().next().value);
    return result;
  }

  async function readCache(name) {
    if (!cacheDir) return null;
    const target = path.join(cacheDir, name);
    try {
      const stat = await fs.stat(target);
      if (stat.size > 4_000_000) throw Error('Oversized preview');
      const bytes = await fs.readFile(target);
      if (bytes.length < 24 || bytes.readUInt32BE(16) !== WIDTH || bytes.readUInt32BE(20) !== HEIGHT) throw Error('Invalid preview dimensions');
      const png = PNG.sync.read(bytes); // validate chunks and CRCs, not just the file signature
      if (png.width !== WIDTH || png.height !== HEIGHT) throw Error('Invalid preview dimensions');
      return bytes;
    } catch (error) {
      if (error.code !== 'ENOENT') await fs.rm(target, { force: true }).catch(() => {});
      return null;
    }
  }

  async function writeCache(name, bytes, fileId, epoch) {
    if (!cacheDir) return;
    const target = path.join(cacheDir, name), temporaryName = name + `.${randomUUID()}.tmp`, temporary = path.join(cacheDir, temporaryName);
    activeWrites.add(temporaryName);
    try {
      check(fileId, epoch);
      await fs.mkdir(cacheDir, { recursive: true });
      await fs.writeFile(temporary, bytes, { mode: 0o600 });
      check(fileId, epoch);
      await fs.rename(temporary, target);
      if ((deleted.get(fileId) || 0) !== epoch) { await fs.rm(target, { force: true }); return; }
      await prune(other => other === name, prefixOf(fileId));
    } catch {} // cache failures never hide a successfully rendered design
    finally {
      await fs.rm(temporary, { force: true }).catch(() => {});
      activeWrites.delete(temporaryName);
    }
  }

  // A cached card must not load the whole design from disk.
  const summaryOf = fileId => ws.summary ? ws.summary(fileId) : fileSummary(ws.getFile(fileId));
  function get(fileId) {
    if (closed) return Promise.reject(closedError());
    // Require an explicit id so a stale Files card never previews the active file instead.
    if (!fileId) return Promise.reject(Error('A fileId is required'));
    let info;
    try { info = summaryOf(fileId); } catch (e) { return Promise.reject(e); }
    const selected = info.preview;
    const key = JSON.stringify([CACHE_VERSION, info.id, info.updatedAt, info.revision, selected?.id, selected?.background]);
    const epoch = deleted.get(fileId) || 0;
    const pendingKey = `${key}:${epoch}`;
    const cached = cache.get(fileId);
    if (cached?.key === key) {
      cache.delete(fileId); cache.set(fileId, cached);
      return Promise.resolve(cached.result);
    }
    if (pending.has(pendingKey)) return pending.get(pendingKey);
    const job = (async () => {
      const name = cacheName(fileId, key);
      const disk = await readCache(name); // disk hits bypass another file's slow render
      check(fileId, epoch);
      if (disk) return remember(fileId, key, disk);
      const rendering = queue.then(async () => {
        check(fileId, epoch);
        const snapshot = structuredClone(ws.getFile(fileId));
        const selectedPage = snapshot.pages.find(p => p.id === selected?.id) || previewPage(snapshot);
        let result;
        try { result = await render(snapshot, selectedPage); }
        catch (error) {
          if (closed || !/closed|crash|disconnected/i.test(error.message)) throw error;
          await browser.resetPreviewContext();
          check(fileId, epoch);
          result = await render(snapshot, selectedPage); // recover one crashed renderer
        }
        check(fileId, epoch);
        if (result.degraded) return result; // show available assets, retry on a later visit
        await writeCache(name, result.bytes, fileId, epoch);
        check(fileId, epoch);
        return remember(fileId, key, result.bytes);
      });
      queue = rendering.catch(() => {}); // one render at a time, even when many cards load together
      return rendering;
    })();
    pending.set(pendingKey, job);
    job.then(() => pending.delete(pendingKey), () => pending.delete(pendingKey));
    return job;
  }

  function close() {
    if (closing) return closing;
    closed = true;
    shutdown.abort();
    ws.events?.off('change', onChange);
    cache.clear();
    closing = (async () => {
      await activePage?.close().catch(() => {});
      await browser.resetPreviewContext();
      await Promise.allSettled([...pending.values()]);
      if (ownsBrowser) await browser.close();
      await maintenance;
    })();
    return closing;
  }

  return { get, close };
}
