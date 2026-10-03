import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createWorkspace } from '../src/server/workspace.mjs';
import { sheetPaths } from '../src/server/paths.mjs';
import { applyPatch } from '../src/core/patch.mjs';
import { setSite } from '../src/core/document.mjs';
import { validId, validAsset, validPresence } from '../cloud/protocol.mjs';

// Replace only the transport; exercise the real sync queue, workspace and durable outbox.
const source = (await fs.readFile(new URL('../src/server/sync.mjs', import.meta.url), 'utf8'))
  .replace(/^import .*;\n/gm, '').replace(/export /g, '')
  .replace("await import('ws')", '({ default: FakeSocket })');
const pause = () => new Promise(r => setTimeout(r, 5));
async function until(fn) {
  for (let n = 0; n < 1000; n++) { if (await fn()) return; await pause(); }
  assert.fail('Sync transport did not settle');
}
async function laptop(t, prepare = async () => {}) {
  const dir = await fs.mkdtemp(path.resolve('.sync-transport-test-'));
  const paths = sheetPaths(dir), ws = await createWorkspace(paths);
  await prepare(ws, paths);
  let socket;
  class WebSocket extends EventEmitter {
    constructor() { super(); socket = this; this.readyState = 1; this.messages = []; queueMicrotask(() => this.emit('open')); }
    send(bytes) { this.messages.push(JSON.parse(bytes)); }
    terminate() { this.readyState = 3; this.emit('close'); }
    receive(m) { this.emit('message', Buffer.from(JSON.stringify(m))); }
  }
  const context = vm.createContext({ fs, path, randomBytes, EventEmitter, setSite, validId, validAsset, validPresence, FakeSocket: WebSocket,
    URL, setTimeout, clearTimeout, structuredClone, fetch: (...args) => fetch(...args), AbortSignal });
  vm.runInContext(source, context);
  const sync = await context.createSync({ ws, paths, origin: 'http://127.0.0.1:4317', config: {
    server: 'http://127.0.0.1:7101', teamKey: 'k'.repeat(48), deviceId: 'd_a', site: 'a', name: 'A', color: '#F24822',
  } });
  t.after(async () => { await sync.stop(); await fs.rm(dir, { recursive: true, force: true }); });
  const welcome = async (files = ws.list().map(f => ({ ...f, seq: 0 })), deleted = [], peers = []) => {
    socket.receive({ t: 'welcome', files, deleted, peers });
    await until(() => sync.team().status === 'online' && socket.messages.some(m => m.t === 'subscribe'));
  };
  return { ws, paths, sync, socket, welcome };
}

test('peer scope publishes once per place and presence can introduce a missing peer', async t => {
  const { sync, socket, welcome } = await laptop(t);
  const peer = { deviceId: 'd_b', name: 'B', color: '#0D99FF' };
  await welcome(undefined, [], [peer]);
  assert.equal(sync.team().peers[0].online, true);
  let publications = 0, positions = 0;
  sync.events.on('team', () => publications++); sync.events.on('presence', () => positions++);
  const presence = { t: 'presence', ...peer, fileId: 'file', pageId: 'page', x: 100, y: 80 };
  socket.receive(presence);
  await until(() => positions === 1);
  assert.equal(publications, 1);
  assert.equal(sync.team().peers[0].fileId, 'file'); assert.equal(sync.team().peers[0].pageId, 'page');
  for (let x = 0; x < 30; x++) socket.receive({ ...presence, x });
  await until(() => positions === 31); assert.equal(publications, 1);
  socket.receive({ ...presence, pageId: 'other', x: null, y: null });
  await until(() => positions === 32); assert.equal(publications, 2);
  socket.receive({ t: 'peer', ...peer, online: false });
  await until(() => !sync.team().peers.length);
  socket.receive(presence); await until(() => sync.team().peers.length === 1);
  assert.equal(sync.team().peers[0].online, true);
  socket.receive({ t: 'peer', deviceId: 'd_c', name: 'C', color: '#FFC700', online: true });
  await until(() => sync.team().peers.length === 2);
  assert.equal(sync.team().peers[1].online, true);
});

test('20 sequential local acknowledgments skip re-applies and subscriptions; a gap still catches up', async t => {
  const { ws, paths, sync, socket, welcome } = await laptop(t);
  const id = ws.list()[0].id;
  await welcome();
  const apply = t.mock.method(ws, 'applyRemote');
  socket.messages.length = 0;
  for (let seq = 1; seq <= 20; seq++) {
    await ws.apply(id, 'rename_file', { name: `Edit ${seq}` });
    await until(() => socket.messages.some(m => m.t === 'patch' && m.clientSeq === seq));
    socket.receive({ t: 'ack', fileId: id, clientSeq: seq, seq });
    await until(() => sync.team().pending === 0);
  }
  assert.equal(apply.mock.callCount(), 0);
  assert.equal(socket.messages.filter(m => m.t === 'subscribe').length, 0);
  const state = JSON.parse(await fs.readFile(path.join(paths.system, 'sync.json'), 'utf8'));
  assert.equal(state.seq[id], 20); assert.deepEqual(state.orderCatchup, {});
  await ws.apply(id, 'rename_file', { name: 'Interleaved' });
  await until(() => socket.messages.some(m => m.t === 'patch' && m.clientSeq === 21));
  socket.receive({ t: 'ack', fileId: id, clientSeq: 21, seq: 22 });
  await until(() => socket.messages.some(m => m.t === 'subscribe'));
  assert.equal(apply.mock.callCount(), 1);
  assert.equal(ws.getFile(id).name, 'Interleaved');
});

test('welcome restores missing known files before pending patches and trashes only tombstoned files', async t => {
  let keep, remove;
  const { ws, paths, socket, welcome, sync } = await laptop(t, async (ws, paths) => {
    keep = ws.list()[0].id; remove = (await ws.createFile('Deleted elsewhere')).id;
    await fs.writeFile(path.join(paths.system, 'sync.json'), JSON.stringify({ known: [keep, remove], seq: { [keep]: 40 }, uploaded: { [keep]: ['old'] } }));
  });
  await ws.apply(keep, 'rename_file', { name: 'Pending edit' });
  await until(() => sync.team().pending === 1);
  await welcome([], [remove]);
  await until(() => socket.messages.some(m => m.t === 'patch'));
  assert.ok(ws.list().some(f => f.id === keep)); assert.equal(ws.list().some(f => f.id === remove), false);
  assert.ok(socket.messages.findIndex(m => m.t === 'create') < socket.messages.findIndex(m => m.t === 'patch'));
  assert.equal(socket.messages.find(m => m.t === 'create').file.name, 'Pending edit');
  const state = JSON.parse(await fs.readFile(path.join(paths.system, 'sync.json'), 'utf8'));
  assert.equal(state.seq[keep], undefined); assert.deepEqual(state.uploaded, {});
  assert.equal((await fs.readdir(path.join(paths.system, 'trash'))).length, 1);
});

test('a remote insert before a consecutive ack still catches up the cloud child order', async t => {
  const { ws, socket, sync, welcome } = await laptop(t);
  const id = ws.list()[0].id, file = ws.getFile(id), pageId = file.pages[0].id;
  await welcome(); socket.messages.length = 0;
  const insert = nodeId => ({ nodes: { upsert: { [nodeId]: { parent: pageId, type: 'rectangle', name: nodeId, styles: {} } } }, children: { [pageId]: [nodeId] } });
  const ours = insert('right'), theirs = insert('left');
  await ws.putFile(applyPatch(structuredClone(file), ours));
  ws.events.emit('change', { fileId: id, source: 'ui', patch: ours });
  await until(() => socket.messages.some(m => m.t === 'patch'));
  const own = socket.messages.find(m => m.t === 'patch');
  socket.receive({ t: 'patch', fileId: id, seq: 1, deviceId: 'd_b', patch: theirs });
  socket.receive({ t: 'ack', fileId: id, clientSeq: own.clientSeq, seq: 2 });
  await until(() => socket.messages.some(m => m.t === 'subscribe'));
  assert.equal(sync.team().pending, 0);
  const canonical = { ...ours, children: { [pageId]: ['left', 'right'] } };
  socket.receive({ t: 'patch', fileId: id, seq: 2, deviceId: 'd_a', patch: canonical });
  await until(() => ws.getFile(id).pages[0].children.map(n => n.id).join(',') === 'left,right');
});
