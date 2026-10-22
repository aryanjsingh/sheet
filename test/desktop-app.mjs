// Rust (Tauri) desktop app check, macOS and Windows: launch the debug shell on a throwaway data
// folder and confirm it shows the editor in the system web view, reaches its own commands, follows
// agent edits, restarts a crashed server, and saves and stops everything on a normal quit.
//   npm run test:desktop        (needs port 4317 free; builds the debug shell first)
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const ORIGIN = 'http://127.0.0.1:4317';
const pass = m => console.log(`  ✓ ${m}`);
const health = () => fetch(`${ORIGIN}/api/health`, { signal: AbortSignal.timeout(1500) }).then(r => r.json(), () => null);
if (await health()) { console.error('Port 4317 is in use. Quit Sheet, then run this check again.'); process.exit(1); }

execFileSync('cargo', ['build', '--quiet'], { cwd: path.join(root, 'desktop'), stdio: 'inherit' });
const dataDir = await mkdtemp(path.join(tmpdir(), 'sheet-desktop-'));
const windows = process.platform === 'win32';
const shell = spawn(path.join(root, 'desktop/target/debug', windows ? 'sheet-desktop.exe' : 'sheet-desktop'), [], {
  env: { ...process.env, SHEET_PROBE: '1', SHEET_DATA_DIR: dataDir }, stdio: ['pipe', 'ignore', 'pipe'],
});
let latest = null;
readline.createInterface({ input: shell.stderr }).on('line', line => {
  if (line.startsWith('PROBE ')) latest = JSON.parse(line.slice(6));
  else if (process.env.DEBUG) console.error(line);
});
const exited = new Promise(resolve => shell.once('exit', code => resolve(code)));
async function until(check, label, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = await check(); if (value) return value; await new Promise(r => setTimeout(r, 200)); }
  throw Error(`Timed out: ${label}`);
}
const rpc = (method, params) => fetch(`${ORIGIN}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then(r => r.json());

try {
  const first = await until(() => latest?.editor && latest, 'the editor to load', 60000);
  assert.equal(first.desktop, 'tauri');
  assert.match(first.classes, /\bin-app\b/);
  if (windows) {
    assert.match(first.classes, /\bwin\b/);
    assert.match(first.classes, /\bnative-win-controls\b/);
    assert.equal(first.winControls, 'flex', 'the page draws the window buttons');
  } else {
    assert.match(first.classes, /\bmac-window-controls\b/);
    assert.equal(first.winControls, 'none');
  }
  assert.equal(first.strip, 'flex');
  assert.ok(first.tabs >= 1);
  pass('the window shows the editor with native window controls');
  assert.equal(first.ipc, 'Unknown window action.', 'the editor reaches the shell\'s own commands');
  pass('the editor can call the app (and only its allowed commands)');
  const tools = await rpc('tools/list');
  assert.equal(tools.result.tools.length, 35);
  pass('MCP is up while the app is open (35 tools)');
  const initial = first.boards;
  await rpc('tools/call', { name: 'create_artboard', arguments: { name: 'Desktop check', styles: { width: '400px', height: '300px', backgroundColor: '#FFFFFF' } } });
  await until(() => latest.boards > initial, 'the agent edit to reach the window');
  pass('an agent edit over MCP appears in the window');

  const server = await health();
  if (server.runtime === 'rust') {
    // The Rust service runs inside the app, so there is no separate server process to crash.
    assert.equal(server.pid, shell.pid);
    pass('the service runs inside the app process');
  } else {
    assert.notEqual(server.pid, shell.pid);
    process.kill(server.pid, 'SIGKILL');
    await until(async () => { const h = await health(); return h && h.pid !== server.pid; }, 'the server to restart');
    const page = latest.loadedAt;
    await until(() => latest.loadedAt !== page && latest.editor && latest.boards >= initial + 1, 'the editor to reload with the saved design');
    pass('a crashed server restarts and the editor reloads with the saved design');
  }

  shell.stdin.write('quit\n');
  assert.equal(await Promise.race([exited, new Promise(r => setTimeout(() => r('still running'), 30000))]), 0);
  assert.equal(await health(), null);
  const designs = await readdir(path.join(dataDir, 'Designs'));
  const saved = await Promise.all(designs.map(name => readFile(path.join(dataDir, 'Designs', name), 'utf8')));
  assert.ok(saved.some(text => text.includes('Desktop check')));
  pass('quitting saves the design and stops the server and the MCP');
} finally {
  if (shell.exitCode === null) shell.kill();
  await rm(dataDir, { recursive: true, force: true });
}
