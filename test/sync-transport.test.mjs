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
import { newFile, setSite } from '../src/core/document.mjs';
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
async function laptop(t, prepare = async () => {}, options = {}) {
  const dir = await fs.mkdtemp(path.resolve('.sync-transport-test-'));
  const paths = sheetPaths(dir), ws = await createWorkspace(paths);
  await prepare(ws, paths);
  let socket;
  class WebSocket extends EventEmitter {
    constructor(url, options) { super(); this.options = options; socket = this; this.readyState = 1; this.messages = []; queueMicrotask(() => this.emit('open')); }
    send(bytes) { this.messages.push(JSON.parse(bytes)); }
    ping() { this.pings = (this.pings || 0) + 1; if (this.answer) queueMicrotask(() => this.emit('pong')); }
    terminate() { this.readyState = 3; this.emit('close'); }
    receive(m) { this.emit('message', Buffer.from(JSON.stringify(m))); }
  }
  const context = vm.createContext({ fs, path, randomBytes, EventEmitter, setSite, validId, validAsset, validPresence, FakeSocket: WebSocket,
    URL, setTimeout, clearTimeout, structuredClone, fetch: (...args) => fetch(...args), AbortSignal });
  vm.runInContext(source, context);
  const sync = await context.createSync({ ws, paths, origin: 'http://127.0.0.1:4317', config: {
    server: 'http://127.0.0.1:7101', teamKey: 'k'.repeat(48), deviceId: 'd_a', site: 'a', name: 'A', color: '#F24822',
  }, ...options });
  t.after(async () => { await sync.stop(); await fs.rm(dir, { recursive: true, force: true }); });
  const welcome = async (files = ws.list().map(f => ({ ...f, seq: 0 })), deleted = [], peers = []) => {
    socket.receive({ t: 'welcome', files, deleted, peers });
    await until(() => sync.team().status === 'online' && socket.messages.some(m => m.t === 'subscribe'));
  };
  return { ws, paths, sync, socket, welcome, current: () => socket };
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


test('joining replaces a pristine starter with team files without uploading it', async t => {
  const { ws, paths, sync, socket, welcome } = await laptop(t);
  const starter = ws.list()[0].id, first = newFile('Team first'), second = newFile('Team second');
  await welcome([first, second].map(f => ({ id: f.id, seq: 0 })));
  assert.equal(socket.options.perMessageDeflate, true);
  assert.equal(socket.messages.some(m => m.t === 'create' || m.t === 'patch'), false);
  assert.equal(JSON.stringify(sync.team().downloading), JSON.stringify({ done: 0, total: 2 }));
  assert.equal(ws.list().length, 1); assert.ok(ws.openTabs.length);
  socket.receive({ t: 'file', file: first, seq: 0 });
  await until(() => sync.team().downloading?.done === 1);
  assert.equal(ws.list().some(f => f.id === starter), false);
  assert.equal(ws.activeFileId, first.id); assert.deepEqual(ws.openTabs, [first.id]);
  assert.ok((await fs.readdir(path.join(paths.system, 'trash'))).some(n => n.includes(starter)));
  await ws.apply(first.id, 'rename_file', { name: 'Edit while downloading' });
  await until(() => socket.messages.some(m => m.t === 'patch'));
  const patch = socket.messages.find(m => m.t === 'patch');
  socket.receive({ t: 'ack', fileId: first.id, clientSeq: patch.clientSeq, seq: 1 });
  socket.receive({ t: 'file', file: second, seq: 0 });
  await until(() => sync.team().downloading === null && sync.team().pending === 0);
  assert.equal(ws.getFile(first.id).name, 'Edit while downloading');
  assert.equal(socket.messages.some(m => m.t === 'create'), false);
});

test('an empty cloud keeps a pristine starter local until its first edit creates the full file', async t => {
  const { ws, sync, socket, welcome } = await laptop(t);
  const id = ws.list()[0].id;
  await welcome([]);
  assert.equal(sync.team().pending, 0); assert.equal(sync.team().downloading, null);
  assert.equal(socket.messages.some(m => m.t === 'create'), false);
  assert.equal(ws.activeFileId, id);
  // Repeated welcomes must not promote an untouched file.
  await welcome([]);
  await ws.apply(id, 'rename_file', { name: 'First real edit' });
  await until(() => socket.messages.some(m => m.t === 'create'));
  const created = socket.messages.find(m => m.t === 'create').file;
  assert.equal(created.name, 'First real edit'); assert.equal(created.revision, 1);
  assert.equal(socket.messages.some(m => m.t === 'patch'), false);
  await ws.apply(id, 'rename_file', { name: 'Second edit' });
  await until(() => socket.messages.some(m => m.t === 'patch'));
  socket.receive({ t: 'file', file: created, seq: 0 });
  await until(() => ws.getFile(id).name === 'Second edit');
  const patch = socket.messages.find(m => m.t === 'patch');
  socket.receive({ t: 'ack', fileId: id, clientSeq: patch.clientSeq, seq: 1 });
  await until(() => sync.team().pending === 0);
  assert.equal(socket.messages.filter(m => m.t === 'create').length, 1);
  assert.equal(ws.getFile(id).name, 'Second edit');
});

test('editing the starter while team files download protects it from trash', async t => {
  const { ws, sync, socket, welcome } = await laptop(t);
  const id = ws.list()[0].id, remote = newFile('Remote');
  await welcome([{ id: remote.id, seq: 0 }]);
  await ws.apply(id, 'rename_file', { name: 'Keep my work' });
  await until(() => socket.messages.some(m => m.t === 'create'));
  socket.receive({ t: 'file', file: remote, seq: 0 });
  await until(() => sync.team().downloading === null);
  assert.equal(ws.getFile(id).name, 'Keep my work'); assert.equal(ws.activeFileId, id);
});

test('revision, layers on any page, comments and tokens each protect unsynced files', async t => {
  let ids;
  const { ws, socket, welcome } = await laptop(t, async ws => {
    const files = [structuredClone(ws.getFile(ws.list()[0].id))];
    for (let i = 0; i < 3; i++) files.push(structuredClone(await ws.createFile(`Local ${i}`)));
    files[0].revision = 1;
    files[1].pages.push({ id: 'extra', name: 'Other page', children: [{ id: 'layer', type: 'rectangle', styles: {} }] });
    files[2].comments = [{ id: 'comment', text: 'Keep' }];
    files[3].tokens = [{ name: 'color', value: '#fff' }];
    for (const file of files) await ws.putFile(file);
    ids = files.map(f => f.id);
  });
  await welcome([]);
  await until(() => socket.messages.filter(m => m.t === 'create').length === 4);
  assert.deepEqual(ws.list().map(f => f.id).sort(), ids.sort());
});


test('a starter edit queued at trash time survives and sends create', async t => {
  const { ws, sync, socket, welcome } = await laptop(t);
  const id = ws.list()[0].id, remote = newFile('Replacement');
  await welcome([{ id: remote.id, seq: 0 }]);
  const remove = ws.removeFile;
  t.mock.method(ws, 'removeFile', async (fileId, options) => {
    const edit = ws.apply(fileId, 'rename_file', { name: 'Queued edit survives' });
    const removed = remove(fileId, options);
    await edit; return removed;
  });
  socket.receive({ t: 'file', file: remote, seq: 0 });
  await until(() => sync.team().downloading === null && socket.messages.some(m => m.t === 'create'));
  assert.equal(ws.getFile(id).name, 'Queued edit survives');
  assert.equal(socket.messages.find(m => m.t === 'create').file.name, 'Queued edit survives');
  assert.equal(ws.activeFileId, id);
});

test('acknowledging a large leftover outbox reapplies once per burst, not once per remaining edit', async t => {
  const count = 60;
  let id;
  const { ws, sync, socket, welcome } = await laptop(t, async (ws, paths) => {
    id = ws.list()[0].id;
    const entries = Array.from({ length: count }, (_, i) => ({ t: 'patch', fileId: id, clientSeq: i + 1, patch: { file: { name: `Edit ${i + 1}` } } }));
    await fs.mkdir(path.join(paths.system, 'outbox'), { recursive: true });
    await fs.writeFile(path.join(paths.system, 'outbox', `${id}.jsonl`), entries.map(e => JSON.stringify(e) + '\n').join(''));
    await fs.writeFile(path.join(paths.system, 'sync.json'), JSON.stringify({ known: [id], seq: { [id]: 5 }, clientSeq: count }));
  });
  await welcome([{ id, seq: 5 }]);
  await until(() => socket.messages.filter(m => m.t === 'patch').length === count);
  const apply = t.mock.method(ws, 'applyRemote');
  socket.messages.length = 0;
  for (let i = 1; i <= count; i++) socket.receive({ t: 'ack', fileId: id, clientSeq: i, seq: 5 + i });
  await until(() => sync.team().pending === 0 && socket.messages.some(m => m.t === 'subscribe'));
  await new Promise(r => setTimeout(r, 100));
  assert.ok(apply.mock.callCount() <= 2, `applied ${apply.mock.callCount()} times`);
  assert.ok(socket.messages.filter(m => m.t === 'subscribe').length <= 2, 'catch-up is requested once per burst');
  assert.equal(ws.getFile(id).name, `Edit ${count}`);
  const subscribe = socket.messages.find(m => m.t === 'subscribe');
  assert.equal(subscribe.files.find(f => f.id === id).seq, 5, 'catch-up starts before the first out-of-order acknowledgment');
});

test('a refused edit is set aside, later edits keep flowing, and the cloud copy is requested', async t => {
  const { ws, paths, sync, socket, welcome } = await laptop(t);
  const id = ws.list()[0].id;
  await welcome(); socket.messages.length = 0;
  await ws.apply(id, 'rename_file', { name: 'Refused' });
  await ws.apply(id, 'rename_file', { name: 'Accepted' });
  await until(() => socket.messages.filter(m => m.t === 'patch').length === 2);
  const [first, second] = socket.messages.filter(m => m.t === 'patch');
  socket.receive({ t: 'reject', fileId: id, clientSeq: first.clientSeq, seq: 0, reason: 'Patch would invalidate file' });
  socket.receive({ t: 'ack', fileId: id, clientSeq: second.clientSeq, seq: 1 });
  await until(() => sync.team().pending === 0 && socket.messages.some(m => m.t === 'subscribe'));
  assert.equal(sync.team().rejected, 1);
  assert.match(sync.team().error, /refused/);
  const kept = (await fs.readFile(path.join(paths.system, 'rejected', `${id}.jsonl`), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(kept[0].patch.file.name, 'Refused');
  assert.ok(socket.messages.find(m => m.t === 'subscribe').files.some(f => f.id === id && f.full));
});

test('a silent connection is replaced, while one that answers pings stays open', async t => {
  const { current, welcome } = await laptop(t, undefined, { heartbeatMs: 20 });
  await welcome();
  const silent = current();
  await until(() => current() !== silent);
  assert.ok(silent.pings >= 1);
  const answering = current();
  answering.answer = true;
  await new Promise(r => setTimeout(r, 150));
  assert.equal(current(), answering);
  assert.ok(answering.pings >= 2);
});
