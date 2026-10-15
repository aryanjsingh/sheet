import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';

const source = (await fs.readFile(new URL('../public/app/reload.mjs', import.meta.url), 'utf8'))
  .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
const html = await fs.readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const tick = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };

function reloadUI(options = {}) {
  const { document, window } = parseHTML(html);
  const button = document.querySelector('#strip-reload');
  const app = document.querySelector('#app');
  app.inert = false;
  const calls = [], errors = [], saved = new Map();
  const store = { token: 'test', file: { id: 'file' }, views: { '["file","page"]': { zoom: 1, x: 40, y: 60 } }, selection: ['board'] };
  window.sheetDesktop = options.bridge === false ? undefined : { reload: async () => { calls.push('reload'); return options.reload ? options.reload() : { status: 'restarting' }; } };
  const context = {
    document, window, CustomEvent: window.CustomEvent, store,
    $: selector => document.querySelector(selector), icons: { rotate: '<svg></svg>' }, on() {},
    fail: error => errors.push(error.message),
    pendingWriteCheckpoint: () => { calls.push('checkpoint'); return 7; },
    finishEditing: async options_ => { assert.equal(options_.strict, true); calls.push('text'); return options.finishEditing?.(); },
    finishPen: async (closed, options_) => { assert.equal(closed, false); assert.equal(options_.strict, true); calls.push('pen'); },
    flushPendingWrites: async options_ => { assert.equal(options_.since, 7); calls.push('flush'); return options.flush?.(); },
    isUpdateInstalling: () => options.installing === true,
    isGestureActive: () => options.dragging === true,
    select: selection => { store.selection = Array.from(selection); },
    localStorage: { setItem: (key, value) => saved.set(key, value), getItem: key => saved.get(key), removeItem: key => saved.delete(key) },
  };
  vm.runInNewContext(source + '\nglobalThis.restore = restoreReloadView;', context);
  return { document, window, button, app, calls, errors, saved, store, restore: context.restore, click: () => button.click(), menu: () => document.dispatchEvent(new window.CustomEvent('sheet:reload')) };
}

test('Reload sits immediately left of Check for updates and uses the safe native path once', async () => {
  let release;
  const ui = reloadUI({ flush: () => new Promise(resolve => { release = resolve; }) });
  assert.equal(ui.button.nextElementSibling.id, 'strip-update');
  const down = new ui.window.Event('pointerdown', { cancelable: true });
  ui.button.dispatchEvent(down);
  assert.equal(down.defaultPrevented, true);
  ui.click();
  ui.menu();
  await tick();
  assert.match(ui.button.textContent, /Saving…/);
  assert.equal(ui.button.disabled, true);
  assert.equal(ui.app.inert, true);
  assert.deepEqual(ui.calls, ['checkpoint', 'text', 'pen', 'flush']);
  release();
  await tick();
  assert.match(ui.button.textContent, /Reloading…/);
  assert.equal(ui.button.getAttribute('aria-busy'), 'true');
  assert.deepEqual(ui.calls, ['checkpoint', 'text', 'pen', 'flush', 'reload']);
  assert.equal(ui.saved.size, 1);
});

test('a failed save or restart keeps Sheet open and restores the Reload button', async () => {
  for (const options of [{ finishEditing: async () => { throw Error('Save failed'); } }, { flush: async () => { throw Error('Write failed'); } }, { reload: async () => { throw Error('Restart failed'); } }, { reload: async () => ({ status: 'error' }) }]) {
    const ui = reloadUI(options);
    ui.click();
    await tick();
    assert.equal(ui.app.inert, false);
    assert.equal(ui.button.disabled, false);
    assert.equal(ui.button.getAttribute('aria-busy'), 'false');
    assert.equal(ui.document.documentElement.classList.contains('sheet-reloading'), false);
    assert.match(ui.errors[0], /Reload stopped/);
    assert.equal(ui.saved.size, 0);
    if (!options.reload) assert.equal(ui.calls.includes('reload'), false);
  }
});

test('the focused inspector field commits before the pending-write drain', async () => {
  const ui = reloadUI();
  const field = ui.document.createElement('input');
  field.blur = () => { ui.calls.push('blur'); };
  Object.defineProperty(ui.document, 'activeElement', { value: field });
  ui.click();
  await tick();
  assert.deepEqual(ui.calls, ['checkpoint', 'text', 'pen', 'blur', 'flush', 'reload']);
});

test('unsupported desktop bridge, update installation, modal and comment draft never silently refresh', async () => {
  const missing = reloadUI({ bridge: false }); missing.click();
  assert.match(missing.errors[0], /desktop app/);
  assert.deepEqual(missing.calls, []);
  const installing = reloadUI({ installing: true }); installing.menu();
  assert.match(installing.errors[0], /update is being installed/);
  assert.deepEqual(installing.calls, []);
  const dragging = reloadUI({ dragging: true }); dragging.menu();
  assert.match(dragging.errors[0], /Finish dragging or drawing/);
  assert.deepEqual(dragging.calls, []);
  const modal = reloadUI(); modal.document.querySelector('#dialog').setAttribute('open', ''); modal.menu();
  assert.match(modal.errors[0], /open dialog/);
  assert.deepEqual(modal.calls, []);
  const comment = reloadUI(); comment.app.insertAdjacentHTML('beforeend', '<textarea id="comment-input">Keep my draft</textarea>'); comment.menu();
  assert.match(comment.errors[0], /comment draft/);
  assert.deepEqual(comment.calls, []);
});

test('a reload restores the same file selection and canvas position once', async () => {
  const ui = reloadUI();
  ui.click();
  await tick();
  ui.store.views = {};
  ui.store.selection = [];
  ui.restore();
  assert.equal(ui.store.views['["file","page"]'].zoom, 1);
  assert.equal(ui.store.views['["file","page"]'].x, 40);
  assert.deepEqual(ui.store.selection, ['board']);
  assert.equal(ui.saved.size, 0);
  ui.store.selection = [];
  ui.restore();
  assert.deepEqual(ui.store.selection, []);
});

test('unapplied CSS survives Reload and the keyboard command until the draft is restored', async () => {
  const ui = reloadUI();
  ui.app.insertAdjacentHTML('beforeend', '<textarea id="css-editor">color: red;</textarea>');
  const css = ui.document.querySelector('#css-editor');
  css.defaultValue = 'color: red;';
  css.value = 'color: blue;';
  ui.click();
  ui.menu();
  await tick();
  assert.deepEqual(ui.calls, []);
  assert.equal(css.value, 'color: blue;');
  assert.equal(ui.app.inert, false);
  assert.equal(ui.button.disabled, false);
  assert.equal(ui.errors.length, 2);
  assert.match(ui.errors[0], /Apply or undo your CSS edits/);
  css.value = css.defaultValue;
  ui.click();
  await tick();
  assert.equal(ui.calls.at(-1), 'reload');
});
