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

async function desktop(platform) {
  let ready, menu, window;
  const scripts = [], listeners = new Map(), createdFolders = [], existingFiles = new Set();
  class BrowserWindow {
    constructor(options) {
      window = this; this.options = options;
      this.webContents = {
        setWindowOpenHandler() {}, on: (event, callback) => listeners.set(event, callback),
        executeJavaScript: async script => { scripts.push(script); },
      };
    }
    loadURL(url) { this.url = url; }
    once() {}
    on(event, callback) { listeners.set(event, callback); }
    isFullScreen() { return !!this.fullscreen; }
  }
  vm.runInNewContext(source, {
    process: { platform }, path, fs: { mkdirSync: folder => createdFolders.push(folder), existsSync: file => existingFiles.has(file) }, BrowserWindow, nativeTheme: {}, clipboard: {}, shell: {}, dialog: {},
    app: { setName() {}, getPath: () => 'Downloads', requestSingleInstanceLock: () => true, on() {}, whenReady: () => ({ then: callback => { ready = callback; } }) },
    Menu: { buildFromTemplate: t => t, setApplicationMenu: t => { menu = t; } },
    session: { defaultSession: { on: (event, callback) => listeners.set(event, callback) } },
    sheetPaths: () => ({ root: 'data', exports: 'exports' }),
    safeFileName, AbortSignal, fetch: async () => ({ ok: true, json: async () => ({ app: 'sheet', data: 'data' }) }),
  });
  await ready();
  await listeners.get('did-finish-load')();
  return { menu, window, scripts, listeners, createdFolders, existingFiles };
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

test('desktop saves release archives in Downloads without replacing files, and design exports in Exports', async () => {
  const { listeners, scripts, createdFolders, existingFiles } = await desktop('darwin');
  const download = (name, state = 'completed') => {
    let target, done;
    listeners.get('will-download')({}, { getFilename: () => name, setSavePath: value => { target = value; }, once: (_event, callback) => { done = callback; } });
    done({}, state);
    return target;
  };
  existingFiles.add(path.join('Downloads', 'Sheet-1.2.0-mac-arm64.zip'));
  assert.equal(download('Sheet-1.2.0-mac-arm64.zip'), path.join('Downloads', 'Sheet-1.2.0-mac-arm64 2.zip'));
  assert.match(scripts.at(-1), /Saved to Downloads/);
  assert.equal(download('Sheet-1.2.0+build.7-mac-arm64.zip'), path.join('Downloads', 'Sheet-1.2.0+build.7-mac-arm64.zip'));
  assert.equal(download('Design.png'), path.join('exports', 'Design.png'));
  assert.match(scripts.at(-1), /Saved to Sheet\/Exports/);
  download('Sheet-1.2.0-mac-arm64.zip', 'interrupted');
  assert.match(scripts.at(-1), /Download could not be saved/);
  assert.match(scripts.at(-1), /error: true/);
  assert.deepEqual(createdFolders, ['Downloads', 'Downloads', 'exports', 'Downloads']);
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
