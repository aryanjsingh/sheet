import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';

const source = (await fs.readFile(new URL('../public/app/spectrum.mjs', import.meta.url), 'utf8'))
  .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
const markup = await fs.readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

function spectrum(options = {}) {
  const { document, window } = parseHTML(markup);
  const store = {
    activeFileId: 'landing', history: { undo: false, redo: false }, selection: [],
    files: [{ id: 'landing', name: 'Landing page' }, { id: 'brand', name: 'Brand kit' }],
    ...options.store,
  };
  const currentPage = options.page || { children: [{ id: 'board', name: 'Homepage', children: [
    { id: 'hero-title', name: 'Hero title' }, { id: 'hero-button', name: 'Hero button' },
  ] }] };
  const calls = [], errors = [], nativeThemes = [], frames = [], listeners = new Map(), subscriptions = [];
  const saved = new Map([['sheet:appearance', options.savedTheme || 'light']]);
  let active = document.body;
  Object.defineProperty(document, 'activeElement', { configurable: true, get: () => active });
  const decorate = root => {
    for (const node of [root, ...root.querySelectorAll('*')]) {
      node.focus = () => { active = node; };
      node.scrollIntoView = () => {};
      if (node.localName === 'dialog') {
        Object.defineProperty(node, 'open', { configurable: true, get: () => node.hasAttribute('open') });
        node.showModal = () => node.setAttribute('open', '');
        node.close = () => { node.removeAttribute('open'); node.dispatchEvent(new window.Event('close')); };
        node.getBoundingClientRect = () => ({ left: 100, right: 640, top: 100, bottom: 550 });
      }
    }
    return root;
  };
  decorate(document.documentElement);
  document.documentElement.dataset.theme = options.theme || 'light';
  if (options.bridge !== false) window.sheetDesktop = {
    setTheme: theme => {
      nativeThemes.push(theme);
      if (options.bridgeError === 'sync') throw Error('Native bridge unavailable');
      return options.bridgeError ? Promise.reject(Error('Native bridge unavailable')) : Promise.resolve();
    },
  };
  const $ = (selector, root = document) => root.querySelector(selector);
  const actions = Object.fromEntries(['shortcuts', 'connect', 'artboard', 'image', 'html', 'present', 'export', 'undo', 'redo']
    .map(name => [name, () => { calls.push([name]); return options.actions?.[name]?.(); }]));
  const context = {
    document, window, store, actions, navigator: { platform: options.platform || 'MacIntel' }, $,
    h: html => { const template = document.createElement('template'); template.innerHTML = html; return decorate(template.content.firstElementChild); },
    esc: value => String(value).replace(/[&<>\"]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[character]),
    icons: new Proxy({}, { get: () => '<svg aria-hidden="true"></svg>' }), layerIcon: () => '<svg aria-hidden="true"></svg>',
    on: callback => subscriptions.push(callback), page: () => currentPage,
    ui: async (operation, args) => { calls.push([operation, clone(args)]); if (options.uiError) throw Error(options.uiError); },
    select: ids => { store.selection = Array.from(ids); calls.push(['select', Array.from(ids)]); },
    zoomToFit: ids => calls.push(['zoom', clone(ids)]), fail: error => errors.push(error.message),
    localStorage: { setItem: (key, value) => { if (options.storageError) throw Error('Storage unavailable'); saved.set(key, value); } },
    requestAnimationFrame: callback => frames.push(callback),
    addEventListener: (name, callback) => { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(callback); },
  };
  vm.runInNewContext(source + '\nsetupSpectrum(actions);', context);
  const palette = $('#command-dialog'), input = $('#command-input'), trigger = $('#command-button');
  const event = (name, detail) => {
    const ev = { target: active, defaultPrevented: false, stopped: false,
      preventDefault() { this.defaultPrevented = true; }, stopImmediatePropagation() { this.stopped = true; }, ...detail };
    for (const listener of listeners.get(name) || []) { listener(ev); if (ev.stopped) break; }
    return ev;
  };
  const rows = () => Array.from($('#command-results').querySelectorAll('.command-result'));
  return {
    $, document, window, store, calls, errors, nativeThemes, saved, palette, input, trigger, rows,
    labels: () => rows().map(row => $('span', row).textContent),
    selected: () => rows().find(row => row.getAttribute('aria-selected') === 'true'),
    key: (key, detail = {}) => event('keydown', { key, ...detail }),
    storage: (newValue, key = 'sheet:appearance') => event('storage', { key, newValue }),
    notify: () => subscriptions.forEach(callback => callback()),
    open: () => trigger.click(),
    query: text => { input.value = text; input.dispatchEvent(new window.Event('input')); },
    settle: async () => { while (frames.length) frames.shift()(); for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); },
  };
}

test('command shortcut opens a keyboard-navigable palette and executes after restoring focus', async () => {
  const s = spectrum({ platform: 'Win32' });
  s.trigger.focus();
  const open = s.key('k', { ctrlKey: true });
  assert.equal(open.defaultPrevented, true);
  assert.equal(s.palette.open, true);
  assert.equal(s.document.activeElement, s.input);
  assert.equal(s.trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(s.$('kbd', s.trigger).textContent, 'Ctrl K');
  assert.equal(s.input.getAttribute('aria-activedescendant'), s.selected().id);
  assert.equal(s.selected().textContent, 'Go to Dashboard');
  s.key('ArrowUp');
  assert.equal(s.selected(), s.rows().at(-1), 'up from the first result wraps to the last');
  s.key('ArrowDown');
  s.key('ArrowDown');
  assert.match(s.selected().textContent, /Create a new file/);
  s.key('Enter');
  assert.equal(s.palette.open, false);
  assert.equal(s.document.activeElement, s.trigger);
  assert.deepEqual(s.calls, [], 'actions wait for the close/focus cycle before running');
  await s.settle();
  assert.deepEqual(s.calls, [['create_file', { name: 'Untitled' }]]);
  assert.equal(s.trigger.getAttribute('aria-expanded'), 'false');
});

test('file queries ignore case and whitespace, keep names as text, and open the exact file', async () => {
  const s = spectrum({ store: { files: [{ id: 'special', name: 'Plan <img src=x onerror=alert(1)>' }, { id: 'other', name: 'Other file' }] } });
  s.open(); s.query('  PLAN  ');
  assert.deepEqual(s.labels(), ['Plan <img src=x onerror=alert(1)>']);
  assert.equal(s.$('#command-results img'), null, 'file labels cannot create active markup');
  assert.equal(s.$('.command-group').textContent, 'Files');
  s.rows()[0].click(); await s.settle();
  assert.deepEqual(s.calls, [['open_file', { fileId: 'special' }]]);
});

test('layer search finds nested canvas layers and selects and frames the chosen identity', async () => {
  const s = spectrum();
  s.open();
  assert.ok(!s.labels().includes('Hero title'), 'layers appear on demand rather than flooding the initial commands');
  s.query('hero');
  assert.deepEqual(s.labels(), ['Hero title', 'Hero button']);
  assert.equal(s.$('.command-group').textContent, 'Layers');
  s.key('ArrowDown'); s.key('Enter'); await s.settle();
  assert.deepEqual(s.store.selection, ['hero-button']);
  assert.deepEqual(s.calls, [['select', ['hero-button']], ['zoom', ['hero-button']]]);
});

test('no-results state clears selection and never runs a stale command', async () => {
  const s = spectrum();
  s.trigger.focus(); s.open(); s.key('ArrowDown'); s.query('no-such-command-624');
  assert.equal(s.rows().length, 0);
  assert.equal(s.input.hasAttribute('aria-activedescendant'), false);
  assert.match(s.$('.command-empty').textContent, /No results/);
  s.key('ArrowDown'); s.key('ArrowUp'); s.key('Enter'); await s.settle();
  assert.equal(s.palette.open, true);
  assert.deepEqual(s.calls, []);
  s.key('Escape');
  assert.equal(s.palette.open, false);
  assert.equal(s.document.activeElement, s.trigger);
  s.open();
  assert.equal(s.input.value, '');
  assert.ok(s.rows().length > 0, 'reopening clears the previous query');
});

test('close-button Enter retains native activation and IME confirmation does not execute a command', async () => {
  const s = spectrum(); s.open();
  const initial = s.selected();
  assert.equal(s.key('ArrowDown', { isComposing: true }).defaultPrevented, false);
  assert.equal(s.selected(), initial);
  assert.equal(s.key('Enter', { isComposing: true }).defaultPrevented, false);
  await s.settle();
  assert.equal(s.palette.open, true);
  assert.deepEqual(s.calls, []);
  const close = s.$('.command-search button'); close.focus();
  assert.equal(s.key('Enter').defaultPrevented, false, 'the palette leaves native button Enter handling intact');
  await s.settle();
  assert.deepEqual(s.calls, [], 'Enter on Close must not run the active result');
  close.click();
  assert.equal(s.palette.open, false);
});

test('commands reflect canvas and undo history availability, and respect an existing modal', () => {
  const s = spectrum({ store: { activeFileId: null } });
  s.open();
  assert.ok(s.labels().includes('Go to Dashboard'));
  assert.ok(!s.labels().includes('Create an artboard'));
  assert.ok(!s.labels().includes('Undo'));
  s.query('hero'); assert.equal(s.rows().length, 0, 'dashboard does not search a stale canvas page');
  s.key('Escape'); s.store.activeFileId = 'landing'; s.store.history.undo = true;
  s.open();
  assert.ok(s.labels().includes('Create an artboard'));
  assert.ok(s.labels().includes('Undo'));
  assert.ok(!s.labels().includes('Redo'));
  s.key('Escape'); s.store.history.redo = true; s.open();
  assert.ok(s.labels().includes('Redo'));
  s.key('Escape'); s.$('#dialog').showModal();
  assert.equal(s.key('k', { metaKey: true }).defaultPrevented, false);
  s.open(); assert.equal(s.palette.open, false, 'search cannot stack over another modal');
});

test('action failures reach the existing error UI without leaving the palette open', async () => {
  const s = spectrum({ uiError: 'File was removed by another editor' });
  s.open(); s.query('Brand kit'); s.key('Enter'); await s.settle();
  assert.equal(s.palette.open, false);
  assert.deepEqual(s.errors, ['File was removed by another editor']);
});

test('dark appearance is fixed and has no toggle or appearance command', async () => {
  const s = spectrum({ theme: 'light', savedTheme: 'light' });
  assert.equal(s.document.documentElement.dataset.theme, 'dark');
  assert.equal(s.document.documentElement.style.colorScheme, 'dark');
  assert.deepEqual(s.nativeThemes, ['dark']);
  assert.equal(s.$('#appearance-button'), null);
  s.open(); s.query('appearance');
  assert.deepEqual(s.labels(), []);
  s.key('Enter'); await s.settle();
  assert.deepEqual(s.calls, []);
  for (const value of ['light', 'dark', 'system', null]) s.storage(value);
  s.storage('light', 'unrelated');
  assert.equal(s.document.documentElement.dataset.theme, 'dark');
  assert.equal(s.saved.get('sheet:appearance'), 'light');
  assert.deepEqual(s.nativeThemes, ['dark']);
});

test('dark startup keeps commands working without storage or a working native bridge', async () => {
  for (const options of [{ bridge: false }, { bridgeError: true }, { bridgeError: 'sync' }]) {
    const isolated = spectrum({ ...options, storageError: true });
    isolated.open(); isolated.query('Create a new file'); isolated.key('Enter'); await isolated.settle();
    assert.equal(isolated.document.documentElement.dataset.theme, 'dark');
    assert.deepEqual(isolated.errors, []);
    assert.deepEqual(isolated.calls, [['create_file', { name: 'Untitled' }]]);
  }
});

test('HTML and pre-paint startup enforce dark independently of saved or system preferences', () => {
  const { document } = parseHTML(markup);
  assert.equal(document.documentElement.dataset.theme, 'dark');
  assert.equal(document.querySelector('meta[name="color-scheme"]').content, 'dark');
  const bootstrap = document.querySelector('#dark-appearance');
  assert.ok(markup.indexOf(bootstrap.outerHTML) < markup.indexOf('<link rel="stylesheet"'));
  document.documentElement.dataset.theme = 'light';
  vm.runInNewContext(bootstrap.textContent, {
    document,
    get localStorage() { throw Error('Storage must not be read'); },
    matchMedia() { throw Error('System appearance must not be read'); },
  });
  assert.equal(document.documentElement.dataset.theme, 'dark');
  assert.equal(document.documentElement.style.colorScheme, 'dark');
});

test('Spectrum CSS defaults to dark without a theme attribute', async () => {
  const css = await fs.readFile(new URL('../public/spectrum.css', import.meta.url), 'utf8');
  const root = css.match(/:root\s*\{([^}]+)\}/)[1];
  assert.match(root, /color-scheme:\s*dark\s*;/);
  assert.match(root, /--canvas:\s*#111111\s*;/);
  assert.match(root, /--panel:\s*#171717\s*;/);
  for (const file of ['spectrum.css', 'dashboard.css', 'spectrum-surfaces.css']) {
    const styles = await fs.readFile(new URL(`../public/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(styles, /data-theme|prefers-color-scheme|color-scheme:\s*light/);
  }
});
