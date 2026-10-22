import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { safeFileName } from '../src/server/paths.mjs';

const source = (await fs.readFile(new URL('../app/main.mjs', import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '');

test('native strip reserves window controls before styles load; browser mode stays hidden', async () => {
  const html = await fs.readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const initialChrome = html.match(/<script id="window-chrome">([\s\S]*?)<\/script>/);
  assert.ok(initialChrome);
  assert.ok(initialChrome.index < html.indexOf('<link rel="stylesheet"'));
  for (const [userAgent, expected, sheetDesktop] of [
    ['Mozilla Macintosh Chrome/145 Electron/44', ['in-app', 'mac-window-controls']],
    ['Mozilla Windows Chrome/145 Electron/44', ['in-app', 'win']],
    ['Mozilla Linux Chrome/145 Electron/44', ['in-app']],
    ['Mozilla Macintosh Chrome/145', []],
    ['Mozilla Macintosh AppleWebKit/605.1.15', ['in-app', 'mac-window-controls'], { native: 'tauri' }],
    ['Mozilla Macintosh AppleWebKit/605.1.15', [], { reload() {} }],
  ]) {
    const classes = new Set();
    vm.runInNewContext(initialChrome[1], { sheetDesktop, navigator: { userAgent }, document: { documentElement: { classList: { add: (...names) => names.forEach(name => classes.add(name)) } } } });
    assert.deepEqual([...classes], expected);
  }
});

async function desktop(platform, { packaged = false, version = '1.1.5', files = {}, hooks = {} } = {}) {
  let ready, menu, window, started = null;
  const scripts = [], listeners = new Map(), createdFolders = [], existingFiles = new Set(), written = new Map(Object.entries(files)), removed = [], dialogs = [], quits = [], timers = [], updates = [];
  const ipc = new Map(), lifecycle = [];
  class BrowserWindow {
    constructor(options) {
      window = this; this.options = options;
      this.webContents = {
        mainFrame: { origin: 'http://127.0.0.1:4317' },
        setWindowOpenHandler() {}, on: (event, callback) => listeners.set(event, callback), once: (event, callback) => listeners.set(`once:${event}`, callback),
        executeJavaScript: async script => { scripts.push(script); },
      };
    }
    loadURL(url) { this.url = url; }
    once() {}
    on(event, callback) { listeners.set(event, callback); }
    isFullScreen() { return !!this.fullscreen; }
    getNormalBounds() { return { x: 20, y: 30, width: 1280, height: 800 }; }
    isMaximized() { return false; }
  }
  vm.runInNewContext(source, {
    process: { platform, pid: 4242 }, path, PROJECT_ROOT: '/project', BrowserWindow, nativeTheme: {}, clipboard: {}, shell: {},
    ipcMain: { handle: (name, callback) => ipc.set(name, callback) },
    fs: {
      mkdirSync: folder => createdFolders.push(folder), existsSync: file => existingFiles.has(file),
      writeFileSync: (file, data) => written.set(file, data), rmSync: file => { removed.push(file); written.delete(file); },
      readFileSync: file => { if (!written.has(file)) throw Object.assign(Error('missing'), { code: 'ENOENT' }); return written.get(file); },
    },
    dialog: { showMessageBox: async options => { dialogs.push(options); } },
    app: { setName() {}, isPackaged: packaged, getVersion: () => version, getPath: name => name === 'exe' ? '/Applications/Sheet.app/Contents/MacOS/Sheet' : name,
      quit: () => quits.push(true), requestSingleInstanceLock: () => true, on() {}, whenReady: () => ({ then: callback => { ready = callback; } }),
      relaunch: () => lifecycle.push('relaunch'), exit: code => lifecycle.push(`exit:${code}`) },
    setTimeout: (callback, delay) => timers.push({ callback, delay }),
    startServerProcess: async options => { started = options; return { paths: { root: 'data', exports: 'exports', system: 'system' },
      prepareReload: async () => { lifecycle.push('prepare'); await hooks.prepare?.(); },
      cancelReload: () => lifecycle.push('cancel'), stop: async () => { lifecycle.push('stop'); await hooks.stop?.(); } }; },
    prepareUpdate: async options => { updates.push(['prepare', options]); return { plan: true }; },
    launchUpdate: (plan, options) => updates.push(['launch', plan, options]),
    Menu: { buildFromTemplate: t => t, setApplicationMenu: t => { menu = t; } },
    session: { defaultSession: { on: (event, callback) => listeners.set(event, callback),
      clearCache: async () => { lifecycle.push('http-cache'); await hooks.cache?.(); },
      clearCodeCaches: async () => { lifecycle.push('code-cache'); }, flushStorageData: () => lifecycle.push('flush-storage') } },
    sheetPaths: () => ({ root: 'data', exports: 'exports', system: 'system' }),
    // A packaged app starts its own server; a development app reuses an existing one.
    safeFileName, AbortSignal, fetch: async () => packaged ? { ok: false } : { ok: true, json: async () => ({ app: 'sheet', data: 'data' }) },
  });
  await ready();
  await listeners.get('did-finish-load')();
  return { menu, window, scripts, listeners, createdFolders, existingFiles, written, removed, dialogs, quits, timers, updates, lifecycle,
    reload: event => ipc.get('sheet:reload')(event || { sender: window.webContents, senderFrame: window.webContents.mainFrame }), started: () => started };
}

test('Reload uses a sandboxed fixed-action bridge and routes the keyboard menu through editor saving', async () => {
  const e = await desktop('darwin', { packaged: true });
  assert.equal(e.window.options.webPreferences.preload, path.join('/project', 'app', 'preload.cjs'));
  assert.equal(e.window.options.webPreferences.sandbox, true);
  const item = e.menu.find(menu => menu.label === 'View').submenu.find(item => item.label === 'Reload Sheet');
  assert.equal(item.accelerator, 'CmdOrCtrl+R');
  await item.click();
  assert.match(e.scripts.at(-1), /sheet:reload/);
  const preload = await fs.readFile(new URL('../app/preload.cjs', import.meta.url), 'utf8');
  const calls = []; let bridge;
  vm.runInNewContext(preload, { require: () => ({ contextBridge: { exposeInMainWorld: (name, value) => { assert.equal(name, 'sheetDesktop'); bridge = value; } }, ipcRenderer: { invoke: (...args) => calls.push(args) } }) });
  bridge.reload('untrusted argument');
  assert.deepEqual(calls, [['sheet:reload']]);
});

test('Reload drains work, clears HTTP and code caches, then relaunches exactly once', async () => {
  let finish; const waiting = new Promise(resolve => { finish = resolve; });
  const e = await desktop('darwin', { packaged: true, hooks: { prepare: () => waiting } });
  const reload = e.reload();
  assert.deepEqual(e.lifecycle, ['prepare']);
  await e.reload();
  assert.deepEqual(e.lifecycle, ['prepare'], 'repeat clicks cannot queue another process');
  finish(); await reload;
  assert.deepEqual(e.lifecycle, ['prepare', 'http-cache', 'code-cache', 'flush-storage', 'stop', 'relaunch']);
  assert.equal(JSON.parse(e.written.get(path.join('system', 'reload.json'))).bounds.width, 1280);
  e.timers.at(-1).callback();
  assert.equal(e.lifecycle.at(-1), 'exit:0');
});

test('untrusted frames and windows cannot request a native restart', async () => {
  const e = await desktop('darwin', { packaged: true });
  for (const event of [
    { sender: {}, senderFrame: e.window.webContents.mainFrame },
    { sender: e.window.webContents, senderFrame: null },
    { sender: e.window.webContents, senderFrame: { origin: 'http://127.0.0.1:4317' } },
  ]) await assert.rejects(e.reload(event), /only available from the Sheet editor/);
  e.window.webContents.mainFrame.origin = 'https://untrusted.example';
  await assert.rejects(e.reload(), /only available from the Sheet editor/);
  assert.deepEqual(e.lifecycle, []);
});

test('Reload reports an external server without stopping it or clearing user storage', async () => {
  const e = await desktop('darwin');
  await assert.rejects(e.reload(), /server started separately/);
  assert.deepEqual(e.lifecycle, []);
});

test('save or cache failure cancels preparation and leaves the app available for retry', async () => {
  for (const stage of ['prepare', 'cache']) {
    let failed = true;
    const e = await desktop('darwin', { packaged: true, hooks: { [stage]: () => { if (failed) throw Error('retry safely'); } } });
    await assert.rejects(e.reload(), /retry safely/);
    assert.equal(e.lifecycle.at(-1), 'cancel');
    assert.ok(!e.lifecycle.includes('stop'));
    assert.ok(!e.lifecycle.includes('relaunch'));
    failed = false;
    await e.reload();
    assert.equal(e.lifecycle.at(-1), 'relaunch');
  }
});

test('a recent reload restores window geometry while expired markers are ignored', async () => {
  const marker = path.join('system', 'reload.json');
  for (const [requestedAt, expected] of [[Date.now(), 1280], [Date.now() - 300_000, 1440]]) {
    const e = await desktop('darwin', { packaged: true, files: { [marker]: JSON.stringify({ version: 1, requestedAt, bounds: { x: 20, y: 30, width: 1280, height: 800 } }) } });
    assert.equal(e.window.options.width, expected);
    assert.ok(e.removed.includes(marker));
  }
});

test('Windows uses native right-side controls and exposes team and tab actions in File', async () => {
  const { menu, window, scripts } = await desktop('win32');
  assert.equal(window.options.titleBarStyle, 'hidden');
  assert.equal(window.options.trafficLightPosition, undefined);
  assert.deepEqual({ ...window.options.titleBarOverlay }, { color: '#2C2C2C', symbolColor: '#FFFFFF', height: 40 });
  assert.equal(window.options.autoHideMenuBar, true);
  assert.deepEqual(Array.from(menu, item => item.label || item.role), ['File', 'editMenu', 'View', 'help']);
  assert.match(scripts[0], /'in-app', 'win'/);
  const file = menu[0].submenu;
  for (const [label, shortcut, event] of [['New File', 'CmdOrCtrl+T', 'sheet:new-file'], ['Close Tab', 'CmdOrCtrl+W', 'sheet:close-tab'], ['Team…', undefined, 'sheet:team']]) {
    const item = file.find(i => i.label === label);
    assert.equal(item.accelerator, shortcut);
    await item.click();
    assert.match(scripts.at(-1), new RegExp(event));
  }
  assert.ok(file.some(i => i.role === 'quit'));
  const css = await fs.readFile(new URL('../public/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.in-app\.win #strip \{ padding-left: 8px; padding-right: 140px; \}/);
});

test('Present Boards is available from the native View menu on macOS and Windows', async () => {
  for (const platform of ['darwin', 'win32']) {
    const { menu, scripts } = await desktop(platform);
    const present = menu.find(item => item.label === 'View').submenu.find(item => item.label === 'Present Boards');
    assert.equal(present.accelerator, 'CmdOrCtrl+Enter');
    await present.click();
    assert.equal(scripts.at(-1), "document.dispatchEvent(new Event('sheet:present'))");
  }
});

test('desktop downloads are design exports saved in Exports without replacing files', async () => {
  const { listeners, scripts, createdFolders, existingFiles } = await desktop('darwin');
  const download = (name, state = 'completed') => {
    let target, done;
    listeners.get('will-download')({}, { getFilename: () => name, setSavePath: value => { target = value; }, once: (_event, callback) => { done = callback; } });
    done({}, state);
    return target;
  };
  existingFiles.add(path.join('exports', 'Design.png'));
  assert.equal(download('Design.png'), path.join('exports', 'Design 2.png'));
  assert.match(scripts.at(-1), /Saved to Sheet\/Exports\/Design 2\.png/);
  download('Other.pdf', 'interrupted');
  assert.match(scripts.at(-1), /Download could not be saved/);
  assert.match(scripts.at(-1), /error: true/);
  assert.deepEqual(createdFolders, ['exports', 'exports']);
});

test('only the packaged app installs updates in place, then quits for the swap', async () => {
  const dev = await desktop('darwin');
  assert.equal(dev.started(), null, 'a development app reuses the running server');
  const e = await desktop('darwin', { packaged: true });
  const { installUpdate } = e.started();
  assert.equal(typeof installUpdate, 'function');
  await installUpdate({ archive: '/tmp/work/Sheet-1.2.0-mac-arm64.zip', version: '1.2.0', workDir: '/tmp/work' });
  assert.deepEqual({ ...e.updates[0][1] }, { archive: '/tmp/work/Sheet-1.2.0-mac-arm64.zip', version: '1.2.0', workDir: '/tmp/work', executable: '/Applications/Sheet.app/Contents/MacOS/Sheet' });
  assert.equal(e.updates[1][0], 'launch');
  assert.deepEqual({ ...e.updates[1][2] }, { pid: 4242, log: path.join('system', 'update.log') });
  assert.deepEqual(JSON.parse(e.written.get(path.join('system', 'update.json'))), { version: '1.2.0', from: '1.1.5' });
  assert.equal(e.quits.length, 0, 'the editor receives its answer before Sheet quits');
  e.timers.at(-1).callback();
  assert.equal(e.quits.length, 1);
});

test('after an update restart the app confirms the new version or explains the failure', async () => {
  const marker = path.join('system', 'update.json');
  const ok = await desktop('darwin', { packaged: true, version: '1.2.0', files: { [marker]: JSON.stringify({ version: '1.2.0', from: '1.1.5' }) } });
  await ok.listeners.get('once:did-finish-load')();
  assert.match(ok.scripts.at(-1), /Sheet updated to 1\.2\.0/);
  assert.deepEqual(ok.removed, [marker]);
  assert.equal(ok.dialogs.length, 0);
  const failed = await desktop('darwin', { packaged: true, version: '1.1.5', files: { [marker]: JSON.stringify({ version: '1.2.0', from: '1.1.5' }) } });
  assert.equal(failed.dialogs.length, 1);
  assert.match(failed.dialogs[0].message, /1\.2\.0 could not be installed/);
  assert.match(failed.dialogs[0].detail, /update\.log/);
  const none = await desktop('darwin', { packaged: true });
  assert.equal(none.dialogs.length + none.removed.length, 0);
});

test('Mac keeps traffic lights, the application menu and the window menu', async () => {
  const { menu, window, scripts, listeners } = await desktop('darwin');
  assert.equal(window.options.titleBarStyle, 'hiddenInset');
  assert.deepEqual({ ...window.options.trafficLightPosition }, { x: 14, y: 13 });
  assert.equal(window.options.titleBarOverlay, undefined);
  assert.equal(menu[0].label, 'Sheet');
  assert.ok(menu[0].submenu.some(i => i.label === 'Team…'));
  assert.ok(menu[0].submenu.some(i => i.role === 'services'));
  assert.ok(menu.some(i => i.role === 'windowMenu'));
  assert.match(scripts[0], /add\('in-app'\)/);
  assert.match(scripts[0], /toggle\('mac-window-controls', true\)/);
  window.fullscreen = true;
  await listeners.get('enter-full-screen')();
  assert.match(scripts.at(-1), /toggle\('mac-window-controls', false\)/);
  window.fullscreen = false;
  await listeners.get('leave-full-screen')();
  assert.match(scripts.at(-1), /toggle\('mac-window-controls', true\)/);
});
