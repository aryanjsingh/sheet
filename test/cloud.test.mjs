import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { startCloud } from '../cloud/server.mjs';
import { chromium } from 'playwright';
import '../src/server/paths.mjs'; // use Sheet's bundled browser for the image decode check
import { newFile, clone } from '../src/core/document.mjs';
import { diff } from '../src/core/patch.mjs';

const { WebSocketServer } = createRequire(new URL('../cloud/server.mjs', import.meta.url))('ws');
const cleanups = new WeakMap();
const cleanup = (t, fn) => cleanups.get(t).push(fn);
async function localhost(t) {
  try { await freePort(); return true; }
  catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES') { t.skip('This sandbox disallows localhost listeners'); return false; } throw e; }
}
const key = 'local-test-key-'.repeat(4);
// Layers built from patches can list their keys in another order; compare content, not key order.
const canon = v => JSON.stringify(v, (k, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x).replace(/127\.0\.0\.1:\d+\/file-assets/g, '127.0.0.1:PORT/file-assets'); // each laptop serves assets from its own port
const pause = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeout = 3000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await pause(25); }
  assert.fail('Sync did not settle before the deadline');
}
async function directory(t) {
  const dir = await fs.mkdtemp(path.resolve('.cloud-test-'));
  cleanups.set(t, []);
  t.after(async () => { try { for (const stop of cleanups.get(t).reverse()) await stop(); } finally { await fs.rm(dir, { recursive: true, force: true }); } }); return dir;
}
async function freePort() {
  const server = net.createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port; await new Promise(r => server.close(r)); return port;
}
async function sheet(t, dir, server, identity, teamKey = key) {
  await fs.mkdir(path.join(dir, '.sheet'), { recursive: true });
  await fs.writeFile(path.join(dir, '.sheet/cloud.json'), JSON.stringify({ server, teamKey, name: identity, deviceId: `d_${identity}`, site: identity, color: '#F24822' }), { mode: 0o600 });
  const child = fork(new URL('./fixtures/sync-sheet.mjs', import.meta.url), [], { env: { ...process.env, TEST_PORT: String(await freePort()), TEST_DATA: dir }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = ''; child.stderr.on('data', c => { stderr += c; });
  const ready = await Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw Error(stderr); })]);
  const origin = ready[0].origin;
  cleanup(t, async () => { if (child.exitCode === null) { child.send('stop'); await once(child, 'exit'); } });
  const bootstrap = () => fetch(`${origin}/api/bootstrap`).then(r => r.json());
  const token = (await bootstrap()).token;
  const api = async (route, body) => {
    const r = await fetch(`${origin}${route}`, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const data = await r.json(); if (!r.ok) throw Error(data.error); return data;
  };
  return { origin, bootstrap, api, ui: (op, args) => api('/api/ui', { op, args }), team: () => api('/api/team'), file: async id => { const b = await bootstrap(); if (!b.files.some(f => f.id === id)) return null; return (await api('/api/ui', { op: 'open_file', args: { fileId: id } })).snapshot.file; } };
}
async function peer(port, identity) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/sync`, { headers: { Authorization: `Bearer ${key}` } });
  const messages = []; socket.on('message', bytes => messages.push(JSON.parse(bytes)));
  await once(socket, 'open');
  socket.send(JSON.stringify({ t: 'hello', deviceId: identity, site: identity, name: identity, color: '#F24822', app: 'test' }));
  await until(() => messages.find(m => m.t === 'welcome'));
  return { socket, messages, send: m => socket.send(JSON.stringify(m)) };
}

test('cloud validates access and messages, orders and deduplicates patches, catches up, and persists', async t => {
  if (!await localhost(t)) return;
  const dir = await directory(t);
  await assert.rejects(startCloud({ key: 'short', dataDir: dir }), /32/);
  let cloud = await startCloud({ port: 0, dataDir: dir, key, logger: () => {} }); cleanup(t, () => cloud.stop());
  const base = `http://127.0.0.1:${cloud.port}`;
  assert.deepEqual(await fetch(`${base}/health`).then(r => r.json()), { ok: true, files: 0, online: 0 });
  const asset = `/assets/file/${'a'.repeat(24)}.png`;
  assert.equal((await fetch(base + asset)).status, 401);
  assert.equal((await fetch(base + '/assets/file/bad.png', { method: 'PUT' })).status, 404);
  const wrong = new WebSocket(`ws://127.0.0.1:${cloud.port}/sync`, { headers: { Authorization: 'Bearer incorrect' } });
  assert.match((await once(wrong, 'error'))[0].message, /401/);
  const a = await peer(cloud.port, 'a'), b = await peer(cloud.port, 'b');
  cleanup(t, () => { a.socket.terminate(); b.socket.terminate(); });
  const file = newFile('Cloud protocol'); a.send({ t: 'create', file });
  await until(() => b.messages.some(m => m.t === 'file'));
  const next = clone(file); next.name = 'Changed'; const patch = diff(file, next);
  a.send({ t: 'patch', fileId: file.id, clientSeq: 1, patch });
  await until(() => a.messages.some(m => m.t === 'ack'));
  a.send({ t: 'patch', fileId: file.id, clientSeq: 1, patch });
  await until(() => a.messages.filter(m => m.t === 'ack').length === 2);
  assert.equal(b.messages.filter(m => m.t === 'patch').length, 1);
  a.send({ t: 'create', file: { ...file, name: 'Do not replace' } });
  await until(() => a.messages.some(m => m.t === 'file' && m.file.name === 'Changed'));
  b.messages.length = 0; b.send({ t: 'subscribe', files: [{ id: file.id, seq: 0 }] });
  await until(() => b.messages.some(m => m.t === 'patch' && m.seq === 1));
  const invalid = await peer(cloud.port, 'invalid'); invalid.send({ t: 'patch', fileId: '../escape', clientSeq: 2, patch: {} });
  assert.equal((await once(invalid.socket, 'close'))[0], 1008);
  assert.equal((await fetch(`${base}/health`)).status, 200);
  await cloud.stop(); cloud = await startCloud({ port: 0, dataDir: dir, key, logger: () => {} });
  const c = await peer(cloud.port, 'c'); cleanup(t, () => c.socket.terminate());
  assert.equal(c.messages.find(m => m.t === 'welcome').files[0].seq, 1);
  c.send({ t: 'subscribe', files: [] });
  await until(() => c.messages.some(m => m.t === 'file' && m.file.name === 'Changed'));
});

test('two local servers sync edits, concurrent children, offline outbox, assets, presence and trash', async t => {
  if (!await localhost(t)) return;
  const dir = await directory(t), cloudDir = path.join(dir, 'cloud'), port = await freePort();
  let cloud = await startCloud({ port, dataDir: cloudDir, key, logger: () => {} }); cleanup(t, () => cloud.stop());
  const base = `http://127.0.0.1:${port}`;
  const a = await sheet(t, path.join(dir, 'a'), base, 'aaa');
  const b = await sheet(t, path.join(dir, 'b'), base, 'bbb');
  await until(async () => (await a.team()).status === 'online' && (await b.team()).status === 'online');
  const id = (await a.ui('create_file', { name: 'Team integration' })).result.id;
  await until(async () => (await b.bootstrap()).files.some(f => f.id === id));
  const board = (await a.ui('create_artboard', { fileId: id, name: 'Board', styles: { width: '300px', height: '200px' } })).result;
  const boardId = board.id || board.nodeId;
  await a.ui('write_html', { fileId: id, targetNodeId: boardId, mode: 'insert-children', html: '<div style="display:flex"><div style="width:10px;height:10px"></div><div style="width:10px;height:10px"></div></div>' });
  const getFrame = f => f?.pages[0].children[0]?.children[0];
  await until(async () => getFrame(await b.file(id))?.children.length === 2);
  let frame = getFrame(await a.file(id));
  const [left, right] = frame.children.map(n => n.id);
  await Promise.all([
    a.ui('update_styles', { fileId: id, updates: [{ nodeIds: [left], styles: { background: '#FF0000' } }] }),
    b.ui('update_styles', { fileId: id, updates: [{ nodeIds: [right], styles: { background: '#0000FF' } }] }),
  ]);
  await until(async () => { const af = getFrame(await a.file(id)), bf = getFrame(await b.file(id)); return canon(af) === canon(bf) && af.children[0].styles.backgroundColor === '#FF0000' && af.children[1].styles.backgroundColor === '#0000FF'; });
  await Promise.all([
    a.ui('write_html', { fileId: id, targetNodeId: frame.id, mode: 'insert-children', html: '<div style="width:11px;height:11px"></div>' }),
    b.ui('write_html', { fileId: id, targetNodeId: frame.id, mode: 'insert-children', html: '<div style="width:12px;height:12px"></div>' }),
  ]);
  await until(async () => { const af = getFrame(await a.file(id)), bf = getFrame(await b.file(id)); return af.children.length === 4 && canon(af) === canon(bf); });
  assert.equal(new Set(getFrame(await a.file(id)).children.map(n => n.id)).size, 4);
  await until(async () => !(await a.team()).pending && !(await b.team()).pending);
  await cloud.stop();
  await until(async () => (await b.team()).status === 'offline');
  await b.ui('rename_nodes', { fileId: id, updates: [{ nodeId: right, name: 'Offline edit' }] });
  await until(async () => (await b.team()).pending > 0);
  // Pending includes entries whose asynchronous append is still in progress.
  // Observe the saved edit before reconnecting, rather than an opened empty file.
  await until(async () => {
    try { return /Offline edit/.test(await fs.readFile(path.join(dir, 'b/.sheet/outbox', `${id}.jsonl`), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
  });
  cloud = await startCloud({ port, dataDir: cloudDir, key, logger: () => {} });
  await until(async () => getFrame(await a.file(id))?.children.find(n => n.id === right)?.name === 'Offline edit', 6000);
  await until(async () => !(await b.team()).pending);
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/l8AAAAASUVORK5CYII=';
  await a.ui('write_html', { fileId: id, targetNodeId: frame.id, mode: 'insert-children', html: `<img src="data:image/png;base64,${data}" style="width:1px;height:1px">` });
  const image = await until(async () => JSON.stringify(await b.file(id)).match(/http:\/\/127\.0\.0\.1:\d+\/file-assets\/[^"\\)]+\.png/)?.[0]);
  assert.ok(image.startsWith(b.origin));
  const asset = await fetch(image); assert.equal(asset.status, 200);
  assert.deepEqual(Buffer.from(await asset.arrayBuffer()), Buffer.from(data, 'base64'));
  assert.ok((await fs.readdir(path.join(dir, 'b/Assets', id))).length);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
    await page.goto(`${b.origin}/?file=${id}`);
    await page.waitForFunction(async id => { const { store } = await import('/app/store.mjs'); return store.file?.id === id && store.connected && store.team.status === 'online'; }, id);
    const scope = await page.evaluate(async () => {
      const { store } = await import('/app/store.mjs');
      const { view, setZoom } = await import('/app/canvas.mjs');
      setZoom(1); Object.assign(view(), { x: 40, y: 50 }); setZoom(1);
      return { fileId: store.file.id, pageId: store.file.activePageId };
    });
    await a.api('/api/presence', { ...scope, x: 100, y: 80 });
    await page.waitForSelector('.peer-cursor');
    assert.equal(await page.locator('.peer-cursor .cursor-name').textContent(), 'aaa');
    await page.waitForFunction(async () => {
      const v = (await import('/app/canvas.mjs')).view();
      const canvas = document.querySelector('#canvas').getBoundingClientRect();
      const cursor = document.querySelector('.peer-cursor').getBoundingClientRect();
      return Math.abs(cursor.x - canvas.x - v.x - 100 * v.zoom) <= 2 && Math.abs(cursor.y - canvas.y - v.y - 80 * v.zoom) <= 2;
    });
    await a.api('/api/presence', { ...scope, x: null, y: null });
    await page.waitForSelector('.peer-cursor', { state: 'detached' });
    assert.deepEqual(await page.evaluate(async url => { const image = new Image(); image.src = url; await image.decode(); return [image.naturalWidth, image.naturalHeight]; }, image), [1, 1]);
  } finally { await browser.close(); }
  const controller = new AbortController();
  const stream = await fetch(`${b.origin}/api/events`, { signal: controller.signal });
  const reader = stream.body.getReader();
  const presence = (async () => { let text = ''; while (true) { const { value, done } = await reader.read(); if (done) return null; text += new TextDecoder().decode(value); let boundary; while ((boundary = text.indexOf('\n\n')) >= 0) { const event = text.slice(0, boundary); text = text.slice(boundary + 2); if (event.startsWith('event: presence\n')) return JSON.parse(event.slice(event.indexOf('data: ') + 6)); } } })();
  await a.api('/api/presence', { fileId: id, pageId: (await a.file(id)).pages[0].id, x: 15, y: 25 });
  const p = await Promise.race([presence, pause(3000).then(() => { throw Error('No presence event'); })]);
  assert.equal(p.deviceId, 'd_aaa'); assert.equal(p.x, 15); controller.abort();
  await until(async () => !(await a.team()).pending && !(await b.team()).pending);
  const ids = (await a.bootstrap()).files.map(f => f.id).sort();
  await cloud.stop();
  await until(async () => (await a.team()).status === 'offline' && (await b.team()).status === 'offline');
  await fs.rm(cloudDir, { recursive: true, force: true });
  cloud = await startCloud({ port, dataDir: cloudDir, key, logger: () => {} });
  await until(async () => (await a.team()).status === 'online' && (await b.team()).status === 'online' && !(await a.team()).pending && !(await b.team()).pending, 10000);
  assert.deepEqual((await a.bootstrap()).files.map(f => f.id).sort(), ids);
  assert.deepEqual((await b.bootstrap()).files.map(f => f.id).sort(), ids);
  for (const identity of ['a', 'b']) {
    const trash = await fs.readdir(path.join(dir, identity, '.sheet/trash')).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
    assert.equal(trash.some(name => ids.some(id => name.includes(id))), false);
  }
  await until(async () => canon(getFrame(await a.file(id))) === canon(getFrame(await b.file(id))));
  assert.equal((await fetch(`${base}/health`).then(r => r.json())).files, ids.length);
  const assetPath = new URL(image).pathname.replace('/file-assets/', '/assets/');
  const restoredAsset = await fetch(base + assetPath, { headers: { Authorization: `Bearer ${key}` } });
  assert.equal(restoredAsset.status, 200);
  assert.deepEqual(Buffer.from(await restoredAsset.arrayBuffer()), Buffer.from(data, 'base64'));
  await a.ui('delete_file', { fileId: id });
  await until(async () => !(await b.bootstrap()).files.some(f => f.id === id));
  assert.ok((await fs.readdir(path.join(dir, 'b/.sheet/trash'))).some(name => name.includes(id)));
  const wrong = await sheet(t, path.join(dir, 'wrong'), base, 'wrong', 'wrong-key-'.repeat(4));
  await until(async () => (await wrong.team()).error?.includes('Incorrect team key'));
  assert.equal((await wrong.bootstrap()).files.length, 1);
  const isolated = (await wrong.ui('create_file', { name: 'Wrong key stays local' })).result.id;
  await pause(100); assert.equal((await a.bootstrap()).files.some(f => f.id === isolated), false);
  const team = await a.team(); assert.equal('teamKey' in team.config, false);
  assert.equal((await a.api('/api/team/leave', {})).status, 'off');
  assert.ok((await a.bootstrap()).files.length > 0);
});


test('large generated files negotiate compression on both ends and round-trip on first download', async t => {
  if (!await localhost(t)) return;
  const dir = await directory(t), serverSockets = [];
  const emit = WebSocketServer.prototype.emit;
  t.mock.method(WebSocketServer.prototype, 'emit', function (name, ...args) {
    if (name === 'connection') serverSockets.push(args[0]);
    return emit.call(this, name, ...args);
  });
  const cloud = await startCloud({ port: 0, dataDir: dir, key, logger: () => {} }); cleanup(t, () => cloud.stop());
  const a = await peer(cloud.port, 'large_sender'); cleanup(t, () => a.socket.terminate());
  const file = newFile('Generated compression fixture');
  const text = 'Repeated design text with styles and spacing. '.repeat(Math.ceil(8 * 1024 * 1024 / 45));
  file.pages[0].children = [{ id: 'text', type: 'text', name: 'Generated text', text, styles: { fontSize: '16px', color: '#123456' } }];
  assert.ok(Buffer.byteLength(JSON.stringify(file)) >= 8 * 1024 * 1024);
  a.send({ t: 'create', file });
  await until(() => a.messages.some(m => m.t === 'file'), 15000);
  const b = await peer(cloud.port, 'large_receiver'); cleanup(t, () => b.socket.terminate());
  for (const socket of [a.socket, b.socket, ...serverSockets]) assert.match(socket.extensions, /permessage-deflate/);
  const before = b.socket._socket.bytesRead;
  let header;
  b.socket._socket.once('data', bytes => { header = bytes[0]; });
  b.send({ t: 'subscribe', files: [] });
  await until(() => b.messages.some(m => m.t === 'file'), 15000);
  assert.deepEqual(b.messages.find(m => m.t === 'file').file, file);
  assert.deepEqual(a.messages.find(m => m.t === 'file').file, file);
  assert.equal(header & 0x40, 0x40); // RSV1 marks a compressed message.
  assert.ok(b.socket._socket.bytesRead - before < Buffer.byteLength(JSON.stringify(file)) / 20);
});

test('cloud refuses an invalid patch without closing the connection and keeps accepting edits', async t => {
  if (!await localhost(t)) return;
  const dir = await directory(t);
  const cloud = await startCloud({ port: 0, dataDir: dir, key, logger: () => {} }); cleanup(t, () => cloud.stop());
  const a = await peer(cloud.port, 'a'); cleanup(t, () => a.socket.terminate());
  const file = newFile('Refusal'); a.send({ t: 'create', file });
  await until(() => a.messages.find(m => m.t === 'file'));
  a.send({ t: 'patch', fileId: file.id, clientSeq: 1, patch: { pages: { remove: [file.pages[0].id] } } });
  const refusal = await until(() => a.messages.find(m => m.t === 'reject'));
  assert.equal(refusal.clientSeq, 1); assert.match(refusal.reason, /invalidate/);
  a.send({ t: 'patch', fileId: file.id, clientSeq: 2, patch: { file: { name: 'Still syncing' } } });
  const ack = await until(() => a.messages.find(m => m.t === 'ack'));
  assert.deepEqual([ack.clientSeq, ack.seq], [2, 1]);
  assert.equal(a.socket.readyState, 1);
  a.send({ t: 'subscribe', files: [{ id: file.id, seq: 1, full: true }] });
  await until(() => a.messages.some(m => m.t === 'file' && m.seq === 1 && m.file.name === 'Still syncing'));
});

test('cloud drops idle saved files from memory, skips loading up-to-date files, and reloads them correctly', async t => {
  if (!await localhost(t)) return;
  const dir = await directory(t);
  const cloud = await startCloud({ port: 0, dataDir: dir, key, logger: () => {}, idleMs: 50 }); cleanup(t, () => cloud.stop());
  const a = await peer(cloud.port, 'a'); cleanup(t, () => a.socket.terminate());
  const file = newFile('Idle'); a.send({ t: 'create', file });
  await until(() => a.messages.find(m => m.t === 'file'));
  a.send({ t: 'patch', fileId: file.id, clientSeq: 1, patch: { file: { name: 'Edited once' } } });
  await until(() => a.messages.find(m => m.t === 'ack'));
  const reads = t.mock.method(fs, 'readFile');
  const fileReads = () => reads.mock.calls.filter(c => String(c.arguments[0]).endsWith(`${file.id}.json`)).length;
  await pause(2300); // the snapshot timer saves the edit, then the idle file leaves memory
  a.messages.length = 0;
  a.send({ t: 'subscribe', files: [{ id: file.id, seq: 1 }] });
  a.send({ t: 'patch', fileId: file.id, clientSeq: 1, patch: { file: { name: 'Edited once' } } });
  await until(() => a.messages.find(m => m.t === 'ack'));
  assert.equal(a.messages.filter(m => m.t === 'file' || m.t === 'patch').length, 0, 'an up-to-date device gets nothing');
  assert.equal(fileReads(), 1, 'only the repeated edit reads the file back from disk');
  assert.equal(a.messages.find(m => m.t === 'ack').seq, 1, 'a repeated edit is still recognized after reloading');
  a.send({ t: 'patch', fileId: file.id, clientSeq: 2, patch: { file: { name: 'Edited twice' } } });
  await until(() => a.messages.find(m => m.t === 'ack' && m.clientSeq === 2 && m.seq === 2));
  a.send({ t: 'subscribe', files: [{ id: file.id, seq: 0, full: true }] });
  await until(() => a.messages.find(m => m.t === 'file' && m.seq === 2 && m.file.name === 'Edited twice'));
});
