import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';

const source = (await fs.readFile(new URL('../public/app/cursors.mjs', import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '');
function editor() {
  const { document, window } = parseHTML('<html><body><div id="canvas"></div><div id="team-presence"></div></body></html>');
  const canvas = document.querySelector('#canvas');
  canvas.getBoundingClientRect = () => ({ left: 200, top: 30 });
  const store = { file: { id: 'file', activePageId: 'page', pages: [{ id: 'page', name: 'First' }, { id: 'other', name: 'Second' }] }, team: { status: 'online', peers: [] } };
  const v = { x: 40, y: 50, zoom: 2 }, posts = [], centers = [], frames = new Map(), timers = new Map();
  let now = 100, id = 0, change, presence;
  const context = { window, store, performance: { now: () => now }, view: () => v,
    $: s => document.querySelector(s), h: html => { const t = document.createElement('template'); t.innerHTML = html; return t.content.firstChild; },
    on: fn => change = fn, onPresence: fn => presence = fn,
    post: (url, body) => { posts.push({ url, body, now }); return Promise.reject(Error('404')); },
    ui: async (_, { pageId }) => { store.file.activePageId = pageId; change('remote'); },
    centerOn: (x, y) => centers.push([x, y]),
    requestAnimationFrame: fn => { frames.set(++id, fn); return id; }, cancelAnimationFrame: id => frames.delete(id),
    setTimeout: (fn, delay) => { timers.set(++id, { fn, at: now + delay }); return id; }, clearTimeout: id => timers.delete(id),
  };
  vm.runInNewContext(source, context);
  change('state');
  now += 33; posts.length = 0;
  const peer = { deviceId: 'a', name: 'Ada Lane', color: '#FFC700', online: true, fileId: 'file', pageId: 'page' };
  return { document, window, store, v, posts, frames, centers, peer,
    team: (peers, status = 'online') => { store.team = { status, peers }; change('team'); },
    presence: data => presence({ ...peer, x: 100, y: 120, ...data }),
    change: () => change('remote'),
    move: (x, y) => { const e = new window.Event('pointermove'); Object.assign(e, { clientX: x, clientY: y }); canvas.dispatchEvent(e); },
    leave: () => canvas.dispatchEvent(new window.Event('pointerleave')),
    advance: ms => { now += ms; for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); } },
    frame: ms => { now += ms; const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(fn => fn(now)); },
  };
}
test('peer cursors project, smooth in world space, contrast, expire and stop their animation loop', () => {
  const e = editor(); e.team([e.peer]); e.presence(); e.frame(16);
  const cursor = () => e.document.querySelector('.peer-cursor');
  assert.equal(cursor().style.transform, 'translate(240px, 290px)');
  assert.equal(cursor().querySelector('.cursor-name').textContent, 'Ada Lane');
  assert.equal(cursor().querySelector('.cursor-name').style.color, '#191919');
  e.team([{ ...e.peer, color: '#0D99FF' }]); e.frame(16);
  assert.equal(cursor().querySelector('.cursor-name').style.color, '#fff');
  e.v.x += 70; e.frame(16);
  assert.equal(cursor().style.transform, 'translate(310px, 290px)');
  e.presence({ x: 200 }); e.frame(16);
  const x = Number(/translate\(([^p]+)/.exec(cursor().style.transform)[1]);
  assert.ok(x > 310 && x < 510);
  e.frame(20000); assert.ok(Number(cursor().style.opacity) < 1);
  e.frame(300); assert.equal(cursor(), null); assert.equal(e.frames.size, 0);
  e.presence(); e.frame(16); e.presence({ x: null });
  assert.equal(cursor(), null); assert.equal(e.frames.size, 0);
  e.presence(); e.frame(16); e.team([{ ...e.peer, online: false }]);
  assert.equal(cursor(), null); assert.equal(e.frames.size, 0);
});
test('avatars show initials, navigate pages and center on the peer', async () => {
  const e = editor(); e.team([e.peer]); e.presence(); e.frame(16);
  let b = e.document.querySelector('.peer-avatar');
  assert.equal(b.textContent, 'AL'); b.click();
  assert.deepEqual(e.centers, [[100, 120]]);
  e.team([{ ...e.peer, pageId: 'other' }]); e.presence({ pageId: 'other' });
  b = e.document.querySelector('.peer-avatar'); assert.match(b.title, /Second/);
  b.click(); await Promise.resolve(); await Promise.resolve();
  assert.equal(e.store.file.activePageId, 'other'); assert.deepEqual(e.centers.at(-1), [100, 120]);
  e.team([{ ...e.peer, fileId: 'elsewhere' }]);
  assert.equal(e.document.querySelector('.peer-avatar'), null);
});
test('presence sends latest position at 33 ms, hides on leave, blur and page changes, and ignores off', () => {
  const e = editor(); e.move(300, 180);
  assert.equal(e.posts[0].body.x, 30); assert.equal(e.posts[0].body.y, 50);
  for (let i = 0; i < 100; i++) e.move(300 + i, 180);
  assert.equal(e.posts.length, 1); e.advance(32); assert.equal(e.posts.length, 1);
  e.advance(1); assert.equal(e.posts.length, 2); assert.equal(e.posts[1].body.x, 79.5);
  e.leave(); e.advance(33); assert.equal(e.posts.at(-1).body.x, null);
  e.move(400, 200); e.window.dispatchEvent(new e.window.Event('blur')); e.advance(33);
  assert.equal(e.posts.at(-1).body.x, null);
  e.store.file.activePageId = 'other'; e.change(); e.advance(33);
  assert.equal(e.posts.at(-2).body.pageId, 'page'); assert.equal(e.posts.at(-2).body.x, null);
  assert.equal(e.posts.at(-1).body.pageId, 'other'); assert.equal(e.posts.at(-1).body.x, null);
  e.store.file.id = 'next-file'; e.change(); e.advance(33);
  assert.equal(e.posts.at(-2).body.fileId, 'file');
  assert.equal(e.posts.at(-1).body.fileId, 'next-file');
  e.move(400, 200); e.team([], 'off'); e.advance(33);
  const count = e.posts.length; e.move(500, 200); e.advance(33); assert.equal(e.posts.length, count);
});
