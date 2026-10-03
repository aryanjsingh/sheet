// Real editor with mocked named SSE events. Run with node test/cursors-smoke.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { startSheet } from '../src/server/main.mjs';

const dataDir = await fs.mkdtemp(path.resolve('.cursors-smoke-'));
let server, browser;
try {
  server = await startSheet({ port: 4330, dataDir });
  browser = await chromium.launch();
  const p = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const errors = [], posts = [];
  p.on('pageerror', e => errors.push(e.message));
  await p.addInitScript(() => {
    const Native = window.EventSource;
    window.EventSource = class extends Native {
      constructor(...args) { super(...args); window.testEvents = this; }
    };
  });
  await p.route('**/api/presence', async route => {
    posts.push({ body: route.request().postDataJSON(), auth: route.request().headers().authorization, time: Date.now() });
    await route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"Not found"}' });
  });
  await p.goto(server.origin);
  await p.waitForFunction(() => window.testEvents && document.querySelector('#local-presence .you'));
  const state = await p.evaluate(async () => {
    const { store } = await import('/app/store.mjs');
    const { view, setZoom } = await import('/app/canvas.mjs');
    setZoom(1); Object.assign(view(), { x: 40, y: 50 }); setZoom(1);
    return { fileId: store.file.id, pageId: store.file.activePageId, token: store.token };
  });
  const event = (name, data) => p.evaluate(({ name, data }) => window.testEvents.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(data) })), { name, data });
  const peer = { deviceId: 'peer-a', name: 'Ada Lane', color: '#FFC700', online: true, fileId: state.fileId, pageId: state.pageId };
  const team = peers => event('team', { status: 'online', peers, pending: 0 });
  const presence = (changes = {}) => event('presence', { ...peer, x: 100, y: 120, ...changes });
  await team([peer]); await presence();
  await p.waitForSelector('.peer-cursor');
  const canvas = await p.locator('#canvas').boundingBox();
  let r = await p.locator('.peer-cursor').boundingBox();
  assert.ok(Math.abs(r.x - canvas.x - 140) < 1);
  assert.ok(Math.abs(r.y - canvas.y - 170) < 1);
  assert.equal(await p.locator('.cursor-name').textContent(), peer.name);
  assert.equal(await p.locator('.cursor-name').evaluate(el => getComputedStyle(el).color), 'rgb(25, 25, 25)');
  assert.equal(await p.locator('.peer-avatar').textContent(), 'AL');
  const blue = { ...peer, color: '#0D99FF' };
  await team([blue]); await presence({ color: blue.color });
  await p.waitForFunction(() => getComputedStyle(document.querySelector('.cursor-name')).color === 'rgb(255, 255, 255)');
  await p.evaluate(async () => {
    const { view, setZoom } = await import('/app/canvas.mjs');
    view().x += 70; view().y -= 30; setZoom(view().zoom);
  });
  await p.waitForFunction(({ x, y }) => {
    const r = document.querySelector('.peer-cursor').getBoundingClientRect();
    return Math.abs(r.x - x) < 1 && Math.abs(r.y - y) < 1;
  }, { x: canvas.x + 210, y: canvas.y + 140 });
  await p.locator('.peer-avatar').click();
  const centered = await p.evaluate(async () => {
    const { view, visibleArea } = await import('/app/canvas.mjs');
    const v = view(), a = visibleArea();
    return Math.abs(v.x + 100 * v.zoom - a.cx) < 1 && Math.abs(v.y + 120 * v.zoom - a.cy) < 1;
  });
  assert.ok(centered);
  await presence({ x: null });
  assert.equal(await p.locator('.peer-cursor').count(), 0);
  await presence(); await team([{ ...blue, online: false }]);
  assert.equal(await p.locator('.peer-cursor').count(), 0);
  assert.equal(await p.locator('.peer-avatar').count(), 0);

  const otherPage = await p.evaluate(async () => (await import('/app/store.mjs')).ui('create_page', { name: 'Second page' }));
  const other = { ...blue, pageId: otherPage.pageId };
  await team([other]); await presence({ pageId: other.pageId });
  assert.equal(await p.locator('.peer-cursor').count(), 0);
  assert.match(await p.locator('.peer-avatar').getAttribute('title'), /Second page/);
  await p.locator('.peer-avatar').click();
  await p.waitForFunction(async id => (await import('/app/store.mjs')).store.file.activePageId === id, other.pageId);
  await p.waitForSelector('.peer-cursor');
  await presence({ pageId: other.pageId, x: null });

  await p.mouse.move(canvas.x + 100, canvas.y + 100);
  await p.waitForTimeout(70);
  posts.length = 0;
  await p.evaluate(() => {
    const c = document.querySelector('#canvas'), r = c.getBoundingClientRect();
    for (let i = 0; i < 100; i++) c.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + 100 + i, clientY: r.top + 150 }));
  });
  await p.waitForTimeout(90);
  assert.ok(posts.length >= 1 && posts.length <= 2, `burst sent ${posts.length} posts`);
  const expected = await p.evaluate(async () => { const v = (await import('/app/canvas.mjs')).view(); return { x: (199 - v.x) / v.zoom, y: (150 - v.y) / v.zoom }; });
  assert.equal(posts.at(-1).body.x, expected.x);
  assert.equal(posts.at(-1).body.y, expected.y);
  assert.equal(posts.at(-1).auth, `Bearer ${state.token}`);
  if (posts.length === 2) assert.ok(posts[1].time - posts[0].time >= 28);
  await p.mouse.move(0, 0); await p.waitForTimeout(70);
  assert.equal(posts.at(-1).body.x, null);
  await p.evaluate(() => window.dispatchEvent(new Event('blur'))); await p.waitForTimeout(70);
  assert.equal(posts.at(-1).body.x, null);
  await event('team', { status: 'off', peers: [other], pending: 0 });
  const count = posts.length;
  await p.mouse.move(canvas.x + 120, canvas.y + 120); await p.waitForTimeout(70);
  assert.equal(posts.length, count);
  assert.equal(await p.locator('.peer-avatar').count(), 0);
  assert.deepEqual(errors, []);
  console.log('cursors smoke passed: projection, contrast, pan, avatars, page switching, hide and throttled presence');
} finally {
  await browser?.close(); await server?.stop();
  await fs.rm(dataDir, { recursive: true, force: true });
}
