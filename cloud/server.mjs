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
import { createSupabase, validUuid } from './supabase.mjs';

const compress = promisify(gzip);
const assetsDir = fileURLToPath(new URL('./public/', import.meta.url));
const MAX_LOG_REPLAY = 64;

const acceptsGzip = header => {
  const encodings = new Map(String(header || '').split(',').map(part => {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    const q = params.find(p => p.trim().startsWith('q='));
    return [name, q ? Number(q.trim().slice(2)) : 1];
  }));
  return (encodings.get('gzip') ?? encodings.get('*') ?? 0) > 0;
};

const authPageHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  'X-Frame-Options': 'DENY',
};

const apiHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

const sendJson = (res, status, body) => {
  const bytes = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { ...apiHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': bytes.length });
  res.end(bytes);
};

async function readJsonBody(req, limit = 128 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(Error('Request too large'), { status: 413 });
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw Object.assign(Error('Invalid JSON'), { status: 400 }); }
}

const atomic = async (target, bytes) => {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  try { await fs.writeFile(tmp, bytes); await fs.rename(tmp, target); }
  finally { await fs.rm(tmp, { force: true }); }
};

async function openWorkspace({ rootDir, storage = null, storagePrefix = '', log, idleMs }) {
  const dirs = Object.fromEntries(['files', 'log', 'trash', 'assets'].map(n => [n, path.resolve(rootDir, n)]));
  for (const d of Object.values(dirs)) await fs.mkdir(d, { recursive: true });
  const catalog = new Map(), loaded = new Map(), sockets = new Set();
  let queue = Promise.resolve(), stopping = false;
  const serial = fn => { const result = queue.then(fn); queue = result.catch(e => log(`error ${e.message}`)); return result; };

  const storageKey = rel => `${storagePrefix}${rel}`;

  // Hydrate local cache from Supabase Storage when starting on a fresh/empty disk.
  const localFiles = (await fs.readdir(dirs.files)).filter(n => n.endsWith('.json') && validId(n.slice(0, -5)));
  if (storage && localFiles.length === 0) {
    try {
      const tombBytes = await storage.getObject(storageKey('tombstones.json'));
      if (tombBytes) await atomic(path.resolve(rootDir, 'tombstones.json'), tombBytes);
      const remoteFiles = await storage.listObjects(storageKey('files'));
      for (const name of remoteFiles) {
        if (!name.endsWith('.json') || !validId(name.slice(0, -5))) continue;
        const bytes = await storage.getObject(storageKey(`files/${name}`));
        if (bytes) await atomic(path.join(dirs.files, name), bytes);
      }
    } catch (e) {
      log(`storage hydrate warning: ${e.message}`);
    }
  }

  const tombstonePath = path.resolve(rootDir, 'tombstones.json');
  const tombstones = await fs.readFile(tombstonePath, 'utf8').catch(e => { if (e.code === 'ENOENT') return null; throw e; });
  const deleted = new Set(tombstones === null ? [] : JSON.parse(tombstones));
  const saveDeleted = async () => {
    const payload = JSON.stringify([...deleted]);
    await atomic(tombstonePath, payload);
    if (storage) storage.putObject(storageKey('tombstones.json'), Buffer.from(payload), 'application/json').catch(e => log(`storage tombstones warning: ${e.message}`));
  };
  if (tombstones === null) for (const name of await fs.readdir(dirs.trash)) {
    const match = /^(.*)-(\d+)\.json$/.exec(name);
    if (!match || !validId(match[1])) continue;
    deleted.add(match[1]);
  }
  await saveDeleted();
  for (const name of await fs.readdir(dirs.trash)) {
    const timestamp = /-(\d+)\.json$/.exec(name)?.[1];
    if (timestamp && Date.now() - Number(timestamp) > 30 * 86400000) await fs.rm(path.join(dirs.trash, name));
  }
  for (const name of await fs.readdir(dirs.files)) {
    if (!name.endsWith('.json') || !validId(name.slice(0, -5))) continue;
    const s = JSON.parse(await fs.readFile(path.join(dirs.files, name), 'utf8'));
    const meta = { id: s.file.id, name: s.file.name, seq: s.seq, updatedAt: s.file.updatedAt };
    const logText = await fs.readFile(path.join(dirs.log, `${s.file.id}.jsonl`), 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
    for (const line of logText.split('\n').filter(Boolean)) { try { const entry = JSON.parse(line); meta.seq = Math.max(meta.seq, entry.seq); } catch {} }
    catalog.set(s.file.id, meta);
  }

  function describe(s) { catalog.set(s.file.id, { id: s.file.id, name: s.file.name, seq: s.seq, updatedAt: s.file.updatedAt }); }

  async function load(id) {
    if (!catalog.has(id)) return null;
    if (loaded.has(id)) { const s = loaded.get(id); s.used = Date.now(); return s; }
    const s = JSON.parse(await fs.readFile(path.join(dirs.files, `${id}.json`), 'utf8'));
    s.log = []; s.receipts ||= {}; s.dirty = false; s.timer = null; s.used = Date.now();
    const lines = (await fs.readFile(path.join(dirs.log, `${id}.jsonl`), 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; })).split('\n').filter(Boolean);
    let broken = false;
    for (const line of lines) {
      let entry;
      try { entry = JSON.parse(line); } catch { broken = true; continue; }
      s.log.push(entry);
      if (entry.seq > s.seq) { applyPatch(s.file, entry.patch); s.seq = entry.seq; s.receipts[entry.deviceId] = { clientSeq: entry.clientSeq, seq: entry.seq }; s.dirty = true; }
    }
    if (broken) await atomic(path.join(dirs.log, `${id}.jsonl`), s.log.map(e => JSON.stringify(e) + '\n').join(''));
    s.log = s.log.slice(-2000);
    loaded.set(id, s); describe(s);
    return s;
  }

  async function snapshot(s) {
    clearTimeout(s.timer); s.timer = null;
    if (!s.dirty) return;
    const body = JSON.stringify({ file: s.file, seq: s.seq, receipts: s.receipts });
    await atomic(path.join(dirs.files, `${s.file.id}.json`), body);
    s.log = s.log.slice(-2000);
    await atomic(path.join(dirs.log, `${s.file.id}.jsonl`), s.log.map(e => JSON.stringify(e) + '\n').join(''));
    s.dirty = false;
    if (storage) {
      storage.putObject(storageKey(`files/${s.file.id}.json`), Buffer.from(body), 'application/json')
        .catch(e => log(`storage snapshot warning (${s.file.id}): ${e.message}`));
    }
  }

  function schedule(s) {
    s.dirty = true;
    if (!s.timer) s.timer = setTimeout(() => serial(() => loaded.get(s.file.id) === s ? snapshot(s) : undefined), 2000);
  }

  const send = (socket, m) => { if (socket.readyState === 1) socket.send(JSON.stringify(m)); };
  const sendFile = (socket, s) => {
    const receipt = socket.peer && s.receipts?.[socket.peer.deviceId];
    send(socket, receipt ? { t: 'file', file: s.file, seq: s.seq, ackedClientSeq: receipt.clientSeq } : { t: 'file', file: s.file, seq: s.seq });
  };
  const broadcast = (m, except) => { for (const socket of sockets) if (socket !== except && socket.peer) send(socket, m); };
  const identity = socket => ({ deviceId: socket.peer.deviceId, name: socket.peer.name, color: socket.peer.color });
  const peers = () => [...sockets].filter(s => s.peer).map(identity);

  async function readAsset(fileId, name) {
    const target = path.join(dirs.assets, fileId, name);
    try { return await fs.readFile(target); }
    catch (e) {
      if (e.code !== 'ENOENT' || !storage) throw e;
      const remote = await storage.getObject(storageKey(`assets/${fileId}/${name}`));
      if (!remote) throw Object.assign(Error('Asset not found'), { code: 'ENOENT' });
      await atomic(target, remote).catch(() => {});
      return remote;
    }
  }

  async function writeAsset(fileId, name, bytes, contentType) {
    const target = path.join(dirs.assets, fileId, name);
    await atomic(target, bytes);
    if (storage) {
      await storage.putObject(storageKey(`assets/${fileId}/${name}`), bytes, contentType);
    }
  }

  function attachSocket(socket, auth) {
    log('connection opened');
    sockets.add(socket);
    socket.alive = true;
    socket.userId = auth?.user?.id || null;
    socket.on('pong', () => { socket.alive = true; socket.missed = 0; });
    socket.on('error', e => log(`error ${e.message}`));
    socket.on('close', (code, reason) => {
      sockets.delete(socket);
      if (socket.peer) broadcast({ t: 'peer', ...identity(socket), online: false });
      log(`connection closed code=${code} reason=${String(reason).slice(0, 200)}`);
    });
    socket.on('message', bytes => {
      let m;
      try { m = JSON.parse(bytes.toString()); } catch { socket.close(1008, 'Invalid sync message'); return; }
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
          if (!full && catalog.get(id)?.seq === seq) continue;
          const s = await load(id); if (!s) continue;
          if (full) { sendFile(socket, s); continue; }
          if (s.seq === seq) continue;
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
        let draft;
        try {
          draft = applyPatch(structuredClone(s.file), m.patch);
          if (!validFile(draft)) throw Error('Patch would invalidate file');
        } catch (e) {
          log(`rejected patch ${m.fileId} clientSeq ${m.clientSeq}: ${e.message}`);
          send(socket, { t: 'reject', fileId: m.fileId, clientSeq: m.clientSeq, seq: s.seq, reason: e.message });
          return;
        }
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
          await fs.rm(path.join(dirs.files, `${m.fileId}.json`), { force: true });
          await fs.rm(path.join(dirs.log, `${m.fileId}.jsonl`), { force: true });
          catalog.delete(m.fileId); loaded.delete(m.fileId);
          if (storage) storage.deleteObject(storageKey(`files/${m.fileId}.json`)).catch(e => log(`storage delete warning: ${e.message}`));
        }
        broadcast({ t: 'deleted', fileId: m.fileId });
      }
    }).catch(error => { log(`error handler failed: ${error?.message}`); socket.close(1008, 'Invalid sync message'); });
  }

  function disconnectUser(userId) {
    for (const s of sockets) {
      if (s.userId && s.userId === userId) s.close(4003, 'Removed from team');
    }
  }

  const evict = setInterval(() => serial(async () => {
    for (const [id, s] of loaded) if (!s.dirty && !s.timer && Date.now() - s.used >= idleMs) loaded.delete(id);
  }), Math.max(50, Math.min(60000, idleMs)));
  evict.unref?.();

  async function stop() {
    stopping = true;
    clearInterval(evict);
    for (const s of sockets) s.terminate();
    await serial(async () => { for (const s of loaded.values()) await snapshot(s); });
  }

  return {
    catalog,
    sockets,
    peers,
    attachSocket,
    disconnectUser,
    readAsset,
    writeAsset,
    stop,
  };
}

export async function startCloud({
  port = Number(process.env.SHEET_CLOUD_PORT || 7101),
  host = process.env.SHEET_CLOUD_HOST || '127.0.0.1',
  dataDir = process.env.SHEET_CLOUD_DATA || './data',
  key = process.env.SHEET_TEAM_KEY,
  supabase = undefined,
  publicUrl = process.env.SHEET_PUBLIC_URL || '',
  logger = console.log,
  idleMs = 10 * 60000,
} = {}) {
  const sb = supabase === undefined ? createSupabase() : supabase;
  const hasLegacyKey = typeof key === 'string' && key.length >= 32;
  if (!hasLegacyKey && !sb) {
    throw Error('SHEET_TEAM_KEY must contain at least 32 characters (or configure SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY)');
  }
  const log = message => logger(String(message).replace(/[\r\n]/g, ' ').slice(0, 500));

  const workspaces = new Map();
  const workspaceOpening = new Map();
  const getWorkspace = async workspaceId => {
    if (workspaces.has(workspaceId)) return workspaces.get(workspaceId);
    if (workspaceOpening.has(workspaceId)) return workspaceOpening.get(workspaceId);
    const p = (async () => {
      const isLegacy = workspaceId === 'legacy';
      const rootDir = isLegacy ? path.resolve(dataDir) : path.resolve(dataDir, 'teams', workspaceId);
      const ws = await openWorkspace({
        rootDir,
        storage: isLegacy ? null : (sb?.storage || null),
        storagePrefix: isLegacy ? '' : `teams/${workspaceId}/`,
        log,
        idleMs,
      });
      workspaces.set(workspaceId, ws);
      return ws;
    })().finally(() => workspaceOpening.delete(workspaceId));
    workspaceOpening.set(workspaceId, p);
    return p;
  };

  // Pre-open legacy workspace if legacy key is configured so startup behavior matches single-team mode.
  if (hasLegacyKey) await getWorkspace('legacy');

  const legacyAuthorized = req => {
    if (!hasLegacyKey) return false;
    const supplied = Buffer.from(req.headers.authorization || ''), expected = Buffer.from(`Bearer ${key}`);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  };

  const bearerToken = req => {
    const h = String(req.headers.authorization || '');
    return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  };

  async function resolveUser(req) {
    if (!sb) return null;
    const token = bearerToken(req);
    if (!token) return null;
    return sb.getUser(token);
  }

  async function resolveWorkspaceAuth(req, urlObj) {
    if (legacyAuthorized(req)) return { mode: 'legacy', workspaceId: 'legacy', user: null };
    if (!sb) return null;
    const user = await resolveUser(req);
    if (!user) return null;
    const teamId = String(req.headers['x-sheet-team'] || urlObj?.searchParams.get('team') || '').trim();
    if (!validUuid(teamId)) return null;
    const membership = await sb.getMembership(teamId, user.id);
    if (!membership) return null;
    return { mode: 'supabase', workspaceId: teamId, user, membership };
  }

  const originFor = req => {
    if (publicUrl) return publicUrl.replace(/\/+$/, '');
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const h = String(req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1').split(',')[0].trim();
    return `${proto}://${h}`;
  };

  // One-time desktop handoff codes (60 s TTL, never placed in URLs as real tokens).
  const authCodes = new Map();
  const pruneCodes = () => {
    const now = Date.now();
    for (const [k, v] of authCodes) if (v.codeExpiresAt <= now) authCodes.delete(k);
  };

  const mime = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf' };
  const presentations = await createPresentationRoutes({
    dataDir,
    authorized: async req => {
      if (legacyAuthorized(req)) return true;
      const auth = await resolveWorkspaceAuth(req, new URL(req.url, 'http://cloud'));
      return Boolean(auth);
    },
    logger: log,
  });

  const serveAuthAsset = async (res, fileName, type) => {
    const bytes = await fs.readFile(path.join(assetsDir, fileName));
    res.writeHead(200, { ...authPageHeaders, 'Content-Type': type, 'Content-Length': bytes.length });
    res.end(bytes);
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (await presentations(req, res)) return;
      const url = new URL(req.url, 'http://cloud');
      if (req.method === 'GET' && url.pathname === '/health') {
        let files = 0, online = 0;
        for (const ws of workspaces.values()) { files += ws.catalog.size; online += ws.peers().length; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, files, online }));
        return;
      }

      // Browser auth & invite web portal
      if (req.method === 'GET' && url.pathname === '/auth/login') {
        if (!sb) { sendJson(res, 503, { error: 'Account sign-in is not configured on this server' }); return; }
        await serveAuthAsset(res, 'auth.html', 'text/html; charset=utf-8');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/auth/auth.css') {
        await serveAuthAsset(res, 'auth.css', 'text/css; charset=utf-8');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/auth/auth.mjs') {
        await serveAuthAsset(res, 'auth.mjs', 'text/javascript; charset=utf-8');
        return;
      }
      const invitePage = /^\/invite\/([A-Za-z0-9_-]{16,128})$/.exec(url.pathname);
      if (req.method === 'GET' && invitePage) {
        res.writeHead(302, { Location: `/auth/login?invite=${encodeURIComponent(invitePage[1])}` });
        res.end();
        return;
      }

      // Auth & Team APIs (Supabase mode)
      if (url.pathname.startsWith('/api/auth/') || url.pathname.startsWith('/api/cloud/')) {
        if (!sb) { sendJson(res, 503, { error: 'Account sign-in is not configured on this server' }); return; }

        if (req.method === 'GET' && url.pathname === '/api/auth/providers') {
          const settings = sb.getAuthSettings ? await sb.getAuthSettings() : { github: false, email: true };
          sendJson(res, 200, settings);
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/auth/oauth/github') {
          if (!sb.oauthUrl) { sendJson(res, 503, { error: 'GitHub sign-in is not available' }); return; }
          const redirect = new URL('/auth/login', originFor(req));
          for (const key of ['callback', 'state', 'invite']) {
            const v = url.searchParams.get(key);
            if (v) redirect.searchParams.set(key, v);
          }
          res.writeHead(302, { Location: sb.oauthUrl('github', redirect.toString()) });
          res.end();
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/auth/signup') {
          const body = await readJsonBody(req);
          const session = await sb.signUp(body.email, body.password, body.name);
          sendJson(res, 200, session);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/auth/login') {
          const body = await readJsonBody(req);
          const session = await sb.signInWithPassword(body.email, body.password);
          sendJson(res, 200, session);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/auth/otp/send') {
          const body = await readJsonBody(req);
          const result = await sb.sendEmailOtp(body.email, body.name);
          sendJson(res, 200, result);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/auth/otp/verify') {
          const body = await readJsonBody(req);
          const session = await sb.verifyEmailOtp(body.email, body.token);
          sendJson(res, 200, session);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/auth/refresh') {
          const body = await readJsonBody(req);
          const session = await sb.refreshSession(body.refreshToken);
          sendJson(res, 200, session);
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/auth/invite-info') {
          const token = url.searchParams.get('token') || '';
          const info = await sb.getInviteInfo(token);
          if (!info) { sendJson(res, 404, { error: 'Invite not found' }); return; }
          sendJson(res, 200, info);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/auth/code') {
          const user = await resolveUser(req);
          if (!user) { sendJson(res, 401, { error: 'Sign in required' }); return; }
          const body = await readJsonBody(req);
          if (!validUuid(body.teamId)) { sendJson(res, 400, { error: 'Select a valid team' }); return; }
          const membership = await sb.getMembership(body.teamId, user.id);
          if (!membership) { sendJson(res, 403, { error: 'Not a member of that team' }); return; }
          pruneCodes();
          if (authCodes.size > 1000) authCodes.clear();
          const code = randomBytes(24).toString('base64url');
          authCodes.set(code, {
            accessToken: String(body.accessToken || bearerToken(req)),
            refreshToken: String(body.refreshToken || ''),
            expiresAt: Number(body.expiresAt || Math.floor(Date.now() / 1000) + 3600),
            user,
            team: { id: membership.teamId, name: membership.teamName, slug: membership.teamSlug, role: membership.role },
            codeExpiresAt: Date.now() + 60_000,
          });
          sendJson(res, 200, { code });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/auth/exchange') {
          const body = await readJsonBody(req);
          const code = typeof body.code === 'string' ? body.code : '';
          pruneCodes();
          const payload = authCodes.get(code);
          if (!payload || payload.codeExpiresAt <= Date.now()) {
            authCodes.delete(code);
            sendJson(res, 401, { error: 'Sign-in code expired. Try again.' });
            return;
          }
          authCodes.delete(code);
          const { codeExpiresAt: _, ...session } = payload;
          sendJson(res, 200, session);
          return;
        }

        // All /api/cloud/* endpoints require a valid Supabase user session.
        const user = await resolveUser(req);
        if (!user) { sendJson(res, 401, { error: 'Sign in required' }); return; }

        if (req.method === 'GET' && url.pathname === '/api/cloud/me') {
          const teams = await sb.listUserTeams(user.id);
          sendJson(res, 200, { user, teams });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/cloud/teams') {
          const body = await readJsonBody(req);
          const team = await sb.createTeam(user, body.name);
          sendJson(res, 201, { team });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/cloud/invites/accept') {
          const body = await readJsonBody(req);
          let token = String(body.token || '').trim();
          const fromUrl = /\/invite\/([A-Za-z0-9_-]{16,128})/.exec(token) || /[?&]invite=([A-Za-z0-9_-]{16,128})/.exec(token);
          if (fromUrl) token = fromUrl[1];
          const team = await sb.acceptInvite(token, user);
          sendJson(res, 200, { team });
          return;
        }

        const membersRoute = /^\/api\/cloud\/teams\/([^/]+)\/members$/.exec(url.pathname);
        if (req.method === 'GET' && membersRoute) {
          const data = await sb.listTeamMembers(membersRoute[1], user.id);
          const base = originFor(req);
          data.invites = data.invites.map(i => ({ ...i, url: `${base}/invite/${i.token}` }));
          sendJson(res, 200, data);
          return;
        }
        const invitesRoute = /^\/api\/cloud\/teams\/([^/]+)\/invites$/.exec(url.pathname);
        if (req.method === 'POST' && invitesRoute) {
          const body = await readJsonBody(req);
          const invite = await sb.createInvite(invitesRoute[1], user.id, { email: body.email, role: body.role });
          const inviteUrl = `${originFor(req)}/invite/${invite.token}`;
          sendJson(res, 201, { invite: { ...invite, url: inviteUrl }, url: inviteUrl });
          return;
        }
        const revokeInviteRoute = /^\/api\/cloud\/teams\/([^/]+)\/invites\/([^/]+)$/.exec(url.pathname);
        if (req.method === 'DELETE' && revokeInviteRoute) {
          await sb.revokeInvite(revokeInviteRoute[1], user.id, revokeInviteRoute[2]);
          sendJson(res, 200, { ok: true });
          return;
        }
        const removeMemberRoute = /^\/api\/cloud\/teams\/([^/]+)\/members\/([^/]+)$/.exec(url.pathname);
        if (req.method === 'DELETE' && removeMemberRoute) {
          const [, teamId, targetUserId] = removeMemberRoute;
          await sb.removeMember(teamId, user.id, targetUserId);
          workspaces.get(teamId)?.disconnectUser(targetUserId);
          sendJson(res, 200, { ok: true });
          return;
        }
        sendJson(res, 404, { error: 'Not found' });
        return;
      }

      // Assets route (tenant-scoped)
      const a = /^\/assets\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (!a || !['GET', 'PUT'].includes(req.method) || !validId(a[1]) || !validAsset(a[2])) { res.writeHead(404); res.end(); return; }
      const auth = await resolveWorkspaceAuth(req, url);
      if (!auth) { res.writeHead(401); res.end(); return; }
      const ws = await getWorkspace(auth.workspaceId);
      if (req.method === 'GET') {
        const bytes = await ws.readAsset(a[1], a[2]);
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
        const type = mime[path.extname(a[2]).slice(1)] || 'application/octet-stream';
        await ws.writeAsset(a[1], a[2], bytes, type);
        res.writeHead(204); res.end();
      }
    } catch (e) {
      log(`error ${e.message}`);
      if (!res.headersSent) {
        const status = e.status || (e.code === 'ENOENT' ? 404 : 400);
        if (String(req.url).startsWith('/api/')) sendJson(res, status, { error: e.message || 'Request failed' });
        else { res.writeHead(status); res.end(); }
      } else {
        res.end();
      }
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 96 * 1024 * 1024, perMessageDeflate: {
    threshold: 4096, serverNoContextTakeover: true, clientNoContextTakeover: true, zlibDeflateOptions: { level: 6 }, concurrencyLimit: 2,
  } });

  wss.on('connection', (client, auth) => {
    const workspaceId = auth?.workspaceId || 'legacy';
    const existing = workspaces.get(workspaceId);
    if (existing) { existing.attachSocket(client, auth); return; }
    getWorkspace(workspaceId)
      .then(ws => ws.attachSocket(client, auth))
      .catch(e => { log(`error workspace open failed: ${e.message}`); client.close(1011, 'Workspace unavailable'); });
  });

  server.on('upgrade', async (req, socket, head) => {
    try {
      const url = new URL(req.url, 'http://cloud');
      if (url.pathname !== '/sync') {
        log('error rejected upgrade');
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        return;
      }
      const auth = await resolveWorkspaceAuth(req, url);
      if (!auth) {
        log('error rejected upgrade');
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      await getWorkspace(auth.workspaceId);
      wss.handleUpgrade(req, socket, head, client => wss.emit('connection', client, auth));
    } catch (e) {
      log(`error upgrade failed: ${e.message}`);
      socket.end('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n');
    }
  });

  // A client busy applying a snapshot or replaying a backlog may not answer a single
  // ping within 20 s, so drop a socket only after three missed pongs (~80 s).
  const heartbeat = setInterval(() => {
    for (const ws of workspaces.values()) {
      for (const s of ws.sockets) {
        if (!s.peer) { s.terminate(); continue; }
        if (s.alive) { s.alive = false; s.missed = 0; s.ping(); continue; }
        s.missed = (s.missed || 0) + 1;
        if (s.missed >= 3) { log(`heartbeat terminating: no pong for ${s.missed} intervals`); s.terminate(); }
        else s.ping();
      }
    }
  }, 20000);

  // Keep the free-tier Supabase Postgres active (pauses only after 7 days of inactivity).
  const keepalive = sb ? setInterval(() => { sb.ping().catch(e => log(`supabase keepalive warning: ${e.message}`)); }, 12 * 3600_000) : null;
  keepalive?.unref?.();

  try { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); }); }
  catch (e) { clearInterval(heartbeat); if (keepalive) clearInterval(keepalive); await new Promise(r => wss.close(r)); throw e; }

  let stopped;
  const stop = () => stopped ||= (async () => {
    clearInterval(heartbeat);
    if (keepalive) clearInterval(keepalive);
    for (const ws of workspaces.values()) await ws.stop();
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
