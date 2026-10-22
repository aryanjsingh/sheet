// Client state: the open file (kept in sync over SSE), local selection and view, and the API.
import { locate, walk, pageOf } from '/core/document.mjs';
import { applyPatch } from '/core/patch.mjs';

const listeners = new Set();
const presenceListeners = new Set();
const pendingWrites = new Set();
let writeFailures = 0, lastWriteError = null;
export const store = {
  token: null, origin: '', root: '', team: { status: 'off', peers: [], pending: 0 },
  file: null, files: [], activeFileId: null, openTabs: [], pinnedFileIds: [], history: { undo: false, redo: false }, activity: [],
  selection: [], tool: 'select', connected: false,
  team: { status: 'off', peers: [], pending: 0 },
  views: {}, // [fileId, pageId] → pan, zoom, fit mode and last canvas size
};

export const on = fn => (listeners.add(fn), () => listeners.delete(fn));
export const onPresence = fn => (presenceListeners.add(fn), () => presenceListeners.delete(fn));
export const emit = (reason = 'state') => listeners.forEach(fn => fn(reason));

export async function bootstrap() {
  const reference = new URLSearchParams(location.search).has('file') ? location.href : null;
  const res = await fetch('/api/bootstrap');
  const data = await res.json();
  Object.assign(store, { token: data.token, origin: data.origin, root: data.root });
  apply(data);
  let target, linkError;
  if (reference) {
    try { target = await ui('open_reference', { reference }); select(target.nodeIds, { silent: true }); }
    catch (e) { linkError = e.message; }
  }
  connect();
  return { target, linkError };
}

// Files in other open tabs stay parsed here, so switching back costs only the edits since.
const cached = new Map(); // fileId → file
const CACHE_LIMIT = 4;
const clientId = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
function keep(file) {
  if (!file || file === store.file) return;
  cached.delete(file.id);
  cached.set(file.id, file);
  for (const id of cached.keys()) if (cached.size > CACHE_LIMIT || !store.openTabs.includes(id)) cached.delete(id);
}
const known = () => [store.file, ...[...cached.values()].filter(f => f.id !== store.file?.id)].filter(Boolean).map(f => ({ fileId: f.id, revision: f.revision }));
// Edits arrive as patches against the revision this editor holds. False means the copy
// is missing an edit (or is another file) and must be reloaded whole.
function applyDelta(delta) {
  const file = store.file?.id === delta.fileId ? store.file : cached.get(delta.fileId);
  if (!file) return false;
  if (delta.revision < file.revision) return file; // an earlier answer; this copy is already ahead
  const next = delta.entries.filter(e => e.revision > file.revision);
  if (next.length ? next[0].revision !== file.revision + 1 : delta.revision !== file.revision) return false;
  for (const entry of next) for (const patch of entry.patches) applyPatch(file, patch, { origin: store.origin });
  Object.assign(file, delta.meta);
  file.revision = delta.revision;
  return file;
}
let resyncing = null;
function resync() {
  return resyncing ||= fetch('/api/bootstrap').then(r => r.json()).then(data => { apply(data); emit('remote'); }).finally(() => { resyncing = null; });
}

function apply(snapshot) {
  const next = snapshot.delta ? applyDelta(snapshot.delta) : snapshot.file;
  if (!next) return false;
  const prev = store.file, prevFile = prev?.id;
  store.file = next;
  store.openTabs = snapshot.openTabs;
  if (prev !== next) { cached.delete(next.id); if (prevFile !== next.id) keep(prev); }
  for (const id of cached.keys()) if (!store.openTabs.includes(id)) cached.delete(id);
  store.files = snapshot.files;
  store.activeFileId = snapshot.activeFileId;
  store.pinnedFileIds = snapshot.pinnedFileIds || [];
  store.history = snapshot.history;
  store.activity = snapshot.activity;
  if (prevFile && prevFile !== store.file.id) { clearTimeout(selectTimer); pendingSelection = null; store.selection = []; }
  store.selection = store.selection.filter(id => locate(store.file, id));
  return true;
}

function connect() {
  const source = new EventSource(`/api/events?deltas=1&client=${clientId}`);
  source.addEventListener('team', e => { store.team = JSON.parse(e.data); emit('team'); });
  source.onmessage = e => { store.connected = true; if (apply(JSON.parse(e.data))) emit('remote'); else resync().catch(() => {}); };
  // Cursor traffic must not redraw the panels at 30 Hz.
  source.addEventListener('presence', e => { const data = JSON.parse(e.data); presenceListeners.forEach(fn => fn(data)); });
  source.onopen = () => { store.connected = true; emit('connection'); };
  source.onerror = () => { store.connected = false; emit('connection'); };
}

export async function post(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${store.token}` }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw Error(data.error || res.statusText);
  return data;
}

// Editor operations: mutations, undo, selection, files.
export function ui(op, args = {}) {
  const request = (async () => {
    const { result, snapshot } = await post('/api/ui', { op, args: { fileId: store.file?.id, ...args }, known: known(), client: clientId });
    const held = snapshot && (snapshot.delta ? { id: snapshot.delta.fileId, revision: snapshot.delta.revision } : { id: snapshot.file.id, revision: snapshot.file.revision });
    if (snapshot && (held.revision !== store.file?.revision || held.id !== store.file?.id || op === 'set_active_page' || op === 'open_reference' || snapshot.activeFileId !== store.activeFileId || JSON.stringify(snapshot.openTabs) !== JSON.stringify(store.openTabs) || JSON.stringify(snapshot.pinnedFileIds) !== JSON.stringify(store.pinnedFileIds) || JSON.stringify(snapshot.files) !== JSON.stringify(store.files))) { if (apply(snapshot)) emit('remote'); else await resync(); }
    return result;
  })();
  pendingWrites.add(request);
  request.then(() => pendingWrites.delete(request), error => {
    pendingWrites.delete(request);
    lastWriteError = error;
    writeFailures++;
  });
  return request;
}

// Capture before finishing inline editors: their error handlers may catch a failed
// save before the reload flow reaches its final drain.
export const pendingWriteCheckpoint = () => writeFailures;
export async function flushPendingWrites({ since = writeFailures, timeoutMs = 30000 } = {}) {
  let timeout;
  const drain = async () => {
    do {
      flushSelection();
      await Promise.allSettled([...pendingWrites]);
      if (writeFailures > since) throw lastWriteError;
      // Writes triggered by a completed save must join this drain too.
      await Promise.resolve();
    } while (pendingWrites.size || pendingSelection);
    if (writeFailures > since) throw lastWriteError;
  };
  try {
    await Promise.race([drain(), new Promise((_, reject) => {
      timeout = setTimeout(() => reject(Error('Saving is taking longer than expected. Sheet stayed open; try Reload again once your connection recovers.')), timeoutMs);
    })]);
  } finally { clearTimeout(timeout); }
}

// Agent tools, used by the editor for read-only helpers (JSX, screenshots, fonts).
export async function tool(name, args = {}) {
  const schemaHasFile = !['get_font_family_info', 'get_guide', 'list_files'].includes(name);
  const data = await post('/api/tool', { name, args: schemaHasFile ? { fileId: store.file?.id, ...args } : args });
  const texts = data.content.filter(c => c.type === 'text').map(c => c.text);
  const last = texts.at(-1);
  try { return JSON.parse(last); } catch { return last ?? data.content; }
}

let selectTimer, pendingSelection;
function flushSelection() {
  clearTimeout(selectTimer);
  selectTimer = null;
  const commit = pendingSelection;
  pendingSelection = null;
  commit?.();
}
export function select(ids, { silent = false } = {}) {
  store.selection = [...new Set(ids)].filter(id => locate(store.file, id));
  clearTimeout(selectTimer);
  const fileId = store.file.id;
  pendingSelection = () => ui('select', { fileId, nodeIds: store.file.id === fileId ? store.selection : [] }).catch(() => {});
  selectTimer = setTimeout(flushSelection, 120);
  if (!silent) emit('selection');
}

export const page = () => pageOf(store.file, store.file.activePageId);
export const nodeOf = id => locate(store.file, id);
export const selectedNodes = () => store.selection.map(id => locate(store.file, id)).filter(Boolean);
export const allNodes = () => [...walk(store.file)];
