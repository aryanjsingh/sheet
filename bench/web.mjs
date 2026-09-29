// Web page copy fidelity: opens each page in bench/web/, copies it with the browser extension's capture
// script, pastes it into Sheet through the editor's real paste handler, exports the new artboard and
// pixel-diffs it against a screenshot of the original page.
//   node bench/web.mjs [page.html …] [--url https://…]
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const pagesDir = path.join(root, 'bench/web'), out = path.join(root, 'bench/out/web');
await mkdir(out, { recursive: true });
const args = process.argv.slice(2);
const urls = args.filter((a, i) => args[i - 1] === '--url');
const pages = urls.length ? [] : (args.filter(a => a.endsWith('.html')).length ? args.filter(a => a.endsWith('.html')) : ['landing.html', 'dashboard.html']);

// Fixture pages are served over http so their images go through the embed path.
const MIME = { html: 'text/html', png: 'image/png', svg: 'image/svg+xml' };
const files = createServer(async (req, res) => {
  const f = path.join(pagesDir, path.normalize(decodeURIComponent(req.url.split('?')[0])).replace(/^(\.\.[/\\])+/, ''));
  try { const body = await readFile(f); res.writeHead(200, { 'content-type': MIME[path.extname(f).slice(1)] || 'application/octet-stream' }); res.end(body); }
  catch { res.writeHead(404); res.end(); }
}).listen(4391);

const port = 4392, sheet = `http://127.0.0.1:${port}`;
const data = await mkdtemp(path.join(tmpdir(), 'sheet-web-'));
const server = spawn('node', ['src/server/main.mjs'], { cwd: root, env: { ...process.env, PORT: String(port), SHEET_DATA_DIR: data }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((ok, fail) => { server.stdout.on('data', d => String(d).includes('running') && ok()); server.on('exit', c => fail(Error(`server exited ${c}`))); });

const browser = await chromium.launch();
const capture = await readFile(path.join(root, 'extension/capture.js'), 'utf8');
const editor = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const errors = [];
editor.on('pageerror', e => errors.push(e.message));
await editor.goto(sheet);
await editor.waitForSelector('#rail [data-tool]');
const token = await editor.evaluate(async () => (await (await fetch('/api/bootstrap')).json()).token);
const api = (p, init = {}) => fetch(`${sheet}${p}`, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...init.headers } });
const results = [];

try {
  for (const target of [...pages.map(p => ({ name: p.replace(/\.html$/, ''), url: `http://127.0.0.1:4391/${p}` })), ...urls.map(u => ({ name: new URL(u).hostname, url: u }))]) {
    // The extension's content scripts aren't subject to the page's CSP; bypass it here to match.
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, bypassCSP: true });
    const page = await context.newPage();
    try {
    await page.goto(target.url, { waitUntil: 'networkidle', timeout: 60000 }).catch(() => {});
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(urls.length ? 1500 : 200);
    const reference = PNG.sync.read(await page.screenshot({ fullPage: true, animations: 'disabled' }));
    // Stands in for the extension's tab screenshots (WebGL canvases, iframes).
    await page.exposeFunction('__sheetShot', async clip => `data:image/png;base64,${(await page.screenshot({ clip, fullPage: true })).toString('base64')}`);
    await page.addScriptTag({ content: capture });
    const t0 = performance.now();
    const copied = await page.evaluate(() => window.__sheetCapture.page());
    if (process.env.SAVE_HTML) await writeFile(path.join(out, `${target.name}.html`), copied.html);
    const captureMs = Math.round(performance.now() - t0);
    await context.close();

    // Paste into the editor with nothing selected, exactly as ⌘V would.
    const before = await editor.evaluate(() => document.querySelectorAll('.board').length);
    await editor.keyboard.press('Escape'); await editor.keyboard.press('Escape');
    await editor.evaluate(html => { const dt = new DataTransfer(); dt.setData('text/html', html); document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true })); }, copied.html);
    // Done when the new artboard has its layers and the "Pasting…" toast has been replaced.
    await editor.waitForFunction(n => {
      const toast = document.querySelector('#toast');
      if (toast?.classList.contains('error') && toast.classList.contains('show')) return true;
      const boards = document.querySelectorAll('.board');
      return boards.length > n && boards[boards.length - 1].querySelectorAll('[data-id]').length > 1 && !/^Pasting/.test(toast?.textContent || '');
    }, before, { timeout: 120000 });
    const failed = await editor.evaluate(() => { const t = document.querySelector('#toast'); return t.classList.contains('error') && t.classList.contains('show') ? t.textContent : null; });
    if (failed) throw Error(`paste failed: ${failed}`);
    const info = await (await api('/api/tool', { method: 'POST', body: JSON.stringify({ name: 'get_basic_info', args: {} }) })).json();
    const basic = JSON.parse(info.content.filter(c => c.type === 'text').at(-1).text);
    const board = basic.artboards.at(-1);
    const fileId = new URL(basic.url).searchParams.get('file');
    const res = await api(`/api/export?fileId=${fileId}&nodeId=${board.id}&format=png&scale=1x`);
    if (!res.ok) throw Error(`export failed: ${await res.text()}`);
    const pasted = PNG.sync.read(Buffer.from(await res.arrayBuffer()));

    const w = Math.min(reference.width, pasted.width), h = Math.min(reference.height, pasted.height);
    const crop = img => { const o = new PNG({ width: w, height: h }); PNG.bitblt(img, o, 0, 0, w, h, 0, 0); return o; };
    const a = crop(reference), b = crop(pasted), diff = new PNG({ width: w, height: h });
    const mismatched = pixelmatch(a.data, b.data, diff.data, w, h, { threshold: 0.1 });
    // Side by side: original | Sheet | diff.
    const side = new PNG({ width: w * 3, height: h });
    PNG.bitblt(a, side, 0, 0, w, h, 0, 0); PNG.bitblt(b, side, 0, 0, w, h, w, 0); PNG.bitblt(diff, side, 0, 0, w, h, w * 2, 0);
    await writeFile(path.join(out, `${target.name}.png`), PNG.sync.write(side));
    const row = { page: target.name, size: `${reference.width}×${reference.height}`, pasted: `${pasted.width}×${pasted.height}`, layers: copied.nodes, fonts: copied.fonts, kb: Math.round(copied.html.length / 1024), captureMs, mismatchPercent: +(mismatched / (w * h) * 100).toFixed(2) };
    results.push(row);
    console.log(JSON.stringify(row));
    } catch (e) { console.log(JSON.stringify({ page: target.name, error: e.message.split('\n')[0] })); await context.close().catch(() => {}); }
  }
  if (errors.length) console.log('editor errors:', errors);
} finally {
  await browser.close(); files.close(); server.kill('SIGTERM');
}
