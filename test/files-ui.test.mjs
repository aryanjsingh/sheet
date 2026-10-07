import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';

const source = (await fs.readFile(new URL('../public/app/files.mjs', import.meta.url), 'utf8'))
  .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
const markup = await fs.readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const file = (id, revision = 1) => ({ id, name: `Design ${id}`, revision, activePageId: 'page', updatedAt: '2026-10-07T00:00:00Z' });
const png = (degraded = false) => new Response('preview', { headers: { 'Content-Type': 'image/png', ...(degraded ? { 'X-Sheet-Preview-Degraded': '1' } : {}) } });

function gallery(files, responses = []) {
  const window = parseHTML(markup), { document, MutationObserver } = window;
  const store = { files, pinnedFileIds: [], activeFileId: null, file: null, token: 'local-token' };
  const requests = [], revoked = [], timers = new Map(), mutations = [], calls = [];
  let observer, nextTimer = 1, nextURL = 1;
  const list = document.querySelector('#files-list');
  const mutationObserver = new MutationObserver(records => mutations.push(...records));
  mutationObserver.observe(list, { childList: true, subtree: true, attributes: true, characterData: true });
  const context = {
    document, store, AbortController,
    $: (selector, root = document) => root.querySelector(selector),
    h: html => { const template = document.createElement('template'); template.innerHTML = html; return template.content.firstElementChild; },
    icons: { grid: '<svg></svg>', rows: '<svg></svg>', artboard: '<svg></svg>', pin: '<svg></svg>' },
    localStorage: { getItem: () => null, setItem() {} }, ui: async (op, args) => { calls.push([op, JSON.parse(JSON.stringify(args))]); }, fail: error => { throw error; },
    IntersectionObserver: class {
      constructor(callback) { this.callback = callback; this.targets = new Set(); observer = this; }
      observe(element) { this.targets.add(element); }
      unobserve(element) { this.targets.delete(element); }
      disconnect() { this.targets.clear(); }
    },
    Image: class { constructor() { const image = document.createElement('img'); image.decode = async () => {}; return image; } },
    fetch: async (url, options) => {
      requests.push({ url, signal: options.signal });
      const response = responses.shift();
      return typeof response === 'function' ? response(options.signal) : response || png();
    },
    URL: { createObjectURL: () => `blob:preview-${nextURL++}`, revokeObjectURL: url => revoked.push(url) },
    setInterval: callback => { const id = nextTimer++; timers.set(id, callback); return id; },
    clearInterval: id => timers.delete(id),
    addEventListener: window.addEventListener.bind(window),
  };
  vm.runInNewContext(source + '\nglobalThis.renderGallery = renderFiles;', context);
  const tick = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  return {
    document, store, list, requests, revoked, timers, mutations, calls, tick,
    render: () => context.renderGallery(),
    card: id => list.querySelector(`[data-file-id="${id}"]`),
    resetMutations: async () => { await tick(); mutations.length = 0; },
    intersect: () => observer.callback([...observer.targets].map(target => ({ target, isIntersecting: true }))),
    event: (name, persisted = false) => { const event = new window.Event(name); event.persisted = persisted; window.dispatchEvent(event); },
  };
}

test('hidden Files snapshots only remove deleted cards and defer all other DOM changes', async () => {
  const a = file('a'), b = file('b');
  const g = gallery([a, b]);
  g.render();
  const original = g.card('a');
  g.store.activeFileId = 'a'; g.render();
  assert.equal(g.timers.size, 0);
  await g.resetMutations();
  g.store.files = [{ ...a, name: 'Renamed while hidden', revision: 2 }, b, file('c')];
  g.render(); g.render();
  await g.tick();
  assert.equal(g.mutations.length, 0, 'hidden snapshots do not rewrite names, times, or previews');
  assert.equal(g.card('a'), original);
  assert.equal(g.card('c'), null, 'new cards wait until Files is visible');
  assert.equal(g.requests.length, 0);
  g.store.files = [g.store.files[0], g.store.files[2]];
  g.render();
  await g.tick();
  assert.equal(g.card('b'), null);
  assert.ok(g.mutations.some(record => [...record.removedNodes].some(node => node.dataset?.fileId === 'b')));
  assert.ok(g.mutations.every(record => record.type === 'childList' && !record.addedNodes.length));
  g.store.activeFileId = null; g.render();
  assert.equal(g.card('a'), original, 'reopening keeps the surviving card');
  assert.equal(g.card('a').querySelector('.files-name').textContent, 'Renamed while hidden');
  assert.ok(g.card('c'));
  assert.equal(g.timers.size, 1);
});

test('pinned files lead the Dashboard in pin order and toggle without rebuilding cards', async () => {
  const g = gallery([file('a'), file('b'), file('c')]);
  const layout = () => [...g.list.children].map(el => el.dataset.fileId || el.textContent);
  g.render();
  assert.deepEqual(layout(), ['a', 'b', 'c'], 'no section headings until something is pinned');
  const original = g.card('c');
  const pin = id => g.card(id).querySelector('.files-pin');
  assert.equal(pin('c').getAttribute('aria-label'), 'Pin Design c');
  pin('c').click();
  assert.deepEqual(g.calls.at(-1), ['set_pinned', { fileId: 'c', pinned: true }]);
  g.store.pinnedFileIds = ['c', 'a']; g.render();
  assert.deepEqual(layout(), ['Pinned', 'c', 'a', 'Recent', 'b']);
  assert.equal(g.card('c'), original, 'pinning moves the existing card');
  assert.equal(pin('c').getAttribute('aria-pressed'), 'true');
  assert.equal(pin('c').title, 'Unpin from Dashboard');
  assert.equal(pin('b').getAttribute('aria-pressed'), 'false');
  pin('a').click();
  assert.deepEqual(g.calls.at(-1), ['set_pinned', { fileId: 'a', pinned: false }]);
  g.card('a').querySelector('.files-open').click();
  assert.deepEqual(g.calls.at(-1), ['open_file', { fileId: 'a' }], 'opening and pinning are separate controls');
  g.store.pinnedFileIds = ['c', 'a', 'b']; g.render();
  assert.deepEqual(layout(), ['Pinned', 'c', 'a', 'b'], 'Recent disappears when every file is pinned');
  g.store.files = [file('a'), file('b')]; g.store.pinnedFileIds = ['c', 'a', 'b']; g.render();
  assert.deepEqual(layout(), ['Pinned', 'a', 'b'], 'pins for deleted files are ignored');
  g.store.pinnedFileIds = []; g.render();
  assert.deepEqual(layout(), ['a', 'b']);
  assert.equal(pin('a').getAttribute('aria-pressed'), 'false');
});

test('visible revisions reload previews without replacing cards or overriding their accessible text', async () => {
  const g = gallery([file('a')]);
  g.render(); g.intersect(); await g.tick();
  const card = g.card('a');
  assert.equal(card.hasAttribute('aria-label'), false);
  assert.match(card.querySelector('.files-edited').textContent, /Edited/);
  assert.equal(g.requests.length, 1);
  g.render(); g.intersect(); await g.tick();
  assert.equal(g.requests.length, 1, 'unchanged snapshots reuse the loaded preview');
  g.store.files = [{ ...g.store.files[0], revision: 2 }];
  g.render(); await g.tick();
  assert.equal(g.card('a'), card);
  assert.equal(g.requests.length, 2, 'visible content changes request a fresh preview');
  assert.deepEqual(g.revoked, ['blob:preview-1']);
});

test('BFcache restoration restarts previews and the clock even when old requests settle late', async () => {
  let finishOld;
  const g = gallery([file('a'), file('b'), file('c')], [() => new Promise(resolve => { finishOld = resolve; })]);
  g.render(); g.intersect(); await g.tick();
  assert.equal(g.requests.length, 3, 'two slots drain normally while one response waits');
  assert.equal(g.timers.size, 1);
  g.event('pagehide', true);
  assert.equal(g.requests[0].signal.aborted, true);
  assert.equal(g.timers.size, 0);
  assert.equal(g.revoked.length, 2, 'loaded blob URLs are released on pagehide');
  g.render();
  assert.equal(g.requests.length, 3, 'snapshots cannot restart work while the page is hidden');
  g.event('pageshow', true); g.intersect(); await g.tick();
  assert.equal(g.timers.size, 1, 'the restored gallery gets a fresh edit-time clock');
  assert.equal(g.requests.length, 6, 'all card statuses reset, including loaded and aborted previews');
  const restoredImage = g.card('a').querySelector('img');
  assert.ok(restoredImage);
  finishOld(png()); await g.tick();
  assert.equal(g.card('a').querySelector('img'), restoredImage, 'late pre-navigation responses cannot overwrite restored previews');
  assert.equal(g.requests.length, 6);
  g.store.files = g.store.files.map(f => ({ ...f, revision: 2 }));
  g.render(); await g.tick();
  assert.equal(g.requests.length, 9, 'late finalizers do not corrupt preview concurrency after restore');
});

test('degraded thumbnails stay visible and retry only on a later Files visit', async () => {
  let finishRefresh;
  const g = gallery([file('a')], [png(true), () => new Promise(resolve => { finishRefresh = resolve; })]);
  g.render(); g.intersect(); await g.tick();
  const card = g.card('a'), firstImage = card.querySelector('img');
  assert.ok(firstImage, 'a degraded response still displays its image');
  assert.match(card.querySelector('.files-preview').title, /Some assets/);
  g.render(); g.intersect(); await g.tick();
  assert.equal(g.requests.length, 1, 'live snapshots do not loop on a degraded preview');
  g.store.activeFileId = 'a'; g.render();
  g.store.activeFileId = null; g.render(); g.intersect(); await g.tick();
  assert.equal(g.requests.length, 2);
  assert.equal(card.querySelector('img'), firstImage, 'the previous image remains while refreshing');
  assert.deepEqual(g.revoked, []);
  finishRefresh(png()); await g.tick();
  assert.notEqual(card.querySelector('img'), firstImage);
  assert.deepEqual(g.revoked, ['blob:preview-1'], 'the replaced image is released');
  assert.equal(card.querySelector('.files-preview').title, '');
  g.store.activeFileId = 'a'; g.render();
  g.store.activeFileId = null; g.render(); g.intersect(); await g.tick();
  assert.equal(g.requests.length, 2, 'a complete replacement is reused on subsequent visits');
});

test('a failed refresh preserves the degraded image for the next visit', async () => {
  const g = gallery([file('a')], [png(true), new Response('', { status: 500 })]);
  g.render(); g.intersect(); await g.tick();
  const firstImage = g.card('a').querySelector('img');
  g.store.activeFileId = 'a'; g.render();
  g.store.activeFileId = null; g.render(); g.intersect(); await g.tick();
  assert.equal(g.card('a').querySelector('img'), firstImage);
  assert.deepEqual(g.revoked, []);
  assert.equal(g.card('a').querySelector('.files-preview').hasAttribute('aria-busy'), false);
  g.render(); g.intersect(); await g.tick();
  assert.equal(g.requests.length, 2);
  g.store.activeFileId = 'a'; g.render();
  g.store.activeFileId = null; g.render(); g.intersect(); await g.tick();
  assert.equal(g.requests.length, 3, 'a later visit can recover from the failed refresh');
});
