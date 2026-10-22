// Durable local outbox and a reconnecting connection to the team's cloud.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setSite } from '../core/document.mjs';
import { validId, validAsset, validPresence } from '../../cloud/protocol.mjs';

export async function readCloudConfig(paths) {
  try { return JSON.parse(await fs.readFile(path.join(paths.system, 'cloud.json'), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
const colors = ['#F24822', '#0D99FF', '#FFC700', '#14AE5C', '#9747FF', '#FF24BD', '#FF8A00', '#00C2C7'];
function configuration(input, old) {
  const url = new URL(input.server);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw Error('Use a server address such as https://sheet.example');
  if (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw Error('The server must use HTTPS');
  if (typeof input.teamKey !== 'string' || input.teamKey.length < 32) throw Error('Team key must contain at least 32 characters');
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 100 || !colors.includes(input.color)) throw Error('Choose a name and colour');
  const deviceId = old?.deviceId || `d_${randomBytes(12).toString('hex')}`;
  const identity = { deviceId, site: old?.site || BigInt(`0x${deviceId.slice(2, 14)}`).toString(36) };
  return { server: url.origin, teamKey: input.teamKey, name: input.name.trim(), color: input.color, deviceId: identity.deviceId, site: identity.site };
}
export async function createSync({ ws, paths, config, origin, heartbeatMs = 15000 }) {
  const events = new EventEmitter(), outbox = new Map(), peers = new Map(), orders = new Map();
  // Edits not yet acknowledged, counted the moment they happen; a teammate's patch applied while any are
  // in flight means our copy may differ from the cloud's order, so the ack must take the catch-up path.
  const unacked = new Map(), tainted = new Set(), deferred = new Set(), starters = new Set(), downloads = new Set();
  let downloadTotal = 0;
  const pristine = file => !state.known.includes(file.id) && file.revision === 0 && file.pages.every(p => !p.children?.length) && !file.comments?.length && !file.tokens?.length;
  const statePath = path.join(paths.system, 'sync.json'), outDir = path.join(paths.system, 'outbox'), rejectedDir = path.join(paths.system, 'rejected');
  // Acknowledgments arrive in bursts after a reconnect. Work they require (reapplying our own edits over
  // interleaved remote ones, saving the outbox, asking for the cloud's order) is coalesced per burst;
  // doing it per acknowledgment is quadratic in the outbox size.
  const reapply = new Map(), refetch = new Set();
  let settleTimer = null, catchup = false, rejected = 0;
  let state = { seq: {}, known: [], uploaded: {}, clientSeq: 0, orderCatchup: {} };
  try { state = { ...state, ...JSON.parse(await fs.readFile(statePath, 'utf8')) }; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  await fs.mkdir(outDir, { recursive: true });
  for (const name of await fs.readdir(outDir)) {
    const id = name.replace(/\.jsonl$/, ''); if (!validId(id) || !name.endsWith('.jsonl')) continue;
    const lines = (await fs.readFile(path.join(outDir, name), 'utf8')).split('\n').filter(Boolean);
    const entries = lines.flatMap((line, i) => {
      try { return [JSON.parse(line)]; }
      catch (e) { if (i !== lines.length - 1) throw e; return []; }
    });
    await fs.writeFile(path.join(outDir, name), entries.map(e => JSON.stringify(e) + '\n').join(''), { mode: 0o600 });
    outbox.set(id, entries);
    for (const entry of entries) state.clientSeq = Math.max(state.clientSeq, entry.clientSeq || 0);
    // Edits left from an earlier session can't know what changed meanwhile: always catch up on their acks.
    const patches = entries.filter(e => e.t === 'patch').length;
    if (patches) { unacked.set(id, patches); tainted.add(id); }
  }
  let socket, reconnectTimer, presenceTimer, latestPresence, status = config ? 'connecting' : 'off', error = null, backoff = 1000, generation = 0, stopped = false, ready = false;
  let queue = Promise.resolve(), stopPending = null, stateDirty = false;
  const dirtyOutboxes = new Set();
  const enqueue = fn => { const p = queue.then(fn); queue = p.catch(fail); return p; };
  const atomic = async (target, data, mode = 0o600) => { const tmp = `${target}.tmp`; await fs.writeFile(tmp, data, { mode }); await fs.rename(tmp, target); await fs.chmod(target, mode); };
  const save = async () => {
    stateDirty = true;
    await atomic(statePath, JSON.stringify(state));
    stateDirty = false;
  };
  const saveOutbox = async id => {
    dirtyOutboxes.add(id);
    const entries = outbox.get(id) || [];
    if (entries.length) await atomic(path.join(outDir, `${id}.jsonl`), entries.map(e => JSON.stringify(e) + '\n').join(''));
    else { outbox.delete(id); await fs.rm(path.join(outDir, `${id}.jsonl`), { force: true }); }
    dirtyOutboxes.delete(id);
  };
  const team = () => ({ config: config ? (({ teamKey, ...publicConfig }) => publicConfig)(config) : null, status, peers: [...peers.values()], downloading: downloads.size ? { done: downloadTotal - downloads.size, total: downloadTotal } : null, pending: [...outbox.values()].reduce((n, entries) => n + entries.length, 0), rejected, error });
  const publish = () => events.emit('team', team());
  function fail(e) { error = e.message; publish(); if (ready) socket?.terminate(); }
  const know = id => { if (!state.known.includes(id)) state.known.push(id); };
  const local = id => ws.has(id);
  function send(m) { if (socket?.readyState === 1) socket.send(JSON.stringify(m)); }
  const subscription = ids => ids.map(id => ({ id, seq: Math.min(state.seq[id] || 0, state.orderCatchup[id] ? state.orderCatchup[id].from - 1 : Infinity), ...(refetch.has(id) ? { full: true } : {}) }));
  function settleSoon() { if (!settleTimer) { settleTimer = setTimeout(() => { settleTimer = null; enqueue(settle); }, 20); settleTimer.unref?.(); } }
  async function settle() {
    clearTimeout(settleTimer); settleTimer = null;
    for (const [id, acked] of [...reapply]) {
      reapply.delete(id);
      if (!local(id)) continue;
      const later = (outbox.get(id) || []).filter(e => e.t === 'patch').map(e => e.patch);
      await ws.applyRemote(id, [...acked, ...later]);
    }
    // A failed append never reached its state save, so rewriting an outbox also rewrites the state.
    const wrote = dirtyOutboxes.size > 0;
    for (const id of [...dirtyOutboxes]) await saveOutbox(id);
    if (wrote || stateDirty) await save();
    if (ready && (catchup || refetch.size)) {
      send({ t: 'subscribe', files: subscription([...new Set([...state.known, ...refetch])]) });
      catchup = false; refetch.clear();
    }
  }
  function settled(fileId, clientSeq) {
    const entries = outbox.get(fileId) || [];
    const own = entries.find(e => e.t === 'patch' && e.clientSeq === clientSeq);
    if (own) { const left = Math.max(0, (unacked.get(fileId) || 1) - 1); if (left) unacked.set(fileId, left); else { unacked.delete(fileId); tainted.delete(fileId); } }
    outbox.set(fileId, entries.filter(e => e !== own));
    dirtyOutboxes.add(fileId);
    return own;
  }
  async function upload(value) {
    const refs = new Map();
    for (const m of JSON.stringify(value).matchAll(/\/file-assets\/([\w-]+)\/([a-f0-9]{24}\.[a-z0-9]+)/g)) if (validAsset(m[2])) refs.set(`${m[1]}/${m[2]}`, [m[1], m[2]]);
    for (const [id, name] of refs.values()) {
      if (stopped) return; // Shutdown drains the durable outbox, not remote uploads.
      if (state.uploaded[id]?.includes(name)) continue;
      const found = await ws.assets.read(id, name);
      if (!found) throw Error(`Missing local asset ${name}`);
      const response = await fetch(`${config.server}/assets/${id}/${name}`, { method: 'PUT', headers: { Authorization: `Bearer ${config.teamKey}`, 'Content-Type': found.type }, body: found.bytes, signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw Error(`Asset upload failed: HTTP ${response.status}`);
      (state.uploaded[id] ||= []).push(name); await save();
    }
  }
  async function transmit(entry) {
    if (!ready || !config) return;
    if (entry.t === 'create') await upload(entry.file);
    if (entry.t === 'patch') await upload(entry.patch);
    if (ready) send(entry);
  }
  async function resend(id) {
    const retry = dirtyOutboxes.has(id);
    if (retry) await saveOutbox(id);
    if (retry || stateDirty) await save();
    for (const entry of outbox.get(id) || []) await transmit(entry);
  }
  async function append(id, entry) {
    // Retain the entry even if disk writing fails. A failed append may have
    // written a partial line, so retry the whole outbox atomically before send.
    const rewrite = dirtyOutboxes.has(id);
    if (!outbox.has(id)) outbox.set(id, []);
    outbox.get(id).push(entry);
    dirtyOutboxes.add(id);
    if (rewrite) await saveOutbox(id);
    else {
      await fs.appendFile(path.join(outDir, `${id}.jsonl`), JSON.stringify(entry) + '\n', { mode: 0o600 });
      dirtyOutboxes.delete(id);
    }
    await save(); publish();
  }
  function change({ fileId, op, source, patch }) {
    // Change events arrive in the order edits were applied, so this is exact: a teammate's patch landed
    // on top of one of ours that the cloud hasn't confirmed yet.
    if (source === 'remote' && unacked.get(fileId)) tainted.add(fileId);
    if (!config || source === 'remote') return;
    if (op === 'starter') { if (!state.known.includes(fileId)) deferred.add(fileId); return; }
    const firstEdit = deferred.has(fileId) && !!patch;
    if (firstEdit) { deferred.delete(fileId); starters.delete(fileId); }
    if (patch && !firstEdit && op !== 'create' && op !== 'delete') unacked.set(fileId, (unacked.get(fileId) || 0) + 1);
    // Capture creates now, before a later queued edit changes the workspace copy.
    const file = op === 'create' || firstEdit ? structuredClone(ws.getFile(fileId)) : null;
    enqueue(async () => {
      let entry;
      if (op === 'create' || firstEdit) entry = { t: 'create', file };
      else if (op === 'delete' && source === 'ui') entry = { t: 'delete', fileId };
      else if (patch) entry = { t: 'patch', fileId, clientSeq: ++state.clientSeq, patch };
      if (!entry) return;
      await append(fileId, entry); await transmit(entry);
    });
  }
  if (config) { state.identity = { deviceId: config.deviceId, site: config.site }; await save(); }
  ws.events.on('change', change);
  async function retireStarters() {
    // Keep the last local file usable until its replacement has reached disk.
    if (!starters.size || !ws.list().some(f => !starters.has(f.id))) return;
    for (const id of starters) {
      if (local(id) && pristine(ws.getFile(id))) {
        const removed = await ws.removeFile(id, { trash: true, expectedRevision: 0 });
        if (removed === false) continue;
      }
      starters.delete(id); deferred.delete(id);
    }
    if (!ws.openTabs.length && ws.list().length) await ws.open(ws.list()[0].id);
  }
  async function receive(m) {
    // Reapplied local edits must land before anything the cloud ordered after them.
    if (['welcome', 'file', 'patch', 'deleted'].includes(m.t) && (reapply.size || settleTimer)) await settle();
    if (m.t === 'welcome') {
      catchup = false;
      peers.clear(); for (const p of m.peers) peers.set(p.deviceId, { ...p, online: true });
      downloads.clear(); starters.clear();
      for (const f of m.files) if (!local(f.id)) downloads.add(f.id);
      downloadTotal = downloads.size;
      const cloud = new Set(m.files.map(f => f.id)), deleted = new Set(m.deleted || []); ready = true; status = 'online'; error = null; backoff = 1000;
      for (const { id } of ws.list()) if (!cloud.has(id)) {
        if (deleted.has(id)) { await ws.removeFile(id, { trash: true }); outbox.delete(id); await saveOutbox(id); }
        else if (pristine(ws.getFile(id))) {
          deferred.add(id); if (cloud.size) starters.add(id);
          outbox.delete(id); await saveOutbox(id);
        } else {
          deferred.delete(id); starters.delete(id);
          // A missing cloud copy may be data loss; restore it before pending patches.
          delete state.seq[id]; delete state.orderCatchup[id]; orders.delete(id);
          state.uploaded = {};
          if (!(outbox.get(id) || []).some(e => e.t === 'create')) {
            outbox.set(id, [{ t: 'create', file: structuredClone(ws.getFile(id)) }, ...(outbox.get(id) || [])]);
            await saveOutbox(id);
          }
        }
      }
      await retireStarters();
      for (const id of cloud) { know(id); deferred.delete(id); starters.delete(id); }
      await save();
      send({ t: 'subscribe', files: subscription(ws.list().filter(f => cloud.has(f.id)).map(f => f.id)) }); refetch.clear();
      for (const id of outbox.keys()) await resend(id);
      publish();
    } else if (m.t === 'file') {
      const id = m.file.id;
      // Whole snapshots also need asset origins rewritten before the first render.
      const file = JSON.parse(JSON.stringify(m.file).replace(/http:\/\/(?:127\.0\.0\.1|localhost):\d+\/file-assets\//g, `${origin}/file-assets/`));
      const previous = local(id) ? ws.getFile(id) : null;
      file.nextId = Math.max(previous?.nextId || 1, file.nextId || 1);
      await ws.putFile(file); state.seq[id] = m.seq; know(id); orders.set(id, { floor: m.seq, children: {}, pages: m.seq }); delete state.orderCatchup[id];
      outbox.set(id, (outbox.get(id) || []).filter(e => e.t !== 'create')); await saveOutbox(id);
      const pending = (outbox.get(id) || []).filter(e => e.t === 'patch').map(e => e.patch);
      if (pending.length) await ws.applyRemote(id, pending);
      await retireStarters();
      downloads.delete(id);
      await save(); await resend(id); publish();
    } else if (m.t === 'patch') {
      if (!local(m.fileId)) return;
      const seen = orders.get(m.fileId) || { floor: 0, children: {}, pages: 0 };
      orders.set(m.fileId, seen);
      const children = Object.fromEntries(Object.entries(m.patch.children || {}).filter(([id]) => m.seq >= (seen.children[id] ?? seen.floor)));
      const pageOrder = m.patch.pages?.order && m.seq >= seen.pages ? m.patch.pages.order : null;
      const behind = m.seq <= (state.seq[m.fileId] || 0);
      if (behind && m.deviceId !== config.deviceId) return;
      if (!behind && m.deviceId !== config.deviceId) {
        // A remote patch over pending local edits can leave unresolved child order.
        const pending = (outbox.get(m.fileId) || []).filter(e => e.t === 'patch' && !e.interleaved);
        if (pending.length) { for (const entry of pending) entry.interleaved = true; await saveOutbox(m.fileId); }
      }
      // Acknowledged local patches catch up their resolved order through subscribe.
      const patch = behind ? { children, ...(pageOrder ? { pages: { order: pageOrder } } : {}) } : m.patch;
      if (!behind || Object.keys(children).length || pageOrder) await ws.applyRemote(m.fileId, patch);
      for (const id of Object.keys(children)) seen.children[id] = m.seq;
      if (pageOrder) seen.pages = m.seq;
      if (m.deviceId === config.deviceId && state.orderCatchup[m.fileId] && m.seq >= state.orderCatchup[m.fileId].through) delete state.orderCatchup[m.fileId];
      state.seq[m.fileId] = Math.max(state.seq[m.fileId] || 0, m.seq); know(m.fileId); await save();
    } else if (m.t === 'ack') {
      const tainting = tainted.has(m.fileId), behind = state.seq[m.fileId] || 0;
      const own = settled(m.fileId, m.clientSeq);
      const direct = !tainting && !own?.interleaved && m.seq === behind + 1;
      if (!direct && own && local(m.fileId)) {
        if (m.seq > behind) { if (!reapply.has(m.fileId)) reapply.set(m.fileId, []); reapply.get(m.fileId).push(own.patch); }
        const order = state.orderCatchup[m.fileId];
        state.orderCatchup[m.fileId] = { from: Math.min(order?.from ?? m.seq, m.seq), through: Math.max(order?.through ?? m.seq, m.seq) };
        catchup = true;
      }
      state.seq[m.fileId] = Math.max(behind, m.seq); know(m.fileId); await save(); publish(); settleSoon();
    } else if (m.t === 'reject') {
      // The cloud refused one edit; keep it for inspection and take the cloud's copy so later edits still flow.
      const own = settled(m.fileId, m.clientSeq);
      if (!own) return;
      await fs.mkdir(rejectedDir, { recursive: true, mode: 0o700 });
      await fs.appendFile(path.join(rejectedDir, `${m.fileId}.jsonl`), JSON.stringify({ ...own, reason: String(m.reason || '').slice(0, 500), rejectedAt: new Date().toISOString() }) + '\n', { mode: 0o600 });
      rejected++; error = `${rejected === 1 ? 'One change was' : `${rejected} changes were`} refused by the team server and kept in ${rejectedDir}`;
      if (local(m.fileId)) refetch.add(m.fileId);
      await save(); publish(); settleSoon();
    } else if (m.t === 'deleted') {
      downloads.delete(m.fileId); starters.delete(m.fileId); deferred.delete(m.fileId);
      if (local(m.fileId)) await ws.removeFile(m.fileId, { trash: true });
      outbox.delete(m.fileId); await saveOutbox(m.fileId); delete state.seq[m.fileId]; delete state.orderCatchup[m.fileId]; know(m.fileId); await save(); publish();
    } else if (m.t === 'peer') {
      if (m.online) peers.set(m.deviceId, { ...peers.get(m.deviceId), deviceId: m.deviceId, name: m.name, color: m.color, online: true });
      else { peers.delete(m.deviceId); events.emit('presence', { deviceId: m.deviceId, name: m.name, color: m.color, fileId: null, pageId: null, x: null, y: null }); }
      publish();
    } else if (m.t === 'presence') {
      const { t, ...presence } = m, peer = peers.get(m.deviceId);
      peers.set(m.deviceId, { deviceId: m.deviceId, name: m.name, color: m.color, online: true, fileId: m.fileId, pageId: m.pageId });
      if (!peer || peer.fileId !== m.fileId || peer.pageId !== m.pageId) publish();
      events.emit('presence', presence);
    }
  }
  async function connect() {
    const current = ++generation;
    clearTimeout(reconnectTimer); socket?.terminate(); ready = false; downloads.clear(); peers.clear();
    if (!config || stopped) { status = 'off'; publish(); return; }
    status = 'connecting'; publish();
    try {
      const { default: WebSocket } = await import('ws');
      if (current !== generation || stopped) return;
      const url = new URL('/sync', config.server); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const client = socket = new WebSocket(url, { headers: { Authorization: `Bearer ${config.teamKey}` }, maxPayload: 96 * 1024 * 1024, perMessageDeflate: true, handshakeTimeout: 10000 });
      // A connection can die silently (sleep, Wi-Fi roaming, a NAT dropping idle flows) while still looking open.
      let lastSeen = Date.now(), beat = null;
      const alive = () => { lastSeen = Date.now(); };
      const pulse = () => {
        beat = null;
        if (current !== generation || client.readyState !== 1) return;
        client.ping?.();
        // Check after pending socket reads, so a long busy stretch isn't mistaken for a dead link.
        setTimeout(() => {
          if (current !== generation || client.readyState !== 1) return;
          if (Date.now() - lastSeen > heartbeatMs * 2) { error = 'The team server stopped responding. Reconnecting…'; publish(); client.terminate(); return; }
          beat = setTimeout(pulse, heartbeatMs); beat.unref?.();
        }, 0);
      };
      client.on('pong', alive); client.on('ping', alive);
      client.on('open', () => { if (current !== generation) return; alive(); beat = setTimeout(pulse, heartbeatMs); beat.unref?.(); send({ t: 'hello', deviceId: config.deviceId, site: config.site, name: config.name, color: config.color, app: 'Sheet' }); });
      client.on('message', bytes => { alive(); if (current === generation) enqueue(() => current === generation ? receive(JSON.parse(bytes.toString())) : undefined); });
      client.on('close', () => clearTimeout(beat));
      client.on('error', e => { if (current === generation) { error = e.message.includes('401') ? 'Incorrect team key' : `Cloud unreachable: ${e.message}`; publish(); } });
      client.on('close', () => { if (current === generation && !stopped && config) { ready = false; status = 'offline'; downloads.clear(); peers.clear(); publish(); reconnectTimer = setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 30000); } });
    } catch (e) { if (current === generation) { status = 'offline'; fail(e); reconnectTimer = setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 30000); } }
  }
  const api = {
    events, team,
    async configure(input) {
      const next = configuration({ ...input, teamKey: input.teamKey || (String(input.server).replace(/\/$/, '') === config?.server ? config.teamKey : '') }, config || state.identity);
      // Verify credentials before replacing a working connection or saving a secret.
      let response;
      try { response = await fetch(`${next.server}/assets/probe/${'0'.repeat(24)}.png`, { headers: { Authorization: `Bearer ${next.teamKey}` }, signal: AbortSignal.timeout(10000) }); }
      catch { throw Error('Cloud unreachable'); }
      if (response.status === 401) throw Error('Incorrect team key');
      if (response.status !== 404 && !response.ok) throw Error(`Cloud unreachable: HTTP ${response.status}`);
      await enqueue(async () => {
        if (config && (config.server !== next.server || config.teamKey !== next.teamKey)) { state.seq = {}; state.known = []; state.uploaded = {}; state.orderCatchup = {}; await save(); }
        config = next; state.identity = { deviceId: next.deviceId, site: next.site }; await save(); await atomic(path.join(paths.system, 'cloud.json'), JSON.stringify(config)); setSite(config.site);
      });
      backoff = 1000; error = null; await connect(); return team();
    },
    async leave() {
      ++generation; clearTimeout(reconnectTimer); socket?.terminate(); ready = false;
      await enqueue(async () => { config = null; await fs.rm(path.join(paths.system, 'cloud.json'), { force: true }); });
      downloads.clear(); starters.clear(); deferred.clear(); peers.clear(); status = 'off'; error = null; setSite('0'); publish(); return team();
    },
    sendPresence(presence) {
      if (!validPresence(presence)) throw Error('Invalid presence');
      latestPresence = presence;
      if (!presenceTimer) presenceTimer = setTimeout(() => { presenceTimer = null; if (ready) send({ t: 'presence', ...latestPresence }); }, 34);
    },
    async fetchAsset(id, name) {
      if (!config || !validId(id) || !validAsset(name)) return null;
      const response = await fetch(`${config.server}/assets/${id}/${name}`, { headers: { Authorization: `Bearer ${config.teamKey}` }, signal: AbortSignal.timeout(15000) });
      if (!response.ok) return null;
      if (+response.headers.get('content-length') > 25 * 1024 * 1024) throw Error('Asset too large');
      const chunks = []; let size = 0;
      for await (const chunk of response.body) { size += chunk.length; if (size > 25 * 1024 * 1024) throw Error('Asset too large'); chunks.push(chunk); }
      const folder = path.join(paths.assets, id); await fs.mkdir(folder, { recursive: true });
      // Concurrent readers may fetch the same immutable asset.
      const tmp = path.join(folder, `${name}.${randomBytes(6).toString('hex')}.tmp`);
      await fs.writeFile(tmp, Buffer.concat(chunks)); await fs.rename(tmp, path.join(folder, name));
      return ws.assets.read(id, name);
    },
    async resume() {
      if (!stopped) return;
      stopped = false; stopPending = null;
      ws.events.on('change', change);
      await connect();
    },
    stop() {
      if (stopPending) return stopPending;
      stopped = true; ready = false; ++generation; clearTimeout(reconnectTimer); clearTimeout(presenceTimer); clearTimeout(settleTimer); socket?.terminate(); ws.events.off('change', change);
      stopPending = (async () => {
        await enqueue(settle).catch(() => {});
        await queue;
        // The live queue recovers from failures so editing can continue. A
        // restart must not forget entries that are still only in memory.
        const retry = dirtyOutboxes.size > 0;
        for (const id of dirtyOutboxes) await saveOutbox(id);
        if (retry || stateDirty) await save();
      })().catch(cause => {
        stopPending = null;
        const error = new Error('Some changes could not be saved for team sync. Check disk space and folder access, then try again. Sheet kept the pending changes in memory.', { cause });
        fail(error);
        throw error;
      });
      return stopPending;
    }
  };
  await connect(); return api;
}
