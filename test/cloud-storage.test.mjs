import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { startCloud } from '../cloud/server.mjs';
// The cloud has its own ws install; patch that copy, not the app's.
const { WebSocketServer } = createRequire(new URL('../cloud/server.mjs', import.meta.url))('ws');
import { applyPatch } from '../src/core/patch.mjs';
import { newFile } from '../src/core/document.mjs';

// Exercise the real cloud ordering and disk writes without an OS listening socket.
test('cloud log recovery, compaction, catch-up, duplicate acknowledgments and trash', async t => {
  const dir = await fs.mkdtemp(path.resolve('.cloud-storage-test-'));
  const createServer = http.createServer, on = WebSocketServer.prototype.on;
  let transport, handler;
  t.mock.method(http, 'createServer', (...args) => {
    handler = args[0];
    const server = createServer(...args);
    server.listen = (_port, _host, callback) => { callback(); return server; };
    server.address = () => ({ port: 7101 });
    return server;
  });
  t.mock.method(WebSocketServer.prototype, 'on', function (name, ...args) { if (name === 'connection') transport = this; return on.call(this, name, ...args); });
  let cloud;
  const sockets = [];
  t.after(async () => { for (const socket of sockets) socket.terminate(); await cloud?.stop(); await fs.rm(dir, { recursive: true, force: true }); });
  const options = { dataDir: path.join(dir, 'live'), key: 'k'.repeat(48), logger: () => {} };
  await fs.mkdir(path.join(options.dataDir, 'trash'), { recursive: true });
  await fs.writeFile(path.join(options.dataDir, 'trash', `old-${Date.now() - 31 * 86400000}.json`), '{}');
  cloud = await startCloud(options);
  assert.deepEqual(await fs.readdir(path.join(options.dataDir, 'trash')), []);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(options.dataDir, 'tombstones.json'), 'utf8')), ['old']);
  async function request(method, url, chunks = [], authorized = true, acceptEncoding = '') {
    const req = Readable.from(chunks); req.method = method; req.url = url;
    req.headers = { ...(authorized ? { authorization: `Bearer ${options.key}` } : {}), 'accept-encoding': acceptEncoding };
    return new Promise((resolve, reject) => {
      const res = { headersSent: false, writeHead(status, headers = {}) { this.headersSent = true; this.status = status; this.headers = headers; }, end(bytes) { resolve({ status: this.status, headers: this.headers, bytes }); } };
      handler(req, res).catch(reject);
    });
  }
  const bytes = Buffer.from('immutable image fixture');
  const name = `${createHash('sha256').update(bytes).digest('hex').slice(0, 24)}.png`;
  assert.equal((await request('PUT', `/assets/file/${name}`, [bytes], false)).status, 401);
  assert.equal((await request('PUT', '/assets/file/bad.png', [bytes])).status, 404);
  assert.equal((await request('PUT', `/assets/file/${name}`, [Buffer.from('wrong hash')])).status, 400);
  assert.equal((await request('PUT', `/assets/file/${name}`, [Buffer.alloc(25 * 1024 * 1024 + 1)])).status, 413);
  assert.equal((await request('PUT', `/assets/file/${name}`, [bytes])).status, 204);
  const asset = await request('GET', `/assets/file/${name}`);
  assert.equal(asset.status, 200); assert.deepEqual(asset.bytes, bytes);
  assert.match(asset.headers['Cache-Control'], /immutable/);
  assert.equal((await request('POST', '/health')).status, 404);
  assert.equal(JSON.parse((await request('GET', '/health')).bytes).ok, true);
  function connect(deviceId) {
    const socket = new EventEmitter(); socket.readyState = 1; socket.messages = [];
    socket.send = bytes => socket.messages.push(JSON.parse(bytes));
    socket.terminate = () => { if (socket.readyState === 1) { socket.readyState = 3; socket.emit('close'); } };
    socket.close = socket.terminate; socket.ping = () => socket.emit('pong');
    transport.emit('connection', socket); sockets.push(socket);
    socket.write = m => socket.emit('message', Buffer.from(JSON.stringify(m)));
    socket.write({ t: 'hello', deviceId, site: deviceId, name: deviceId, color: '#F24822', app: 'test' });
    return socket;
  }
  async function waitFor(fn) {
    const end = Date.now() + 5000;
    while (Date.now() < end) { if (fn()) return; await new Promise(r => setTimeout(r, 5)); }
    assert.fail('Cloud transport did not settle');
  }
  assert.equal(transport.options.perMessageDeflate.threshold, 4096);
  assert.equal(transport.options.perMessageDeflate.serverNoContextTakeover, true);
  assert.equal(transport.options.perMessageDeflate.clientNoContextTakeover, true);
  assert.equal(transport.options.perMessageDeflate.zlibDeflateOptions.level, 6);
  assert.equal(transport.options.perMessageDeflate.concurrencyLimit, 2);
  for (const ext of ['svg', 'png']) {
    const bytes = Buffer.from(ext === 'svg' ? `<svg>${'<path d="M0 0L1 1"/>'.repeat(1000)}</svg>` : JSON.stringify({ rows: Array(1000).fill('repeated asset content') }));
    const name = `${createHash('sha256').update(bytes).digest('hex').slice(0, 24)}.${ext}`, url = `/assets/file/${name}`;
    const put = await request('PUT', url, [bytes], true, 'gzip');
    assert.equal(put.status, 204); assert.equal(put.bytes, undefined);
    const zipped = await request('GET', url, [], true, 'br, gzip;q=0.8');
    assert.equal(zipped.status, 200);
    if (ext === 'png') { assert.equal(zipped.headers['Content-Encoding'], undefined); assert.deepEqual(zipped.bytes, bytes); }
    else {
      assert.equal(zipped.headers['Content-Encoding'], 'gzip'); assert.equal(zipped.headers.Vary, 'Accept-Encoding');
      assert.deepEqual(gunzipSync(zipped.bytes), bytes); assert.ok(zipped.bytes.length < bytes.length / 10);
    }
    for (const accept of ['', 'gzip;q=0, *;q=1', 'identity']) {
      const plain = await request('GET', url, [], true, accept);
      assert.equal(plain.headers['Content-Encoding'], undefined); assert.deepEqual(plain.bytes, bytes);
    }
  }
  const a = connect('a'), b = connect('b');
  await waitFor(() => b.messages.some(m => m.t === 'welcome'));
  const file = newFile('Stored'); a.write({ t: 'create', file });
  await waitFor(() => b.messages.some(m => m.t === 'file'));
  a.write({ t: 'patch', fileId: file.id, clientSeq: 1, patch: { file: { name: 'Recovered from log' } } });
  await waitFor(() => a.messages.some(m => m.t === 'ack'));
  // Copy an old snapshot with its newer append log, as after an interrupted process.
  await fs.cp(options.dataDir, path.join(dir, 'recovered'), { recursive: true });
  await cloud.stop(); cloud = await startCloud({ ...options, dataDir: path.join(dir, 'recovered') });
  const c = connect('c'); await waitFor(() => c.messages.some(m => m.t === 'welcome'));
  assert.equal(c.messages.find(m => m.t === 'welcome').files[0].seq, 1);
  c.write({ t: 'subscribe', files: [] });
  await waitFor(() => c.messages.some(m => m.t === 'file'));
  assert.equal(c.messages.find(m => m.t === 'file').file.name, 'Recovered from log');
  const retry = connect('a'); await waitFor(() => retry.messages.some(m => m.t === 'welcome'));
  retry.write({ t: 'patch', fileId: file.id, clientSeq: 1, patch: { file: { name: 'Must not apply twice' } } });
  await waitFor(() => retry.messages.some(m => m.t === 'ack'));
  assert.equal(retry.messages.find(m => m.t === 'ack').seq, 1);
  for (let n = 2; n <= 2002; n++) retry.write({ t: 'patch', fileId: file.id, clientSeq: n, patch: { file: { name: `Name ${n}` } } });
  await waitFor(() => retry.messages.some(m => m.t === 'ack' && m.seq === 2002));
  await cloud.stop();
  const log = (await fs.readFile(path.join(dir, 'recovered/log', `${file.id}.jsonl`), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(log.length, 2000); assert.equal(log[0].seq, 3); assert.equal(log.at(-1).seq, 2002);
  cloud = await startCloud({ ...options, dataDir: path.join(dir, 'recovered') });
  const d = connect('d'); await waitFor(() => d.messages.some(m => m.t === 'welcome'));
  d.write({ t: 'subscribe', files: [{ id: file.id, seq: 0 }] });
  await waitFor(() => d.messages.some(m => m.t === 'file'));
  assert.equal(d.messages.find(m => m.t === 'file').seq, 2002);
  d.messages.length = 0; d.write({ t: 'subscribe', files: [{ id: file.id, seq: 1900 }] });
  await waitFor(() => d.messages.some(m => m.t === 'file'));
  assert.equal(d.messages.find(m => m.t === 'file').seq, 2002);
  assert.equal(d.messages.filter(m => m.t === 'patch').length, 0);
  d.messages.length = 0; d.write({ t: 'subscribe', files: [{ id: file.id, seq: 2000 }] });
  await waitFor(() => d.messages.filter(m => m.t === 'patch').length === 2);
  assert.deepEqual(d.messages.filter(m => m.t === 'patch').map(m => m.seq), [2001, 2002]);
  d.write({ t: 'delete', fileId: file.id }); await waitFor(() => d.messages.some(m => m.t === 'deleted'));
  assert.equal((await fs.readdir(path.join(dir, 'recovered/files'))).length, 0);
  const trash = await fs.readdir(path.join(dir, 'recovered/trash'));
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'recovered/trash', trash[0]), 'utf8')).name, 'Name 2002');
  assert.ok(JSON.parse(await fs.readFile(path.join(dir, 'recovered/tombstones.json'), 'utf8')).includes(file.id));
  await cloud.stop(); cloud = await startCloud({ ...options, dataDir: path.join(dir, 'recovered') });
  const restored = connect('restored'); await waitFor(() => restored.messages.some(m => m.t === 'welcome'));
  assert.ok(restored.messages.find(m => m.t === 'welcome').deleted.includes(file.id));
  restored.write({ t: 'create', file }); await waitFor(() => restored.messages.some(m => m.t === 'file'));
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'recovered/tombstones.json'), 'utf8')).includes(file.id), false);
  await cloud.stop(); cloud = await startCloud({ ...options, dataDir: path.join(dir, 'recovered') });
  const fresh = connect('fresh'); await waitFor(() => fresh.messages.some(m => m.t === 'welcome'));
  assert.equal(fresh.messages.find(m => m.t === 'welcome').deleted.includes(file.id), false);
  const concurrent = newFile('Concurrent order');
  concurrent.pages[0].children = [{ id: 'frame', type: 'frame', name: 'Frame', styles: {}, children: [] }];
  fresh.write({ t: 'create', file: concurrent });
  const e = connect('e'); await waitFor(() => e.messages.some(m => m.t === 'welcome'));
  const insert = id => ({ nodes: { upsert: { [id]: { id, parent: 'frame', type: 'rectangle', name: id, styles: {} } } }, children: { frame: [id] } });
  fresh.write({ t: 'patch', fileId: concurrent.id, clientSeq: 1, patch: insert('left') });
  e.write({ t: 'patch', fileId: concurrent.id, clientSeq: 1, patch: insert('right') });
  await waitFor(() => fresh.messages.some(m => m.t === 'patch' && m.fileId === concurrent.id && m.seq === 2));
  const resolved = fresh.messages.find(m => m.t === 'patch' && m.fileId === concurrent.id && m.seq === 2).patch;
  assert.deepEqual(resolved.children.frame, ['left', 'right']);
  e.messages.length = 0; e.write({ t: 'subscribe', files: [{ id: concurrent.id, seq: 1 }] });
  await waitFor(() => e.messages.some(m => m.t === 'patch' && m.seq === 2));
  const local = applyPatch(structuredClone(concurrent), insert('right'));
  applyPatch(local, insert('left'));
  applyPatch(local, e.messages.find(m => m.t === 'patch').patch);
  assert.deepEqual(local.pages[0].children[0].children.map(n => n.id), ['left', 'right']);
});
