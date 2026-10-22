#!/usr/bin/env node
// Checks a packaged Rust (Tauri) app without opening its window: the bundled Node starts the
// bundled server with a minimal PATH (as when opened from Finder or Explorer), an agent can draw
// and screenshot through MCP (bundled Chromium), the update installer is enabled, and a stop
// request saves and exits. With a release zip, it also installs that zip over a copy of the app
// with the real updater.
//   node test/bundle-smoke.mjs dist/packaged/Sheet.app [dist/release/Sheet-<version>-mac-<arch>.zip]
//   node test/bundle-smoke.mjs dist/packaged/Sheet-win32-x64 [dist/release/Sheet-<version>-win-x64.zip]
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { prepareUpdate, launchUpdate } from '../app/updater.mjs';

const windows = process.platform === 'win32';
const app = path.resolve(process.argv[2] || (windows ? 'dist/packaged/Sheet-win32-x64' : 'dist/packaged/Sheet.app'));
// Same layout as bundledLayout() in scripts/package.mjs.
const parts = folder => windows
  ? { resources: path.join(folder, 'resources'), shell: path.join(folder, 'Sheet.exe') }
  : { resources: path.join(folder, 'Contents/Resources'), shell: path.join(folder, 'Contents/MacOS/Sheet') };
const { resources, shell } = parts(app);
const nodeBinary = path.join(resources, windows ? 'node/node.exe' : 'node/bin/node');
const port = Number(process.env.SMOKE_PORT || 4393), origin = `http://127.0.0.1:${port}`;
const data = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-bundle-'));
const info = JSON.parse(await fs.readFile(path.join(resources, 'app/BUILD-INFO.json'), 'utf8'));
assert.equal(info.shell, 'tauri', 'BUILD-INFO marks the Rust shell');
const step = label => console.log(`  ✓ ${label}`);

const base = windows
  ? { ...process.env, PATH: [path.join(process.env.SystemRoot, 'System32'), process.env.SystemRoot].join(';') }
  : { PATH: '/usr/bin:/bin', HOME: os.homedir() };
const child = spawn(nodeBinary, [path.join(resources, 'app/app/node-server.mjs')], {
  cwd: path.parse(app).root, stdio: ['pipe', 'pipe', 'inherit'],
  env: { ...base, SHEET_PORT: String(port), SHEET_DATA_DIR: data,
    SHEET_INSTALLABLE: '1', SHEET_SHELL_EXE: shell, SHEET_SHELL_PID: String(process.pid), SHEET_VERSION: info.version },
});
const messages = [], waiters = [];
readline.createInterface({ input: child.stdout }).on('line', line => {
  const m = JSON.parse(line); messages.push(m);
  for (const w of [...waiters]) if (w.match(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
});
const exited = new Promise(resolve => child.once('exit', resolve));
const next = (match, ms = 90000) => new Promise((resolve, reject) => {
  const found = messages.find(match); if (found) return resolve(found);
  const timer = setTimeout(() => reject(Error('The bundled server did not answer in time')), ms);
  waiters.push({ match, resolve: m => { clearTimeout(timer); resolve(m); } });
});

try {
  const ready = await next(m => m.type === 'ready' || m.type === 'failed');
  assert.equal(ready.type, 'ready', ready.message);
  step('bundled Node starts the server with a minimal PATH');
  const health = await fetch(`${origin}/api/health`).then(r => r.json());
  assert.equal(health.data, data);
  const { token } = await fetch(`${origin}/api/bootstrap`).then(r => r.json());
  const updates = await fetch(`${origin}/api/updates`, { headers: { Authorization: `Bearer ${token}` } }).then(r => r.json());
  assert.equal(updates.installable, true);
  step(`update installer is enabled (version ${updates.currentVersion})`);

  const client = new Client({ name: 'bundle-smoke', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`)));
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    if (r.isError) throw Error(`${name}: ${r.content.map(c => c.text).join(' ')}`);
    return r.content;
  };
  const listed = JSON.parse((await call('list_files', {})).find(c => c.type === 'text').text.replace(/^[^{]*/, ''));
  const fileId = listed.files[0].id;
  // Each answer starts with a file header block; the artboard is the last JSON block.
  const created = (await call('create_artboard', { fileId, name: 'Smoke', styles: { width: '400px', height: '300px', background: '#FF0000' } })).filter(c => c.type === 'text').at(-1).text;
  const boardId = JSON.parse(created).id;
  assert.ok(boardId, `artboard id in: ${created.slice(0, 200)}`);
  await call('write_html', { fileId, targetNodeId: boardId, mode: 'insert-children', html: '<div style="width:200px;height:100px;background:#0000FF">Hi</div>' });
  const shot = (await call('get_screenshot', { fileId, nodeId: boardId })).find(c => c.type === 'image');
  assert.ok(shot && Buffer.from(shot.data, 'base64').length > 500, 'a screenshot image');
  step('an agent draws and screenshots through MCP (bundled Chromium)');
  await client.close();

  child.stdin.write(JSON.stringify({ type: 'stop', id: 1 }) + '\n');
  const stopped = await next(m => m.type === 'result' && m.id === 1);
  assert.equal(stopped.error, undefined, stopped.error);
  child.stdin.end();
  assert.equal(await exited, 0);
  const designs = await fs.readdir(path.join(data, 'Designs'));
  const saved = JSON.parse(await fs.readFile(path.join(data, 'Designs', designs[0]), 'utf8'));
  assert.ok(JSON.stringify(saved).includes('Smoke'), 'the drawing was saved');
  step('stop saves the design and the server exits');
  if (process.argv[3]) await installs(path.resolve(process.argv[3]));
  console.log('Bundle check passed');
} catch (error) {
  console.error(`Bundle check failed: ${error.message}`);
  process.exitCode = 1;
  child.kill();
} finally {
  await fs.rm(data, { recursive: true, force: true }).catch(() => {});
}

// The swap script waits for the running app's pid; a stand-in process plays the app.
async function installs(zip) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-install-'));
  try {
    const installed = path.join(root, 'Apps', path.basename(app)), work = path.join(root, 'work');
    const marker = path.join(installed, 'old-version-marker');
    await fs.mkdir(work, { recursive: true });
    await fs.cp(app, installed, { recursive: true, verbatimSymlinks: true });
    await fs.writeFile(marker, '');
    const plan = await prepareUpdate({ archive: zip, version: info.version, workDir: work, platform: process.platform, arch: info.arch, executable: parts(installed).shell });
    const running = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    await launchUpdate(plan, { pid: running.pid, log: path.join(root, 'update.log'), relaunch: false });
    running.kill();
    const deadline = Date.now() + 60000;
    while (await fs.access(marker).then(() => true, () => false)) {
      if (Date.now() > deadline) throw Error('The update was not installed: ' + await fs.readFile(path.join(root, 'update.log'), 'utf8').catch(() => 'no log'));
      await new Promise(r => setTimeout(r, 200));
    }
    const swapped = JSON.parse(await fs.readFile(path.join(parts(installed).resources, 'app/BUILD-INFO.json'), 'utf8'));
    assert.equal(swapped.shell, 'tauri');
    if (!windows) assert.ok((await fs.stat(parts(installed).shell)).mode & 0o111, 'the new app is executable');
    else assert.ok((await fs.stat(parts(installed).shell)).isFile(), 'the new Sheet.exe is in place');
    step('the updater installs this release zip over an installed copy');
  } finally { await fs.rm(root, { recursive: true, force: true }).catch(() => {}); }
}
