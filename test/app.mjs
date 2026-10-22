// Desktop app check: launch Sheet.app's Electron entry, confirm it serves the editor and the MCP,
// that editor shortcuts survive the macOS Edit menu, and that quitting stops the server.
import assert from 'node:assert/strict';
import { _electron as electron } from 'playwright';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
const pass = m => console.log(`  ✓ ${m}`);
// Poll a condition evaluated in the page (evaluate awaits async code; waitForFunction does not).
async function until(page, fn, arg, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await page.evaluate(fn, arg)) return; await new Promise(r => setTimeout(r, 100)); }
  throw Error('Timed out waiting for the editor');
}
// A throwaway data folder, so the check never writes into the user's own ~/Sheet files.
const dataDir = process.env.SHEET_DATA_DIR || await mkdtemp(path.join(tmpdir(), 'sheet-app-'));
const app = await electron.launch({ args: ['app/main.mjs'], env: { ...process.env, SHEET_DATA_DIR: dataDir } });
try {
  const page = await app.firstWindow();
  await page.waitForSelector('#rail [data-tool]', { timeout: 30000 });
  pass('app window shows the editor');
  const health = await (await fetch('http://127.0.0.1:4317/api/health')).json();
  assert.equal(health.app, 'sheet');
  const mcp = await fetch('http://127.0.0.1:4317/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal((await mcp.json()).result.tools.length, 35);
  pass('MCP is up while the app is open (35 tools)');
  const rpc = (method, params) => fetch('http://127.0.0.1:4317/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method, params }) }).then(r => r.json());
  const boards = () => page.evaluate(async () => (await import('/app/store.mjs')).store.file.pages[0].children.length);
  const initial = await boards();
  await rpc('tools/call', { name: 'create_artboard', arguments: { name: 'App check', styles: { width: '400px', height: '300px', backgroundColor: '#FFFFFF' } } });
  await until(page, async n => (await import('/app/store.mjs')).store.file.pages[0].children.length > n, initial);
  pass('an agent edit over MCP appears in the app window');
  // Shortcuts: select an artboard, ⌘D duplicates, ⌘Z undoes — through Electron's menu layer.
  const count = () => page.evaluate(async () => (await import('/app/store.mjs')).store.file.pages[0].children.length);
  const before = await count();
  await page.evaluate(async () => { const s = await import('/app/store.mjs'); s.select([s.store.file.pages[0].children[0].id]); });
  await page.keyboard.press('Meta+d');
  await until(page, async n => (await import('/app/store.mjs')).store.file.pages[0].children.length === n + 1, before);
  await page.keyboard.press('Meta+z');
  await until(page, async n => (await import('/app/store.mjs')).store.file.pages[0].children.length === n, before);
  pass('⌘D and ⌘Z reach the editor inside the app');
  const server = await (await fetch('http://127.0.0.1:4317/api/health')).json();
  assert.notEqual(server.pid, app.process().pid);
  pass('the server runs outside the window process');
  process.kill(server.pid, 'SIGKILL');
  const end = Date.now() + 30000;
  let restarted = null;
  while (Date.now() < end && !restarted) {
    restarted = await fetch('http://127.0.0.1:4317/api/health').then(r => r.json()).then(h => h.pid !== server.pid ? h : null, () => null);
    if (!restarted) await new Promise(r => setTimeout(r, 200));
  }
  assert.ok(restarted, 'the server came back after a crash');
  await page.waitForSelector('#rail [data-tool]', { timeout: 30000 });
  assert.ok(await boards() >= initial + 1, 'designs saved before the crash are still there');
  pass('a crashed server restarts and the editor reloads with the saved design');
} finally {
  await app.close();
}
await new Promise(r => setTimeout(r, 1500));
const after = await fetch('http://127.0.0.1:4317/api/health').then(() => 'up', () => 'down');
assert.equal(after, 'down');
pass('quitting the app stops the server and the MCP');
