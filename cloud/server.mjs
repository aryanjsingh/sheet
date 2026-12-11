// Sheet Cloud orders document patches; local servers remain the editors' source of truth.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { timingSafeEqual, randomBytes, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { walk } from '../src/core/document.mjs';
import { applyPatch, diff } from '../src/core/patch.mjs';
import { validId, validAsset, validMessage, validFile } from './protocol.mjs';
import { createPresentationRoutes } from './presentations.mjs';

const compress = promisify(gzip);
const acceptsGzip = header => {
  const encodings = new Map(String(header || '').split(',').map(part => {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    const q = params.find(p => p.trim().startsWith('q='));
    return [name, q ? Number(q.trim().slice(2)) : 1];
  }));
  return (encodings.get('gzip') ?? encodings.get('*') ?? 0) > 0;
};

export async function startCloud({ port = Number(process.env.SHEET_CLOUD_PORT || 7101), host = process.env.SHEET_CLOUD_HOST || '127.0.0.1', dataDir = process.env.SHEET_CLOUD_DATA || './data', key = process.env.SHEET_TEAM_KEY, logger = console.log, idleMs = 10 * 60000 } = {}) {
  if (typeof key !== 'string' || key.length < 32) throw Error('SHEET_TEAM_KEY must contain at least 32 characters');
  const log = message => logger(String(message).replace(/[\r\n]/g, ' ').slice(0, 500));
  const dirs = Object.fromEntries(['files', 'log', 'trash', 'assets'].map(n => [n, path.resolve(dataDir, n)]));
  for (const d of Object.values(dirs)) await fs.mkdir(d, { recursive: true });
  const catalog = new Map(), loaded = new Map(), sockets = new Set();
  let queue = Promise.resolve(), stopping = false;
  const serial = fn => { const result = queue.then(fn); queue = result.catch(e => log(`error ${e.message}`)); return result; };
  const atomic = async (target, bytes) => {
    const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    try { await fs.writeFile(tmp, bytes); await fs.rename(tmp, target); }
    finally { await fs.rm(tmp, { force: true }); }
  };
  const tombstonePath = path.resolve(dataDir, 'tombstones.json');
  const tombstones = await fs.readFile(tombstonePath, 'utf8').catch(e => { if (e.code === 'ENOENT') return null; throw e; });
  const deleted = new Set(tombstones === null ? [] : JSON.parse(tombstones));
  const saveDeleted = () => atomic(tombstonePath, JSON.stringify([...deleted]));
  if (tombstones === null) for (const name of await fs.readdir(dirs.trash)) {
    const match = /^(.*)-(\d+)\.json$/.exec(name);
    if (!match || !validId(match[1])) continue;
    deleted.add(match[1]);
  }
  // Keep deletion history even after the recoverable trash expires.
  await saveDeleted();
  for (const name of await fs.readdir(dirs.trash)) {
    const timestamp = /-(\d+)\.json$/.exec(name)?.[1];
    if (timestamp && Date.now() - Number(timestamp) > 30 * 86400000) await fs.rm(path.join(dirs.trash, name));
  }
  for (const name of await fs.readdir(dirs.files)) {
    if (!name.endsWith('.json') || !validId(name.slice(0, -5))) continue;
    const s = JSON.parse(await fs.readFile(path.join(dirs.files, name), 'utf8'));
    const meta = { id: s.file.id, name: s.file.name, seq: s.seq, updatedAt: s.file.updatedAt };
    const log = await fs.readFile(path.join(dirs.log, `${s.file.id}.jsonl`), 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
    for (const line of log.split('\n').filter(Boolean)) { try { const entry = JSON.parse(line); meta.seq = Math.max(meta.seq, entry.seq); } catch {} }
    catalog.set(s.file.id, meta);
  }
  async function load(id) {
    if (!catalog.has(id)) return null;
    if (loaded.has(id)) { const s = loaded.get(id); s.used = Date.now(); return s; }
    const s = JSON.parse(await fs.readFile(path.join(dirs.files, `${id}.json`), 'utf8'));
    s.log = []; s.receipts ||= {}; s.dirty = false; s.timer = null; s.used = Date.now();
    const lines = (await fs.readFile(path.join(dirs.log, `${id}.jsonl`), 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; })).split('\n').filter(Boolean);
    let broken = false;
    for (const line of lines) {
      let entry;
      try { entry = JSON.parse(line); } catch { broken = true; continue; } // an interrupted final append can be incomplete
      s.log.push(entry);
      if (entry.seq > s.seq) { applyPatch(s.file, entry.patch); s.seq = entry.seq; s.receipts[entry.deviceId] = { clientSeq: entry.clientSeq, seq: entry.seq }; s.dirty = true; }
    }
    if (broken) await atomic(path.join(dirs.log, `${id}.jsonl`), s.log.map(e => JSON.stringify(e) + '\n').join(''));
    s.log = s.log.slice(-2000);
    loaded.set(id, s); describe(s);
    return s;
  }
  function describe(s) { catalog.set(s.file.id, { id: s.file.id, name: s.file.name, seq: s.seq, updatedAt: s.file.updatedAt }); }
  async function snapshot(s) {
    clearTimeout(s.timer); s.timer = null;
    if (!s.dirty) return;
    await atomic(path.join(dirs.files, `${s.file.id}.json`), JSON.stringify({ file: s.file, seq: s.seq, receipts: s.receipts }));
    s.log = s.log.slice(-2000);
    await atomic(path.join(dirs.log, `${s.file.id}.jsonl`), s.log.map(e => JSON.stringify(e) + '\n').join(''));
    s.dirty = false;
  }
  function schedule(s) {
    s.dirty = true;
    if (!s.timer) s.timer = setTimeout(() => serial(() => loaded.get(s.file.id) === s ? snapshot(s) : undefined), 2000);
  }
  const authorized = req => {
    const supplied = Buffer.from(req.headers.authorization || ''), expected = Buffer.from(`Bearer ${key}`);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  };
  const send = (socket, m) => { if (socket.readyState === 1) socket.send(JSON.stringify(m)); };
  const sendFile = (socket, s) => {
    const receipt = socket.peer && s.receipts?.[socket.peer.deviceId];
    send(socket, receipt ? { t: 'file', file: s.file, seq: s.seq, ackedClientSeq: receipt.clientSeq } : { t: 'file', file: s.file, seq: s.seq });
  };
  const MAX_LOG_REPLAY = 64;
  const broadcast = (m, except) => { for (const socket of sockets) if (socket !== except && socket.peer) send(socket, m); };
  const identity = socket => ({ deviceId: socket.peer.deviceId, name: socket.peer.name, color: socket.peer.color });
  const peers = () => [...sockets].filter(s => s.peer).map(identity);
  const mime = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf' };
  const presentations = await createPresentationRoutes({ dataDir, authorized, logger: log });
  const server = http.createServer(async (req, res) => {
    try {
      if (await presentations(req, res)) return;
      const url = new URL(req.url, 'http://cloud');
      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, files: catalog.size, online: peers().length })); return;
      }
      const a = /^\/assets\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (!a || !['GET', 'PUT'].includes(req.method) || !validId(a[1]) || !validAsset(a[2])) { res.writeHead(404); res.end(); return; }
      if (!authorized(req)) { res.writeHead(401); res.end(); return; }
      const target = path.join(dirs.assets, a[1], a[2]);
      if (req.method === 'GET') {
        const bytes = await fs.readFile(target);
        const type = mime[path.extname(a[2]).slice(1)], compressible = type === 'image/svg+xml' || type === 'application/json';
        const zipped = compressible && acceptsGzip(req.headers['accept-encoding']);
        const body = zipped ? await compress(bytes, { level: 6 }) : bytes;
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff',
          ...(compressible ? { Vary: 'Accept-Encoding' } : {}), ...(zipped ? { 'Content-Encoding': 'gzip' } : {}), 'Content-Length': body.length }); res.end(body);
      } else {
        let size = 0; const chunks = [];
        for await (const chunk of req) { size += chunk.length; if (size > 25 * 1024 * 1024) throw Object.assign(Error('Asset too large'), { status: 413 }); chunks.push(chunk); }
        const bytes = Buffer.concat(chunks);
        if (createHash('sha256').update(bytes).digest('hex').slice(0, 24) !== a[2].split('.')[0]) throw Error('Asset name does not match its content');
        await fs.mkdir(path.dirname(target), { recursive: true }); await atomic(target, bytes);
        res.writeHead(204); res.end();
      }
    } catch (e) { log(`error ${e.message}`); if (!res.headersSent) res.writeHead(e.status || (e.code === 'ENOENT' ? 404 : 400)); res.end(); }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 96 * 1024 * 1024, perMessageDeflate: {
    threshold: 4096, serverNoContextTakeover: true, clientNoContextTakeover: true, zlibDeflateOptions: { level: 6 }, concurrencyLimit: 2,
  } });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/sync' || !authorized(req)) { log('error rejected upgrade'); socket.end(`HTTP/1.1 ${req.url === '/sync' ? '401 Unauthorized' : '404 Not Found'}\r\nConnection: close\r\n\r\n`); return; }
    wss.handleUpgrade(req, socket, head, client => wss.emit('connection', client));
  });
  wss.on('connection', socket => {
    log('connection opened'); sockets.add(socket); socket.alive = true;
    socket.on('pong', () => { socket.alive = true; socket.missed = 0; });
    socket.on('error', e => log(`error ${e.message}`));
    socket.on('close', (code, reason) => { sockets.delete(socket); if (socket.peer) broadcast({ t: 'peer', ...identity(socket), online: false }); log(`connection closed code=${code} reason=${String(reason).slice(0, 200)}`); });
    socket.on('message', bytes => {
      let m;
      try { m = JSON.parse(bytes.toString()); } catch { socket.close(1008, 'Invalid sync message'); return; }
      // Cursors skip the patch queue so they stay live while a big file is being saved.
      if (m?.t === 'presence' && socket.peer) {
        if (validMessage(m)) broadcast({ t: 'presence', ...identity(socket), fileId: m.fileId, pageId: m.pageId ?? null, x: m.x ?? null, y: m.y ?? null }, socket);
        else socket.close(1008, 'Invalid sync message');
        return;
      }
      handle(m);
    });
    const handle = m => serial(async () => {
      if (stopping) return;
      if (!validMessage(m) || (!socket.peer && m.t !== 'hello') || (socket.peer && m.t === 'hello')) throw Error('Invalid sync message');
      if (m.t === 'hello') {
        socket.peer = m;
        send(socket, { t: 'welcome', files: [...catalog.values()], deleted: [...deleted], peers: peers().filter(p => p.deviceId !== m.deviceId) });
        broadcast({ t: 'peer', ...identity(socket), online: true }, socket);
      } else if (m.t === 'subscribe') {
        const listed = new Set(m.files.map(f => f.id));
        for (const { id, seq, full } of m.files) {
          // An up-to-date device needs nothing, so don't read the file into memory.
          if (!full && catalog.get(id)?.seq === seq) continue;
          const s = await load(id); if (!s) continue;
          if (full) { sendFile(socket, s); continue; }
          if (s.seq === seq) continue;
          // Replay small gaps incrementally; larger gaps (or a client ahead of a restored
          // server) get a single snapshot instead of flooding hundreds of per-patch writes.
          if (seq < s.seq && s.seq - seq <= MAX_LOG_REPLAY && s.log.length && seq >= s.log[0].seq - 1) {
            for (const entry of s.log) { if (entry.seq > seq) send(socket, { t: 'patch', fileId: id, ...entry }); }
          } else sendFile(socket, s);
        }
        for (const id of catalog.keys()) if (!listed.has(id)) { const s = await load(id); sendFile(socket, s); }
      } else if (m.t === 'create') {
        let s = await load(m.file.id);
        if (!s) {
          s = { file: m.file, seq: 0, receipts: {}, log: [], dirty: true, timer: null, used: Date.now() };
          loaded.set(m.file.id, s); describe(s); await snapshot(s);
          deleted.delete(m.file.id); await saveDeleted();
          broadcast({ t: 'file', file: s.file, seq: 0 }, socket);
        }
        sendFile(socket, s);
      } else if (m.t === 'patch') {
        const s = await load(m.fileId);
        if (!s) { send(socket, { t: 'deleted', fileId: m.fileId }); return; }
        const previous = s.receipts[socket.peer.deviceId];
        if (previous && m.clientSeq <= previous.clientSeq) { send(socket, { t: 'ack', fileId: m.fileId, clientSeq: m.clientSeq, seq: previous.seq }); return; }
        // Refuse only this edit: closing the socket would make the sender resend it forever and stall its later edits.
        let draft;
        try {
          draft = applyPatch(structuredClone(s.file), m.patch);
          if (!validFile(draft)) throw Error('Patch would invalidate file');
        } catch (e) {
          log(`rejected patch ${m.fileId} clientSeq ${m.clientSeq}: ${e.message}`);
          send(socket, { t: 'reject', fileId: m.fileId, clientSeq: m.clientSeq, seq: s.seq, reason: e.message });
          return;
        }
        // Publish the order the cloud resolved, including concurrent children it retained.
        const canonical = structuredClone(m.patch), resolved = diff(s.file, draft);
        canonical.children = { ...canonical.children, ...resolved?.children };
        const parents = new Map([...draft.pages.map(p => [p.id, p]), ...[...walk(draft)].map(({ node }) => [node.id, node])]);
        for (const id of Object.keys(canonical.children)) if (parents.has(id)) canonical.children[id] = (parents.get(id).children || []).map(n => n.id);
        if (canonical.pages?.order) canonical.pages.order = draft.pages.map(p => p.id);
        const entry = { seq: s.seq + 1, patch: canonical, deviceId: socket.peer.deviceId, clientSeq: m.clientSeq };
        await fs.appendFile(path.join(dirs.log, `${m.fileId}.jsonl`), JSON.stringify(entry) + '\n');
        s.file = draft; s.seq = entry.seq; s.file.updatedAt = new Date().toISOString(); s.log.push(entry);
        s.receipts[entry.deviceId] = { clientSeq: m.clientSeq, seq: entry.seq }; describe(s); schedule(s);
        send(socket, { t: 'ack', fileId: m.fileId, clientSeq: m.clientSeq, seq: s.seq });
        broadcast({ t: 'patch', fileId: m.fileId, seq: s.seq, patch: canonical, deviceId: entry.deviceId }, socket);
      } else if (m.t === 'delete') {
        const s = await load(m.fileId);
        deleted.add(m.fileId); await saveDeleted();
        if (s) {
          clearTimeout(s.timer);
          await atomic(path.join(dirs.trash, `${m.fileId}-${Date.now()}.json`), JSON.stringify(s.file));
          await fs.rm(path.join(dirs.files, `${m.fileId}.json`), { force: true }); await fs.rm(path.join(dirs.log, `${m.fileId}.jsonl`), { force: true });
          catalog.delete(m.fileId); loaded.delete(m.fileId);
        }
        broadcast({ t: 'deleted', fileId: m.fileId });
      }
    }).catch(error => { log(`error handler failed: ${error?.message}`); socket.close(1008, 'Invalid sync message'); });
  });
  // Files that are saved and unused go back to disk; load() reads the snapshot and log again.
  const evict = setInterval(() => serial(async () => {
    for (const [id, s] of loaded) if (!s.dirty && !s.timer && Date.now() - s.used >= idleMs) loaded.delete(id);
  }), Math.max(50, Math.min(60000, idleMs)));
  evict.unref?.();
  // A client busy applying a snapshot or replaying a backlog may not answer a single
  // ping within 20 s, so drop a socket only after three missed pongs (~80 s).
  const heartbeat = setInterval(() => {
    for (const s of sockets) {
      if (!s.peer) { s.terminate(); continue; }
      if (s.alive) { s.alive = false; s.missed = 0; s.ping(); continue; }
      s.missed = (s.missed || 0) + 1;
      if (s.missed >= 3) { log(`heartbeat terminating: no pong for ${s.missed} intervals`); s.terminate(); }
      else s.ping();
    }
  }, 20000);
  try { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); }); }
  catch (e) { clearInterval(heartbeat); clearInterval(evict); await new Promise(r => wss.close(r)); throw e; }
  let stopped;
  const stop = () => stopped ||= (async () => {
    stopping = true; clearInterval(heartbeat); clearInterval(evict);
    for (const s of sockets) s.terminate();
    await serial(async () => { for (const s of loaded.values()) await snapshot(s); });
    await new Promise(r => wss.close(r));
    await new Promise(r => { server.close(r); server.closeAllConnections(); });
  })();
  return { port: server.address().port, stop };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cloud = await startCloud().catch(e => { console.error(e.message); process.exit(1); });
  console.log(`Sheet Cloud listening on ${cloud.port}`);
  const quit = () => cloud.stop().then(() => process.exit(0));
  process.on('SIGTERM', quit); process.on('SIGINT', quit);
}
