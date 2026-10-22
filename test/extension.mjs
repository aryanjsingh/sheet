// Browser extension, end to end: load it into Chromium, copy a page from the popup and an element with the picker,
// then paste both into a running Sheet editor with ⌘V. Run with `npm run test:extension`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// A copy with host access: in real use, clicking the toolbar button grants activeTab, which a test can't click.
const extension = await mkdtemp(path.join(tmpdir(), 'sheet-extension-'));
await cp(path.join(root, 'extension'), extension, { recursive: true });
const manifest = JSON.parse(await readFile(path.join(extension, 'manifest.json'), 'utf8'));
await writeFile(path.join(extension, 'manifest.json'), JSON.stringify({ ...manifest, permissions: [...manifest.permissions, 'tabs'], host_permissions: ['http://127.0.0.1/*'] }));
const pass = m => console.log(`  ✓ ${m}`);

const MIME = { html: 'text/html', png: 'image/png', svg: 'image/svg+xml' };
const files = createServer(async (req, res) => {
  const f = path.join(root, 'bench/web', path.basename(decodeURIComponent(req.url.split('?')[0])));
  try { const b = await readFile(f); res.writeHead(200, { 'content-type': MIME[path.extname(f).slice(1)] || 'application/octet-stream' }); res.end(b); }
  catch { res.writeHead(404); res.end(); }
}).listen(4394);

const port = 4395, sheet = `http://127.0.0.1:${port}`;
const server = spawn('node', ['src/server/main.mjs'], { cwd: root, env: { ...process.env, PORT: String(port), SHEET_DATA_DIR: await mkdtemp(path.join(tmpdir(), 'sheet-ext-')) }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((ok, fail) => { server.stdout.on('data', d => String(d).includes('running') && ok()); server.on('exit', c => fail(Error(`server exited ${c}`))); });

const context = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  viewport: { width: 1280, height: 800 },
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
await context.grantPermissions(['clipboard-read', 'clipboard-write']);
const errors = [];
try {
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  pass(`extension loads (${manifest.name})`);

  const site = await context.newPage();
  await site.goto('http://127.0.0.1:4394/landing.html');
  await site.bringToFront();
  const tabId = await worker.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id);

  const editor = await context.newPage();
  editor.on('pageerror', e => errors.push(e.message));
  await editor.goto(sheet);
  await editor.waitForSelector('#rail [data-tool]');
  const boards = () => editor.evaluate(() => [...document.querySelectorAll('.board')].map(b => ({ name: document.querySelector(`[data-board-label="${CSS.escape(b.dataset.board)}"] .label-text`).textContent, layers: b.querySelectorAll('[data-id]').length })));

  // The popup, pointed at the site's tab (a popup opened as a page would otherwise target itself).
  const popup = await context.newPage();
  await popup.addInitScript(tab => { const query = chrome.tabs.query.bind(chrome.tabs); chrome.tabs.query = async q => q?.active ? [await chrome.tabs.get(tab)] : query(q); }, tabId);
  await popup.goto(`chrome-extension://${id}/popup.html`);
  await popup.bringToFront();
  await popup.locator('[data-mode="page"]').click();
  await popup.waitForFunction(() => /Copied|Couldn|can’t/.test(document.getElementById('status').textContent), null, { timeout: 60000 });
  const status = await popup.locator('#status').textContent();
  assert.match(status, /^Copied 1280 × \d+, \d+ layers/, status);
  pass(`popup copies the full page: "${status}"`);

  await editor.bringToFront();
  await editor.locator('#canvas').click({ position: { x: 600, y: 300 } });
  await editor.keyboard.press('Escape');
  await editor.keyboard.press('ControlOrMeta+V');
  await editor.waitForFunction(() => { const b = document.querySelectorAll('.board'); return b.length === 1 && b[0].querySelectorAll('[data-id]').length > 50 && !/^Pasting/.test(document.querySelector('#toast').textContent); }, null, { timeout: 60000 });
  const [page] = await boards();
  assert.match(page.name, /^Harbor/);
  pass(`⌘V in Sheet makes an artboard "${page.name}" with ${page.layers} layers`);

  // The element picker: hover a card, click it, paste.
  await site.bringToFront();
  await worker.evaluate(tab => chrome.scripting.executeScript({ target: { tabId: tab }, files: ['capture.js', 'picker.js'] }), tabId);
  const card = site.locator('.card').nth(1);
  await card.hover({ position: { x: 8, y: 8 } }); // the card's own padding, not its heading
  await site.waitForTimeout(150);
  await card.click({ position: { x: 8, y: 8 } });
  await site.waitForFunction(() => /Copied|Couldn/.test(document.getElementById('__sheet-picker')?.shadowRoot.querySelector('.bar')?.textContent || ''), null, { timeout: 30000 });
  pass('picker copies the clicked element');
  await editor.bringToFront();
  await editor.keyboard.press('Escape');
  await editor.keyboard.press('ControlOrMeta+V');
  await editor.waitForFunction(() => document.querySelectorAll('.board').length === 2 && !/^Pasting/.test(document.querySelector('#toast').textContent), null, { timeout: 30000 });
  const picked = (await boards())[1];
  assert.match(picked.name, /div\.card/);
  assert.ok(picked.layers >= 5, `card has its layers (${picked.layers})`);
  pass(`the element pastes as its own artboard "${picked.name}"`);

  assert.deepEqual(errors, []);
  pass('no editor errors');
} finally {
  await context.close();
  files.close();
  server.kill('SIGTERM');
}
