import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { newFile, locate } from '../src/core/document.mjs';
import { selectionLink } from '../src/core/links.mjs';

const storeSource = (await fs.readFile(new URL('../public/app/store.mjs', import.meta.url), 'utf8'))
  .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
const mainSource = await fs.readFile(new URL('../public/app/main.mjs', import.meta.url), 'utf8');
const menuSource = mainSource.slice(mainSource.indexOf('function contextMenu('), mainSource.indexOf("$('#canvas').addEventListener('contextmenu'"));
const snapshot = file => ({ file, activeFileId: file.id, files: [{ id: file.id, name: file.name }], openTabs: [file.id], pinnedFileIds: [], history: {}, activity: [] });

function client(initial, opened, url, result, error) {
  const requests = [], events = [];
  const context = {
    URLSearchParams, locate, location: new URL(url), setTimeout: () => 1, clearTimeout() {},
    EventSource: class { constructor() { events.push(this); } addEventListener() {} },
    fetch: async (path, options) => {
      if (path === '/api/bootstrap') return { json: async () => ({ token: 'test', origin: 'http://localhost:4317', ...snapshot(initial) }) };
      requests.push(JSON.parse(options.body));
      return { ok: !error, json: async () => error ? { error } : { result, snapshot: snapshot(opened) } };
    },
  };
  vm.runInNewContext(storeSource + '\nglobalThis.client = { store, bootstrap };', context);
  return { ...context.client, requests, events };
}

test('the shared canvas/layers menu copies exact multi-selection and disables empty selection', async () => {
  const copied = [], store = { origin: 'http://localhost:4317', file: { id: 'FILE123456' }, selection: ['1-0', '2-0'] };
  let items;
  const context = { store, selectionLink, selectedNodes: () => [{ node: { id: '1-0', type: 'frame' } }], menu: (_point, value) => { items = value; }, cmd: {}, htmlDialog() {}, copy: text => copied.push(text) };
  vm.runInNewContext(menuSource + '\nglobalThis.show = contextMenu;', context);
  context.show(0, 0);
  const action = items.find(i => i.label === 'Copy link');
  assert.equal(action.disabled, false);
  await action.run();
  assert.equal(copied[0], 'http://localhost:4317/?file=FILE123456&node=1-0&node=2-0');
  store.selection = [];
  context.show(0, 0);
  assert.equal(items.find(i => i.label === 'Copy link').disabled, true);
});

test('booting a link in an already-open file applies the target page despite unchanged revision', async () => {
  const initial = newFile('Design');
  const targetPage = { id: 'p-2', name: 'Target', children: [{ id: '1-0', type: 'artboard', children: [] }] };
  initial.pages.push(targetPage);
  const opened = structuredClone(initial);
  opened.activePageId = targetPage.id;
  const result = { fileId: initial.id, pageId: targetPage.id, nodeIds: ['1-0'] };
  const c = client(initial, opened, selectionLink('http://localhost:4317', initial.id, ['1-0']), result);
  const boot = await c.bootstrap();
  assert.equal(c.store.file.activePageId, targetPage.id);
  assert.deepEqual(Array.from(c.store.selection), ['1-0']);
  assert.deepEqual(boot.target, result);
  assert.equal(c.requests[0].op, 'open_reference');
  assert.equal(c.events.length, 1);
});

test('invalid links return a user-visible error while keeping the editor usable', async () => {
  const initial = newFile('Keep this file');
  const c = client(initial, initial, 'http://localhost:4317/?file=missing&node=1-0', null, 'Linked file not found');
  assert.equal((await c.bootstrap()).linkError, 'Linked file not found');
  assert.equal(c.store.file.id, initial.id);
  assert.equal(c.events.length, 1, 'live updates still connect');
});
