import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { chromium } from 'playwright';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { createWorkspace } from '../src/server/workspace.mjs';
import { sheetPaths } from '../src/server/paths.mjs';
import '../src/server/paths.mjs';
import { createFilePreviews } from '../src/server/file-previews.mjs';
import { createBrowser } from '../src/server/browser.mjs';

const pixel = (png, x, y) => [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 3)];
const board = (id, styles, children = []) => ({ id, type: 'artboard', name: id, styles, children });
const rectangle = (id, color) => ({ id, type: 'rectangle', styles: { width: '300px', height: '100px', flexShrink: '0', background: color }, children: [] });

test('file previews preserve arrangement, fit-content bounds, page choice and cache invalidation without editing files', async t => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-previews-'));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  let file = {
    id: 'design-a', updatedAt: '2026-10-07T00:00:00Z', revision: 1, activePageId: 'empty', tokens: [], fonts: [],
    pages: [{ id: 'empty', background: '#888888', children: [] }, {
      id: 'designs', background: '#112233', children: [
        board('fit', { left: '-200px', top: '75px', width: '300px', height: 'fit-content', display: 'flex', flexDirection: 'column' }, [rectangle('red', '#ff0000'), rectangle('green', '#00ff00')]),
        board('fixed', { left: '200px', top: '75px', width: '100px', height: '200px', background: '#0000ff' }),
      ],
    }],
  };
  const fonts = { css: async () => '' };
  const ws = { getFile(id) { if (id !== file.id) throw Error('File not found'); return file; } };
  const previews = createFilePreviews({ ws, fonts, cacheDir });
  t.after(() => previews.close());
  const before = structuredClone(file);
  const [first, concurrent] = await Promise.all([previews.get(file.id), previews.get(file.id)]);
  assert.strictEqual(first, concurrent, 'concurrent requests share one render');
  assert.strictEqual(first, await previews.get(file.id), 'unchanged files use the memory cache');
  assert.deepEqual(file, before, 'rendering never changes saved designs or metadata');
  assert.equal(first.degraded, false);
  const png = PNG.sync.read(first.bytes);
  assert.equal(png.width, 600); assert.equal(png.height, 380);
  assert.deepEqual(pixel(png, 0, 0), [17, 34, 51], 'empty active page falls back to the design page background');
  assert.deepEqual(pixel(png, 50, 130), [255, 0, 0]);
  assert.deepEqual(pixel(png, 50, 230), [0, 255, 0], 'fit-content includes both children');
  assert.deepEqual(pixel(png, 430, 190), [17, 34, 51], 'the original gap between boards stays visible');
  assert.deepEqual(pixel(png, 530, 190), [0, 0, 255], 'negative canvas coordinates do not crop the overview');

  file = structuredClone(file);
  file.pages[1].children[1].styles.background = '#ffffff';
  file.revision++;
  const changed = PNG.sync.read((await previews.get(file.id)).bytes);
  assert.deepEqual(pixel(changed, 530, 190), [255, 255, 255], 'revision changes invalidate the preview');
  assert.equal((await fs.readdir(cacheDir)).length, 1, 'disk cache keeps one latest thumbnail per file');

  const persisted = createFilePreviews({ ws, cacheDir, fonts: { css() { throw Error('disk cache should avoid rendering'); } } });
  t.after(() => persisted.close());
  assert.deepEqual(await persisted.get(file.id), await previews.get(file.id), 'a fresh service reuses the versioned disk cache');
  await assert.rejects(previews.get('missing'), /File not found/);
  await assert.rejects(previews.get(), /fileId is required/);
});

test('empty files return their own blank canvas, and switching pages invalidates the preview', async t => {
  const file = { id: 'blank', updatedAt: '2026-10-07', revision: 0, activePageId: 'first', pages: [
    { id: 'first', background: '#abcdef', children: [] },
    { id: 'second', background: '#123456', children: [] },
  ] };
  const previews = createFilePreviews({ ws: { getFile: () => file }, fonts: { css() { throw Error('empty files do not need fonts'); } } });
  t.after(() => previews.close());
  assert.deepEqual(pixel(PNG.sync.read((await previews.get(file.id)).bytes), 300, 190), [171, 205, 239]);
  file.activePageId = 'second';
  assert.deepEqual(pixel(PNG.sync.read((await previews.get(file.id)).bytes), 300, 190), [18, 52, 86]);
  await previews.close();
  await assert.rejects(previews.get(file.id), /closed/);
});

test('closing previews cancels a stuck font wait and queued renders before a browser starts', { timeout: 2000 }, async t => {
  const file = { id: 'font-wait', updatedAt: 'now', revision: 1, activePageId: 'page', pages: [
    { id: 'page', children: [board('board', { width: '100px', height: '100px', fontFamily: 'Waiting Font' })] },
  ] };
  let rejectFont, started;
  const fontStarted = new Promise(resolve => { started = resolve; });
  const fonts = { css() { started(); return new Promise((_resolve, reject) => { rejectFont = reject; }); } };
  let launches = 0;
  t.mock.method(chromium, 'launch', () => { launches++; throw Error('shutdown must not launch a browser'); });
  const previews = createFilePreviews({ ws: { getFile: () => file }, fonts });
  t.after(() => previews.close());
  const active = assert.rejects(previews.get(file.id), /closed/);
  await fontStarted;
  file.revision++;
  const queued = assert.rejects(previews.get(file.id), /closed/);
  await previews.close();
  await Promise.all([active, queued]);
  assert.equal(launches, 0);
  // A shared font request can reject after the preview service has closed.
  rejectFont(Error('late font failure'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(launches, 0);
});

const simpleFile = (id, styles = {}) => ({ id, updatedAt: '2026-10-07', revision: 1, activePageId: 'page', pages: [
  { id: 'page', background: '#123456', children: [board('board', { width: '100px', height: '100px', background: '#ffffff', ...styles })] },
] });

test('failed or timed-out font requests return uncached PNGs and recover without editing the file', { timeout: 10000 }, async t => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-font-retry-'));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  const file = simpleFile('font-retry', { fontFamily: 'Unknown Family, system-ui' });
  let resolveFont;
  const waiting = new Promise(resolve => { resolveFont = resolve; });
  let css = () => Promise.reject(Error('font service offline'));
  const previews = createFilePreviews({ ws: { getFile: () => file }, fonts: { css: () => css() }, cacheDir, readinessTimeoutMs: 150 });
  t.after(() => previews.close());
  const failed = await previews.get(file.id);
  assert.equal(failed.degraded, true);
  assert.deepEqual(pixel(PNG.sync.read(failed.bytes), 300, 190), [255, 255, 255]);
  css = () => waiting;
  const timedOut = await previews.get(file.id);
  assert.equal(timedOut.degraded, true);
  assert.notStrictEqual(timedOut, failed, 'degraded PNGs bypass memory cache');
  assert.deepEqual(await fs.readdir(cacheDir), [], 'failure and timeout write no cached fallback PNG');
  resolveFont(''); // empty CSS for an unknown family is a legitimate fallback
  const png = PNG.sync.read((await previews.get(file.id)).bytes);
  assert.deepEqual(pixel(png, 300, 190), [255, 255, 255]);
  assert.equal((await fs.readdir(cacheDir)).length, 1);
});

test('strict font resolution failures return a degraded canvas without a permanent fallback', async t => {
  const file = simpleFile('missing-css', { fontFamily: 'Example Web' });
  const fonts = { css: async (_families, options) => { assert.equal(options.strict, true); throw Error('Preview font styles are unavailable'); } };
  const previews = createFilePreviews({ ws: { getFile: () => file }, fonts });
  t.after(() => previews.close());
  const first = await previews.get(file.id), again = await previews.get(file.id);
  assert.equal(first.degraded, true);
  assert.equal(again.degraded, true);
  assert.notStrictEqual(first, again);
  assert.deepEqual(pixel(PNG.sync.read(first.bytes), 300, 190), [255, 255, 255]);
});

test('failed CSS background images return degraded PNGs and render correctly on retry', async t => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-assets-retry-'));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  const image = new PNG({ width: 100, height: 100 });
  for (let i = 0; i < image.data.length; i += 4) image.data.set([255, 0, 0, 255], i);
  const bytes = PNG.sync.write(image);
  let available = false;
  const server = http.createServer((_req, res) => {
    res.writeHead(available ? 200 : 404, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
    res.end(available ? bytes : 'missing');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const file = simpleFile('asset-retry', { backgroundImage: `url(http://127.0.0.1:${server.address().port}/image.png)` });
  const previews = createFilePreviews({ ws: { getFile: () => file }, fonts: { css: async () => '' }, cacheDir });
  t.after(() => previews.close());
  const incomplete = await previews.get(file.id);
  assert.equal(incomplete.degraded, true);
  assert.deepEqual(pixel(PNG.sync.read(incomplete.bytes), 300, 190), [255, 255, 255]);
  assert.deepEqual(await fs.readdir(cacheDir), []);
  available = true;
  assert.deepEqual(pixel(PNG.sync.read((await previews.get(file.id)).bytes), 300, 190), [255, 0, 0]);
  assert.equal((await fs.readdir(cacheDir)).length, 1);
});

test('HTTP 200 with undecodable CSS background or mask bytes cannot cache a fallback preview', async t => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-corrupt-images-'));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  const image = new PNG({ width: 100, height: 100 });
  for (let i = 0; i < image.data.length; i += 4) image.data.set([255, 0, 0, 255], i);
  const valid = PNG.sync.write(image);
  let available = false;
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect.png') {
      res.writeHead(302, { Location: '/asset.png', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      res.end(); return;
    }
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    res.end(available ? valid : Buffer.from('not a PNG'));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = `url(http://127.0.0.1:${server.address().port}/asset.png)`;
  for (const property of ['backgroundImage', 'maskImage']) {
    const file = simpleFile(property, { background: '#ff0000', [property]: url });
    const previews = createFilePreviews({ ws: { getFile: () => file }, fonts: { css: async () => '' }, cacheDir });
    t.after(() => previews.close());
    const before = structuredClone(file);
    const cachedBefore = (await fs.readdir(cacheDir)).length;
    available = false;
    const degraded = await previews.get(file.id);
    assert.equal(degraded.degraded, true, property);
    assert.equal(PNG.sync.read(degraded.bytes).width, 600);
    assert.equal((await fs.readdir(cacheDir)).length, cachedBefore, 'undecodable bytes produce no PNG cache');
    available = true;
    assert.deepEqual(pixel(PNG.sync.read((await previews.get(file.id)).bytes), 300, 190), [255, 0, 0], 'the same unchanged file recovers after valid image bytes arrive');
    assert.deepEqual(file, before);
    await previews.close();
    const redirected = simpleFile(`${property}-redirect`, { background: '#ff0000', [property]: `url(http://127.0.0.1:${server.address().port}/redirect.png)` });
    const redirectPreview = createFilePreviews({ ws: { getFile: () => redirected }, fonts: { css: async () => '' }, cacheDir });
    t.after(() => redirectPreview.close());
    assert.deepEqual(pixel(PNG.sync.read((await redirectPreview.get(redirected.id)).bytes), 300, 190), [255, 0, 0], 'a valid image behind a redirect does not decode the redirect body');
    await redirectPreview.close();
  }
});

test('a stalled image load returns a PNG within one readiness budget without caching it', { timeout: 5000 }, async t => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-stalled-preview-'));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  const server = http.createServer((_req, _res) => {});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const file = simpleFile('stalled-image', { backgroundImage: `url(http://127.0.0.1:${server.address().port}/image.png)` });
  const previews = createFilePreviews({ ws: { getFile: () => file }, fonts: { css: async () => '' }, cacheDir, readinessTimeoutMs: 250 });
  t.after(() => previews.close());
  const started = performance.now(), result = await previews.get(file.id);
  assert.equal(result.degraded, true);
  assert.equal(PNG.sync.read(result.bytes).width, 600);
  assert.ok(performance.now() - started < 2000, 'load/decode/screenshot do not add separate asset timeouts');
  assert.deepEqual(await fs.readdir(cacheDir), []);
});

test('corrupt disk previews regenerate atomically and disk hits bypass a slow render', { timeout: 5000 }, async t => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-disk-previews-'));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  const ready = simpleFile('ready'), slow = simpleFile('slow', { fontFamily: 'Waiting Font' });
  const files = new Map([[ready.id, ready], [slow.id, slow]]);
  const ws = { getFile: id => files.get(id) };
  const seed = createFilePreviews({ ws, fonts: { css: async () => '' }, cacheDir });
  const expected = await seed.get(ready.id);
  await seed.close();
  const name = (await fs.readdir(cacheDir))[0];
  // Damage a PNG chunk while preserving its signature/dimensions.
  const corrupt = Buffer.from(expected.bytes); corrupt[corrupt.length - 5] ^= 255;
  await fs.writeFile(path.join(cacheDir, name), corrupt);
  let resolveFont, started;
  const waiting = new Promise(resolve => { resolveFont = resolve; });
  const fontStarted = new Promise(resolve => { started = resolve; });
  const previews = createFilePreviews({ ws, cacheDir, fonts: { css() { started(); return waiting; } } });
  t.after(() => previews.close());
  assert.deepEqual(await previews.get(ready.id), expected, 'CRC damage is rejected and the PNG regenerated');
  assert.deepEqual((await fs.readdir(cacheDir)), [name], 'atomic write leaves no temporary files');
  const persisted = createFilePreviews({ ws, cacheDir, fonts: { css() { started(); return waiting; } } });
  t.after(() => persisted.close());
  const slowPreview = persisted.get(slow.id);
  await fontStarted;
  let timer;
  try {
    const cached = await Promise.race([persisted.get(ready.id), new Promise((_resolve, reject) => { timer = setTimeout(() => reject(Error('disk hit waited behind font rendering')), 600); })]);
    assert.deepEqual(cached, expected);
  } finally { clearTimeout(timer); resolveFont(''); }
  await slowPreview;
});

test('a renderer crash retries once and later requests recover after disconnection', async t => {
  const launch = chromium.launch.bind(chromium);
  let launches = 0, current;
  t.mock.method(chromium, 'launch', async options => {
    current = await launch(options); launches++;
    if (launches === 1) {
      const original = current.newContext.bind(current), crashed = current;
      t.mock.method(current, 'newContext', async options => {
        const ctx = await original(options), newPage = ctx.newPage.bind(ctx);
        t.mock.method(ctx, 'newPage', async () => {
          const page = await newPage();
          t.mock.method(page, 'screenshot', async () => { await crashed.close(); throw Error('Target page, context or browser has been closed'); });
          return page;
        });
        return ctx;
      });
    }
    return current;
  });
  const file = simpleFile('crash-recovery');
  const previews = createFilePreviews({ ws: { getFile: () => file }, fonts: { css: async () => '' } });
  t.after(() => previews.close());
  assert.deepEqual(pixel(PNG.sync.read((await previews.get(file.id)).bytes), 300, 190), [255, 255, 255]);
  assert.equal(launches, 2, 'the interrupted request recovers with a fresh browser');
  await current.close();
  file.revision++;
  assert.deepEqual(pixel(PNG.sync.read((await previews.get(file.id)).bytes), 300, 190), [255, 255, 255]);
  assert.equal(launches, 3, 'a disconnected browser is not reused on the next request');
});

test('deletion clears live caches, pending renders and orphaned caches from an earlier run', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-deleted-previews-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const ws = await createWorkspace(sheetPaths(dataDir));
  const first = ws.activeFileId, second = (await ws.createFile('Second')).id;
  const cacheDir = path.join(dataDir, '.sheet', 'previews');
  const previews = createFilePreviews({ ws, cacheDir, fonts: { css: async () => '' } });
  t.after(() => previews.close());
  await previews.get(first); await previews.get(second);
  await ws.deleteFile(first);
  await assert.rejects(previews.get(first), /File not found/);
  await previews.close();
  assert.equal((await fs.readdir(cacheDir)).length, 1, 'deletion events remove the deleted thumbnail');
  await ws.deleteFile(second); // deletion while the preview service is stopped
  const restarted = createFilePreviews({ ws, cacheDir, fonts: { css: async () => '' } });
  await restarted.close();
  assert.deepEqual(await fs.readdir(cacheDir), [], 'startup removes old orphaned thumbnails');

  const file = simpleFile('pending-delete', { fontFamily: 'Waiting Font' });
  let exists = true, resolveFont, started;
  const fontStarted = new Promise(resolve => { started = resolve; });
  const events = new EventEmitter();
  const pending = createFilePreviews({ cacheDir, ws: { events, getFile() { if (!exists) throw Error('File not found'); return file; } }, fonts: { css() { started(); return new Promise(resolve => { resolveFont = resolve; }); } } });
  t.after(() => pending.close());
  const request = assert.rejects(pending.get(file.id), /File was deleted|File not found/);
  await fontStarted;
  exists = false; events.emit('change', { op: 'delete', fileId: file.id }); resolveFont('');
  await request; await pending.close();
  assert.deepEqual(await fs.readdir(cacheDir), [], 'the in-flight render cannot write the deleted file back to cache');
  assert.equal(events.listenerCount('change'), 0);
});

test('failed and stalled web fonts show an uncached canvas without extending screenshot waits', { timeout: 6000 }, async t => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-preview-fonts-'));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    if (req.url === '/stalled.woff2') return;
    res.writeHead(404, { 'Content-Type': 'font/woff2', 'Access-Control-Allow-Origin': '*' });
    res.end('missing');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  for (const name of ['missing', 'stalled']) {
    const file = simpleFile(name, { fontFamily: 'Offline Font' });
    file.fonts = [{ family: 'Offline Font', url: `http://127.0.0.1:${server.address().port}/${name}.woff2` }];
    file.pages[0].children[0].children.push({ id: 'text', type: 'text', text: 'Visible fallback', styles: { color: '#000000' }, children: [] });
    const previews = createFilePreviews({ ws: { getFile: () => file }, fonts: { css: async () => '' }, cacheDir, readinessTimeoutMs: 250 });
    t.after(() => previews.close());
    const started = performance.now(), first = await previews.get(file.id), before = requests;
    assert.equal(first.degraded, true, name);
    assert.ok(performance.now() - started < 2000, `${name} font does not extend screenshot's wait`);
    const png = PNG.sync.read(first.bytes);
    assert.equal(png.width, 600);
    assert.deepEqual(pixel(png, 300, 190), [255, 255, 255]);
    assert.ok(png.data.some((value, i) => i % 4 === 0 && value < 10 && png.data[i + 1] < 10 && png.data[i + 2] < 10), 'fallback text remains visible after a failed font');
    assert.equal((await fs.readdir(cacheDir)).length, 0);
    assert.equal((await previews.get(file.id)).degraded, true);
    assert.ok(requests > before, 'a later request retries the unchanged design');
    await previews.close();
  }
});

test('startup removes abandoned temp files for living designs and protects an active atomic write', async t => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-preview-temporary-'));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  const file = simpleFile('living'), ws = { getFile: () => file, list: () => [file] }, fonts = { css: async () => '' };
  const seed = createFilePreviews({ ws, fonts, cacheDir });
  await seed.get(file.id); await seed.close();
  const name = (await fs.readdir(cacheDir))[0], stale = name + '.abandoned.tmp';
  await fs.writeFile(path.join(cacheDir, stale), 'incomplete');
  const restarted = createFilePreviews({ ws, fonts, cacheDir });
  await restarted.close();
  assert.deepEqual(await fs.readdir(cacheDir), [name], 'a living design does not preserve abandoned .tmp files');

  file.revision++;
  let wrote, enumerated;
  const writeStarted = new Promise(resolve => { wrote = resolve; });
  const cleanupEnumerated = new Promise(resolve => { enumerated = resolve; });
  const read = fs.readdir.bind(fs), write = fs.writeFile.bind(fs);
  let firstRead = true, activeSurvived = false;
  t.mock.method(fs, 'readdir', async directory => {
    if (directory !== cacheDir || !firstRead) return read(directory);
    firstRead = false;
    await writeStarted;
    const names = await read(directory);
    enumerated();
    return names;
  });
  t.mock.method(fs, 'writeFile', async (target, bytes, options) => {
    await write(target, bytes, options);
    if (!target.endsWith('.tmp')) return;
    wrote();
    await cleanupEnumerated;
    await new Promise(resolve => setImmediate(resolve));
    activeSurvived = !!await fs.stat(target).catch(() => null);
  });
  const active = createFilePreviews({ ws, fonts, cacheDir });
  t.after(() => active.close());
  const result = await active.get(file.id);
  assert.equal(result.degraded, false);
  await active.close();
  assert.equal(activeSurvived, true, 'startup reconciliation leaves a write owned by this service intact');
  assert.equal((await fs.readdir(cacheDir)).length, 1, 'the protected temp file is atomically renamed and old PNG removed');
});

test('previews share the export Chromium and close only their own context', async t => {
  const launch = chromium.launch.bind(chromium);
  let launches = 0, closes = 0;
  t.mock.method(chromium, 'launch', async options => { launches++; return launch(options); });
  const fonts = { css: async () => '' }, browser = createBrowser(fonts), file = simpleFile('shared');
  const close = browser.close.bind(browser);
  t.mock.method(browser, 'close', async () => { closes++; await close(); });
  t.after(() => browser.close());
  assert.equal(PNG.sync.read(await browser.capture(file, 'board')).width, 100);
  const previews = createFilePreviews({ ws: { getFile: () => file }, fonts, browser });
  t.after(() => previews.close());
  assert.equal(PNG.sync.read((await previews.get(file.id)).bytes).width, 600);
  assert.equal(launches, 1, 'export and Files rendering use one Chromium process');
  await previews.close();
  assert.equal(closes, 0, 'preview shutdown never closes the shared browser');
  assert.equal(PNG.sync.read(await browser.capture(file, 'board')).width, 100, 'export context still works after previews shut down');
  assert.equal(launches, 1);
});

test('a genuine screenshot failure rejects and is not converted to a degraded PNG', async t => {
  const fonts = { css: async () => '' }, browser = createBrowser(fonts), file = simpleFile('failed-screenshot');
  t.after(() => browser.close());
  const open = browser.openPreviewPage.bind(browser);
  let screenshots = 0;
  t.mock.method(browser, 'openPreviewPage', async options => {
    const page = await open(options);
    t.mock.method(page, 'screenshot', async () => { screenshots++; throw Error('Screenshot pixels unavailable'); });
    return page;
  });
  const previews = createFilePreviews({ ws: { getFile: () => file }, fonts, browser });
  t.after(() => previews.close());
  await assert.rejects(previews.get(file.id), /Screenshot pixels unavailable/);
  await assert.rejects(previews.get(file.id), /Screenshot pixels unavailable/);
  assert.equal(screenshots, 2, 'a real render failure remains retryable and uncached');
});
