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
  for (const [userAgent, expected] of [
    ['Mozilla Macintosh Chrome/145 Electron/44', ['in-app', 'mac-window-controls']],
    ['Mozilla Windows Chrome/145 Electron/44', ['in-app', 'win']],
    ['Mozilla Linux Chrome/145 Electron/44', ['in-app']],
    ['Mozilla Macintosh Chrome/145', []],
  ]) {
    const classes = new Set();
    vm.runInNewContext(initialChrome[1], { navigator: { userAgent }, document: { documentElement: { classList: { add: (...names) => names.forEach(name => classes.add(name)) } } } });
    assert.deepEqual([...classes], expected);
  }
});

async function desktop(platform, { packaged = false, version = '1.1.5', files = {} } = {}) {
  let ready, menu, window, started = null;
  const scripts = [], listeners = new Map(), createdFolders = [], existingFiles = new Set(), written = new Map(Object.entries(files)), removed = [], dialogs = [], quits = [], timers = [], updates = [];
  class BrowserWindow {
    constructor(options) {
      window = this; this.options = options;
      this.webContents = {
        setWindowOpenHandler() {}, on: (event, callback) => listeners.set(event, callback), once: (event, callback) => listeners.set(`once:${event}`, callback),
        executeJavaScript: async script => { scripts.push(script); },
      };
    }
    loadURL(url) { this.url = url; }
    once() {}
    on(event, callback) { listeners.set(event, callback); }
    isFullScreen() { return !!this.fullscreen; }
  }
  vm.runInNewContext(source, {
    process: { platform, pid: 4242 }, path, BrowserWindow, nativeTheme: {}, clipboard: {}, shell: {},
    fs: {
      mkdirSync: folder => createdFolders.push(folder), existsSync: file => existingFiles.has(file),
      writeFileSync: (file, data) => written.set(file, data), rmSync: file => { removed.push(file); written.delete(file); },
      readFileSync: file => { if (!written.has(file)) throw Object.assign(Error('missing'), { code: 'ENOENT' }); return written.get(file); },
    },
    dialog: { showMessageBox: async options => { dialogs.push(options); } },
    app: { setName() {}, isPackaged: packaged, getVersion: () => version, getPath: name => name === 'exe' ? '/Applications/Sheet.app/Contents/MacOS/Sheet' : name,
      quit: () => quits.push(true), requestSingleInstanceLock: () => true, on() {}, whenReady: () => ({ then: callback => { ready = callback; } }) },
    setTimeout: (callback, delay) => timers.push({ callback, delay }),
    startSheet: async options => { started = options; return { paths: { root: 'data', exports: 'exports', system: 'system' }, stop: async () => {} }; },
    prepareUpdate: async options => { updates.push(['prepare', options]); return { plan: true }; },
    launchUpdate: (plan, options) => updates.push(['launch', plan, options]),
    Menu: { buildFromTemplate: t => t, setApplicationMenu: t => { menu = t; } },
    session: { defaultSession: { on: (event, callback) => listeners.set(event, callback) } },
    sheetPaths: () => ({ root: 'data', exports: 'exports', system: 'system' }),
    // A packaged app starts its own server; a development app reuses an existing one.
    safeFileName, AbortSignal, fetch: async () => packaged ? { ok: false } : { ok: true, json: async () => ({ app: 'sheet', data: 'data' }) },
  });
  await ready();
  await listeners.get('did-finish-load')();
  return { menu, window, scripts, listeners, createdFolders, existingFiles, written, removed, dialogs, quits, timers, updates, started: () => started };
}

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
