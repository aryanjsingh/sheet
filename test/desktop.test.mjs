import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

const source = (await fs.readFile(new URL('../app/main.mjs', import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '');

async function desktop(platform) {
  let ready, menu, window;
  const scripts = [], listeners = new Map();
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
    on() {}
  }
  vm.runInNewContext(source, {
    process: { platform }, path, fs: {}, BrowserWindow, nativeTheme: {}, clipboard: {}, shell: {}, dialog: {},
    app: { setName() {}, requestSingleInstanceLock: () => true, on() {}, whenReady: () => ({ then: callback => { ready = callback; } }) },
    Menu: { buildFromTemplate: t => t, setApplicationMenu: t => { menu = t; } },
    session: { defaultSession: { on() {} } },
    sheetPaths: () => ({ root: 'data', exports: 'exports' }),
    AbortSignal, fetch: async () => ({ ok: true, json: async () => ({ app: 'sheet', data: 'data' }) }),
  });
  await ready();
  await listeners.get('did-finish-load')();
  return { menu, window, scripts };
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

test('Mac keeps traffic lights, the application menu and the window menu', async () => {
  const { menu, window, scripts } = await desktop('darwin');
  assert.equal(window.options.titleBarStyle, 'hiddenInset');
  assert.deepEqual({ ...window.options.trafficLightPosition }, { x: 14, y: 13 });
  assert.equal(window.options.titleBarOverlay, undefined);
  assert.equal(menu[0].label, 'Sheet');
  assert.ok(menu[0].submenu.some(i => i.label === 'Team…'));
  assert.ok(menu[0].submenu.some(i => i.role === 'services'));
  assert.ok(menu.some(i => i.role === 'windowMenu'));
  assert.match(scripts[0], /add\('in-app'\)/);
});
