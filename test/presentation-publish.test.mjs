import test from 'node:test';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import { createPresentations, shareRequest } from '../src/server/presentations.mjs';

const shareId = 'x'.repeat(43);
const config = { server: 'https://sharing.example', teamKey: 'private-team-key-'.repeat(3) };
const board = id => ({ id, name: id, type: 'artboard', styles: {}, children: [] });
const fixture = () => ({ id: 'file', revision: 7, activePageId: 'page', secret: 'must-not-leave-local-server', pages: [
  { id: 'page', name: 'App', children: [board('welcome'), { ...board('hidden'), hidden: true }, board('home')] },
  { id: 'other', name: 'Checkout', children: [board('payment')] },
] });
const input = () => ({ fileId: 'file', revision: 7, title: 'App review', scope: 'page', pageId: 'page', boardIds: [], expiresInDays: 7 });
const png = PNG.sync.write({ width: 2, height: 2, data: Buffer.alloc(16, 255) });
function harness(options = {}) {
  const file = fixture(), requests = [], captures = [];
  const service = createPresentations({
    ws: { getFile(id) { assert.equal(id, 'file'); return file; } }, paths: {}, readConfig: async () => config,
    browser: {
      async layout(snapshot) { return Object.fromEntries(snapshot.pages.flatMap(page => page.children).map(node => [node.id, { width: 390, height: 844 }])); },
      async capture(snapshot, id, settings) { captures.push({ snapshot, id, settings }); return png; },
    },
    fetchImpl: async (url, settings) => {
      requests.push({ url, settings });
      const result = url.endsWith('/capabilities') ? { version: 1 } : settings.method === 'POST' ? {
        id: shareId, title: 'App review', createdAt: '2026-10-15T00:00:00Z', expiresAt: '2026-10-22T00:00:00Z', screenCount: 2, sourceRevision: 7,
      } : { presentations: [] };
      return Response.json(result);
    }, ...options,
  });
  return { service, file, requests, captures };
}

test('sharing publishes only visible rendered pixels and minimal metadata, never source documents or credentials', async () => {
  const { service, file, requests, captures } = harness();
  const before = structuredClone(file);
  const result = await service.create(input());
  assert.equal(result.url, `https://sharing.example/p/${shareId}`);
  assert.deepEqual(captures.map(capture => capture.id), ['welcome', 'home']);
  assert.deepEqual(file, before);
  assert.equal(service.progress('file'), null);
  const payload = JSON.parse(requests.at(-1).settings.body);
  assert.deepEqual(Object.keys(payload).sort(), ['expiresInDays', 'screens', 'sourceFileId', 'sourceRevision', 'title']);
  assert.deepEqual(Object.keys(payload.screens[0]).sort(), ['height', 'name', 'pngBase64', 'width']);
  assert.ok(!JSON.stringify(payload).includes(file.secret));
  assert.ok(!JSON.stringify(result).includes(config.teamKey));
  for (const { settings } of requests) {
    assert.equal(settings.redirect, 'error', 'credentials must never follow a server redirect');
    assert.equal(settings.headers.Authorization, `Bearer ${config.teamKey}`);
  }
});

test('stale reviews, hidden selections and invalid choices fail before any cloud request', async () => {
  const { service, requests } = harness();
  for (const change of [
    { revision: 6 }, { scope: 'unknown' }, { scope: 'page', pageId: 'gone' }, { expiresInDays: 1 },
    { title: '' }, { title: 'a'.repeat(161) }, { scope: 'selected', boardIds: ['hidden'] },
  ]) await assert.rejects(service.create({ ...input(), ...change }));
  assert.equal(requests.length, 0);
});

test('screens are an immutable snapshot while publishing and only one job can run', async () => {
  let resolveCapture;
  const captureStarted = new Promise(resolve => { resolveCapture = resolve; });
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const seen = [];
  const { service, file } = harness({ browser: {
    async layout(snapshot) { return Object.fromEntries(snapshot.pages[0].children.map(node => [node.id, { width: 10, height: 10 }])); },
    async capture(snapshot, id) { seen.push(snapshot.pages[0].children[2].name); resolveCapture(); await hold; return png; },
  } });
  const pending = service.create(input());
  await captureStarted;
  assert.deepEqual(service.progress('file'), { done: 0, total: 2 });
  assert.equal(service.progress('another-file'), null);
  file.pages[0].children[2].name = 'Edited while rendering';
  await assert.rejects(service.create(input()), /Another presentation/);
  release();
  await pending;
  assert.deepEqual(seen, ['home', 'home']);
  assert.equal(service.progress('file'), null);
});

test('a failed render never uploads a partial snapshot and releases the publishing lock', async () => {
  let attempts = 0;
  const { service, requests } = harness({ browser: {
    async layout() { return { welcome: { width: 10, height: 10 }, home: { width: 10, height: 10 } }; },
    async capture() { if (++attempts === 2) throw Error('render failed'); return png; },
  } });
  await assert.rejects(service.create(input()), /could not be rendered/);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].url.endsWith('/capabilities'));
  assert.equal(service.progress('file'), null);
  assert.equal((await service.create(input())).id, shareId);
});

test('missing configuration and old servers return actionable availability without secrets', async () => {
  const missing = harness({ readConfig: async () => null });
  assert.deepEqual(await missing.service.list('file'), { configured: false, available: false, presentations: [], publishing: null });
  await assert.rejects(missing.service.create(input()), /Connect to your team/);
  const old = harness({ fetchImpl: async () => Response.json({ error: config.teamKey }, { status: 404 }) });
  const state = await old.service.list('file');
  assert.equal(state.needsUpdate, true);
  assert.equal(state.available, false);
  assert.ok(!JSON.stringify(state).includes(config.teamKey));
  await assert.rejects(old.service.create(input()), /presentation sharing update/);
});

test('unsafe server origins, fabricated share links and invalid revoke IDs are rejected', async () => {
  for (const server of ['http://public.example', 'https://user:pass@example.com', 'https://example.com/path', 'https://example.com/?token=secret']) {
    const { service } = harness({ readConfig: async () => ({ ...config, server }) });
    await assert.rejects(service.list('file'));
  }
  const { service } = harness({ fetchImpl: async () => Response.json({ presentations: [{ id: '../secrets' }] }) });
  assert.equal((await service.list('file')).available, false);
  await assert.rejects(service.revoke('../secrets'), /Invalid presentation/);
});

test('oversized cloud responses are cancelled and never become local editor output', async () => {
  let cancelled = false;
  const { service } = harness({ fetchImpl: async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(70_000)); },
    cancel() { cancelled = true; },
  })) });
  const result = await service.list('file');
  assert.equal(result.available, false);
  assert.match(result.error, /invalid response/);
  assert.equal(cancelled, true);
  await assert.rejects(service.create(null), /Invalid presentation options/);
});

test('frame selection excludes invisible nested screens without modifying its original board', () => {
  const file = fixture();
  file.pages[0].children[0].children = [
    { id: 'screen', name: 'Screen', type: 'frame', styles: {}, children: [] },
    { id: 'private', type: 'frame', styles: { display: 'none' }, children: [] },
  ];
  assert.deepEqual(shareRequest(file, { ...input(), scope: 'frames', frameBoardId: 'welcome' }).map(entry => entry.id), ['screen']);
});
