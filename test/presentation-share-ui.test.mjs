import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { newFile } from '../src/core/document.mjs';
import { initialPresentation, presentationSequence } from '../public/app/presentation-model.mjs';

const source = (await fs.readFile(new URL('../public/app/presentation-share.mjs', import.meta.url), 'utf8'))
  .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
const available = (presentations = [], publishing = null) => ({ configured: true, available: true, presentations, publishing });
const link = (title, character = 'a') => ({ id: character.repeat(43), title, screenCount: 2, createdAt: '2026-10-15T00:00:00Z', expiresAt: null, sourceRevision: 0, url: `https://sheet.example/p/${character.repeat(43)}` });

function sharing() {
  const { document, window } = parseHTML('<html><body><aside></aside></body></html>');
  let focused = document.body;
  Object.defineProperty(document, 'activeElement', { get: () => focused });
  window.HTMLElement.prototype.focus = function () { focused = this; };
  window.HTMLElement.prototype.showModal = function () { this.open = true; };
  window.HTMLElement.prototype.close = function () { this.open = false; this.dispatchEvent(new window.Event('close')); };
  const root = document.querySelector('aside');
  const file = newFile('Studio');
  file.pages[0].children = [1, 2].map(number => ({ id: `${number}-0`, type: 'artboard', name: `Screen ${number}`, children: [] }));
  const store = { file, activeFileId: file.id, selection: [], token: 'test-token' };
  const listeners = [], requests = [], timers = new Map(), toasts = [], copies = [];
  let nextTimer = 1;
  const context = {
    store, document, window, URL, AbortController, queueMicrotask, Event: window.Event,
    on: listener => listeners.push(listener), initialPresentation, presentationSequence,
    icons: { link: '<svg></svg>', chevronDown: '<svg></svg>' },
    esc: value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]),
    copy: async text => { copies.push(text); return true; }, toast: message => toasts.push(message),
    setTimeout: callback => { const id = nextTimer++; timers.set(id, callback); return id; },
    clearTimeout: id => timers.delete(id),
    // Deliberately allow late responses after abort, as a transport or JSON parse may already have completed.
    fetch: (url, options) => new Promise(resolve => requests.push({ url, ...options, resolve: data => resolve({ ok: true, json: async () => data }) })),
  };
  vm.runInNewContext(source + '\nglobalThis.sharing = { presentationShareMarkup, bindPresentationShare, openPresentationShare, closePresentationShare };', context);
  const render = () => {
    root.innerHTML = context.sharing.presentationShareMarkup();
    context.sharing.bindPresentationShare(root, render);
  };
  const tick = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };
  return {
    store, file, root, requests, timers, toasts, copies, document, window, render, tick,
    open: options => context.sharing.openPresentationShare(options),
    close: () => context.sharing.closePresentationShare(),
    get modal() { return document.querySelector('.presentation-share-dialog'); },
    markup: () => context.sharing.presentationShareMarkup(),
    click: selector => { const element = root.querySelector(selector); assert.ok(element, `missing ${selector}`); element.click(); },
    // File activation alone may not invalidate the inspector's cached markup.
    switchTo: activeFileId => { store.activeFileId = activeFileId; listeners.forEach(listener => listener()); },
    runTimer: () => { const entry = timers.entries().next().value; assert.ok(entry, 'expected a progress timer'); timers.delete(entry[0]); entry[1](); },
  };
}

test('Dashboard aborts a pending list and returning to the retained file rejects the old response', async () => {
  const ui = sharing();
  ui.render();
  ui.click('[data-share-toggle]');
  await ui.tick();
  assert.equal(ui.requests.length, 1);
  const oldRequest = ui.requests[0];
  ui.switchTo(null);
  assert.equal(ui.store.file, ui.file, 'Dashboard retains the previous file');
  assert.equal(ui.markup(), '', 'Dashboard does not provide file sharing controls');
  assert.equal(oldRequest.signal.aborted, true);

  ui.switchTo(ui.file.id);
  await ui.tick();
  assert.equal(ui.requests.length, 2, 'returning starts a fresh list request');
  ui.requests[1].resolve(available([link('Current snapshot')]));
  await ui.tick();
  assert.match(ui.root.textContent, /Current snapshot/);
  oldRequest.resolve(available([link('Stale snapshot', 'b')]));
  await ui.tick();
  assert.match(ui.root.textContent, /Current snapshot/);
  assert.doesNotMatch(ui.root.textContent, /Stale snapshot|Checking presentation sharing/);
});

test('returning after a pending publish reconciles server progress and clears stale creating state', async () => {
  const ui = sharing();
  ui.render();
  ui.click('[data-share-toggle]');
  await ui.tick();
  ui.requests[0].resolve(available());
  await ui.tick();
  ui.click('[data-share-create]');
  const pendingCreate = ui.requests[1];
  assert.equal(pendingCreate.method, 'POST');
  assert.match(ui.root.textContent, /Creating presentation/);
  ui.switchTo(null);
  assert.equal(pendingCreate.signal.aborted, true);
  assert.equal(ui.timers.size, 0, 'Dashboard stops progress polling');

  ui.switchTo(ui.file.id);
  await ui.tick();
  ui.requests[2].resolve(available([], { done: 1, total: 2 }));
  await ui.tick();
  assert.match(ui.root.textContent, /1 of 2 screens/);
  pendingCreate.resolve(link('Stale create response', 'b'));
  await ui.tick();
  assert.match(ui.root.textContent, /1 of 2 screens/, 'an old create completion cannot clear current server progress');
  assert.doesNotMatch(ui.root.textContent, /Stale create response/);
  assert.deepEqual(ui.toasts, []);

  ui.runTimer();
  assert.match(ui.requests[3].url, /\/progress\?/);
  ui.requests[3].resolve({ publishing: null });
  await ui.tick();
  assert.equal(ui.requests.length, 5, 'finished progress triggers list reconciliation');
  ui.requests[4].resolve(available([link('Finished on server')]));
  await ui.tick();
  assert.match(ui.root.textContent, /Finished on server/);
  assert.doesNotMatch(ui.root.textContent, /Creating presentation|Creating…/);
  assert.equal(ui.root.querySelector('[data-share-create]').disabled, false);
  assert.equal(ui.timers.size, 0);
});

test('reopening sharing refreshes links changed by another client without hiding the options', async () => {
  const ui = sharing();
  ui.render();
  ui.click('[data-share-toggle]');
  await ui.tick();
  ui.requests[0].resolve(available());
  await ui.tick();
  assert.match(ui.root.textContent, /No active links/);

  ui.click('[data-share-toggle]');
  await ui.tick();
  assert.equal(ui.requests.length, 1, 'collapsing does not request a list');
  ui.click('[data-share-toggle]');
  assert.equal(ui.requests.length, 2);
  assert.ok(ui.root.querySelector('[data-share-create]'), 'the form remains usable during quiet refresh');
  ui.requests[1].resolve(available([link('Created in another client')]));
  await ui.tick();
  assert.match(ui.root.textContent, /Created in another client/);
  assert.equal(ui.root.querySelector('[data-share-toggle]').getAttribute('aria-expanded'), 'true');
});

test('Share dialog publishes the presentation scope and keeps copy links in sync with the inspector', async () => {
  const ui = sharing();
  ui.render();
  ui.open({ scope: 'selected', boardIds: ['2-0'] });
  assert.match(ui.modal.textContent, /Checking presentation sharing/);
  ui.requests[0].resolve(available());
  await ui.tick();
  assert.match(ui.modal.textContent, /1 screen will be shared/);
  ui.modal.querySelector('[data-share-create]').click();
  const body = JSON.parse(ui.requests[1].body);
  assert.equal(body.scope, 'selected');
  assert.deepEqual(body.boardIds, ['2-0'], 'share the set from Play even when editor selection is empty');
  assert.equal(body.fileId, ui.file.id);
  ui.requests[1].resolve(link('Ready for client'));
  await ui.tick();
  assert.match(ui.modal.textContent, /Ready for client/);
  ui.modal.querySelector('[data-share-copy]').click();
  await ui.tick();
  assert.equal(ui.modal.querySelector('[data-share-copy]').textContent, 'Copied');
  assert.equal(ui.modal.querySelector('.presentation-share-url').value, `https://sheet.example/p/${'a'.repeat(43)}`);
  assert.deepEqual(ui.copies, [`https://sheet.example/p/${'a'.repeat(43)}`]);
  ui.close();
  ui.click('[data-share-toggle]');
  assert.match(ui.root.textContent, /Ready for client/, 'the modal must not replace the inspector render callback');
});

test('closing Share during creation keeps the result available when reopening', async () => {
  const ui = sharing();
  ui.open();
  ui.requests[0].resolve(available());
  await ui.tick();
  ui.modal.querySelector('[data-share-create]').click();
  const publishing = ui.requests[1];
  ui.close();
  assert.equal(ui.modal, null);
  assert.equal(publishing.signal.aborted, false, 'closing a dialog does not cancel an accepted publication');
  publishing.resolve(link('Created while closed'));
  await ui.tick();
  ui.open();
  assert.match(ui.modal.textContent, /Created while closed/);
  assert.equal(ui.modal.querySelector('[data-share-create]').disabled, false);
  ui.close();
});

test('switching designs closes Share and ignores the old design response', async () => {
  const ui = sharing();
  ui.open();
  const loading = ui.requests[0];
  ui.switchTo(null);
  assert.equal(ui.modal, null);
  assert.equal(loading.signal.aborted, true);
  loading.resolve(available([link('Old design link')]));
  await ui.tick();
  assert.equal(ui.modal, null);
  assert.deepEqual(ui.copies, []);
});
