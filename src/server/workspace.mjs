// Workspace state: files on disk, undo history, live subscribers, and agent activity.
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { parseHTML } from 'linkedom';
import { newFile, clone, mutate, MUTATIONS, locate, walk, importInto, pageOf, fileSummary } from '../core/document.mjs';
import { parseReference } from '../core/links.mjs';
import { diff, applyPatch, invert } from '../core/patch.mjs';
import { normalizeStyles, finalizeStyles } from '../core/css.mjs';
import { chromiumOklab, uncachedGradientColors } from '../core/gradient.mjs';
import { createAssets } from './assets.mjs';
import { boardsReferenced, draftOf, changedViews, isFrozenWrite } from './copy-on-write.mjs';

const parse = html => parseHTML(`<!doctype html><html><body>${html}</body></html>`).document.body;
const HISTORY_LIMIT = 150;

export async function createWorkspace(paths, { origin = 'http://127.0.0.1:4317', oklab, resolveFont, idleMs = 120000 } = {}) {
  const filesDir = paths.designs;
  await fs.mkdir(filesDir, { recursive: true });
  await fs.mkdir(paths.system, { recursive: true });
  // Design files are saved as "<name> (<id>).json" so they're recognizable in Finder.
  const fileNames = new Map(); // id → file name on disk
  const diskName = file => `${String(file.name || 'Untitled').replace(/[/\\:*?"<>|\x00-\x1f]+/g, '-').replace(/^\.+/, '').trim().slice(0, 80) || 'Untitled'} (${file.id}).json`;
  const events = new EventEmitter();
  // Whole designs stay in memory only while a tab shows them or something used them recently;
  // every other file is known by its summary and read from disk when needed.
  const files = new Map();
  const summaries = new Map();
  const used = new Map(); // id → last access
  const stamps = new Map(); // id → { name, size, mtimeMs, summary } of the copy on disk
  const summaryPath = path.join(paths.system, 'summaries.json');
  const history = new Map();
  const activity = [];
  const persistenceErrors = new Map();
  const assets = createAssets(paths.assets, origin);
  let activeFileId = null, openTabs = [], pinnedFileIds = [];
  let queue = Promise.resolve();
  let summaryWrite = Promise.resolve(), summaryTimer = null;
  const LOCAL_META = new Set(['selection', 'activePageId', 'working']);
  const lazySaves = new Map(); // file id → timer for a deferred save of local-only fields

  const cached = new Map();
  try { for (const s of JSON.parse(await fs.readFile(summaryPath, 'utf8'))) cached.set(s.name, s); } catch {}
  for (const name of await fs.readdir(filesDir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const stat = await fs.stat(path.join(filesDir, name)), hit = cached.get(name);
      const summary = hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs ? hit.summary
        : fileSummary(migrate(JSON.parse(await fs.readFile(path.join(filesDir, name), 'utf8'))));
      summaries.set(summary.id, summary);
      const wanted = diskName(summary);
      let kept = name;
      if (name !== wanted && !(await fs.access(path.join(filesDir, wanted)).then(() => true, () => false))) { await fs.rename(path.join(filesDir, name), path.join(filesDir, wanted)); kept = wanted; }
      fileNames.set(summary.id, kept);
      stamps.set(summary.id, { name: kept, size: stat.size, mtimeMs: stat.mtimeMs, summary });
    }
    catch (e) { console.error(`Skipping unreadable file ${name}: ${e.message}`); }
  }
  let index = {};
  try { index = JSON.parse(await fs.readFile(path.join(paths.system, 'workspace.json'), 'utf8')); } catch {}
  activeFileId = index.activeFileId;
  if (Array.isArray(index.pinnedFileIds)) pinnedFileIds = [...new Set(index.pinnedFileIds)].filter(id => summaries.has(id));
  if (!summaries.size) { const f = newFile('Untitled'); keep(f); await persist(f); }
  if (Array.isArray(index.openTabs)) {
    openTabs = [...new Set(index.openTabs)].filter(id => summaries.has(id));
    activeFileId = openTabs.includes(activeFileId) ? activeFileId : (activeFileId === null ? null : openTabs[0] || null);
  } else {
    if (!summaries.has(activeFileId)) activeFileId = newest();
    openTabs = [activeFileId];
  }
  saveSummaries();

  // Files saved before schema 2 used shorthand styles; bring them to the stored form.
  function migrate(file) {
    // Schema 3: boards store overflow: clip explicitly (the export no longer adds it).
    if ((file.schema || 1) === 2) { for (const p of file.pages) for (const a of p.children) if (!a.styles.overflow) a.styles.overflow = 'clip'; file.schema = 3; }
    // Schemas 4 and 5 changed the default canvas color (kept as steps).
    if ((file.schema || 1) === 3) file.schema = 4;
    if ((file.schema || 1) === 4) { for (const p of file.pages) if (p.background === '#1B1A19') p.background = '#282828'; file.schema = 5; }
    // Schema 6: the default canvas becomes #1E1E1E.
    if ((file.schema || 1) === 5) { for (const p of file.pages) if (p.background === '#282828' || p.background === '#1B1A19') p.background = '#1E1E1E'; file.schema = 6; }
    // Schema 7: an SVG's drawing elements become layers of their own.
    if ((file.schema || 1) === 6) { svgLayers(file); file.schema = 7; }
    if ((file.schema || 1) >= 2) return file;
    for (const { node } of walk(file)) {
      const keepHeight = node.styles.height === 'fit-content';
      try { node.styles = finalizeStyles(normalizeStyles(node.styles)); } catch {}
      if (keepHeight) node.styles.height = 'fit-content';
    }
    for (const p of file.pages) { for (const a of p.children) if (!a.styles.overflow) a.styles.overflow = 'clip'; if (p.background === '#1B1A19' || p.background === '#282828') p.background = '#1E1E1E'; }
    svgLayers(file);
    file.schema = 7;
    return file;
  }
  // Re-import SVGs stored as one block of markup (schema < 7) so their elements become layers.
  function svgLayers(file) {
    for (const { node } of [...walk(file)]) {
      if (node.type !== 'svg' || node.svg?.inner === undefined) continue;
      try {
        const size = node.svg.styleSize ? '' : ` width="${parseFloat(node.styles.width) || ''}" height="${parseFloat(node.styles.height) || ''}"`;
        const [fresh] = importInto(file, `<svg${size} ${node.svg.attrs}>${node.svg.inner}</svg>`, {}, parse, [], {}, { keepSvgIds: true });
        node.svg = { ...fresh.svg, ...(node.svg.rootOrder ? { rootOrder: node.svg.rootOrder } : {}), ...(node.svg.styleSize ? { styleSize: true } : {}) };
        node.children = fresh.children;
      } catch {}
    }
  }

  async function persist(file) {
    const key = `file:${file.id}`;
    clearTimeout(lazySaves.get(file.id)); lazySaves.delete(file.id);
    try {
      const name = diskName(file), previous = fileNames.get(file.id);
      const tmp = path.join(filesDir, `.${file.id}.json.tmp`);
      await fs.writeFile(tmp, JSON.stringify(file));
      await fs.rename(tmp, path.join(filesDir, name));
      const saved = await fs.stat(path.join(filesDir, name));
      if (previous && previous !== name) {
        const old = await fs.stat(path.join(filesDir, previous)).catch(() => null);
        // Only a case-only rename can make the old name refer to the new save (Windows and
        // the default Mac volume are case-insensitive). Comparing dev/ino cannot tell them
        // apart there: Windows reports ino 0 for every file. Any other rename leaves a
        // distinct old file that must go, or it shadows the fresh save.
        const sameFile = previous.toLowerCase() === name.toLowerCase();
        if (old && !sameFile) await fs.rm(path.join(filesDir, previous), { force: true });
      }
      fileNames.set(file.id, name);
      stamps.set(file.id, { name, size: saved.size, mtimeMs: saved.mtimeMs, summary: fileSummary(file) });
      saveSummariesSoon();
      persistenceErrors.delete(key);
    } catch (error) {
      persistenceErrors.set(key, error);
      throw error;
    }
  }
  async function saveIndex() {
    try {
      const target = path.join(paths.system, 'workspace.json');
      await fs.writeFile(`${target}.tmp`, JSON.stringify({ activeFileId, openTabs, pinnedFileIds }));
      await fs.rename(`${target}.tmp`, target);
      persistenceErrors.delete('index');
    } catch (error) {
      persistenceErrors.set('index', error);
      throw error;
    }
  }

  // Lets the next start skip parsing designs whose size and modification time still match.
  function saveSummaries() {
    clearTimeout(summaryTimer); summaryTimer = null;
    const body = JSON.stringify([...stamps.values()]);
    summaryWrite = summaryWrite.then(async () => {
      await fs.writeFile(`${summaryPath}.tmp`, body);
      await fs.rename(`${summaryPath}.tmp`, summaryPath);
    }).catch(() => {});
    return summaryWrite;
  }
  function saveSummariesSoon() {
    if (summaryTimer) return;
    summaryTimer = setTimeout(saveSummaries, 2000);
    summaryTimer.unref?.();
  }

  await saveIndex();

  function keep(file) {
    files.set(file.id, file); summaries.set(file.id, fileSummary(file)); used.set(file.id, Date.now());
  }
  function summaryOf(id) { return files.has(id) ? fileSummary(files.get(id)) : summaries.get(id); }
  function newest() {
    let best = null;
    for (const id of summaries.keys()) { const s = summaryOf(id); if (!best || s.updatedAt.localeCompare(best.updatedAt) > 0) best = s; }
    return best?.id;
  }
  function getFile(id) {
    // With the Files view showing there is no active file; agents then get the first open tab.
    const wanted = id || activeFileId || openTabs[0] || newest();
    if (!summaries.has(wanted)) throw Error(`File not found: ${id}. Call list_files to see available files.`);
    used.set(wanted, Date.now());
    if (files.has(wanted)) return files.get(wanted);
    // Synchronous so every caller keeps its simple contract; this server runs outside the window process.
    let file;
    try { file = migrate(JSON.parse(readFileSync(path.join(filesDir, fileNames.get(wanted)), 'utf8'))); }
    catch (e) { throw Error(`Could not read file ${wanted}: ${e.message}`); }
    files.set(wanted, file);
    return file;
  }
  // Drop idle designs that are safely on disk: not in a tab, no pending or failed save.
  function trim() {
    const now = Date.now();
    for (const [id, file] of files) {
      if (openTabs.includes(id) || lazySaves.has(id) || persistenceErrors.has(`file:${id}`) || now - (used.get(id) || 0) < idleMs) continue;
      summaries.set(id, fileSummary(file)); files.delete(id); used.delete(id);
    }
  }
  const trimmer = setInterval(() => serial(trim), Math.max(1000, Math.min(30000, idleMs)));
  trimmer.unref?.();
  const historyOf = id => { if (!history.has(id)) history.set(id, { past: [], future: [] }); return history.get(id); };

  // Serialize every write so concurrent agent and UI edits never interleave.
  const serial = task => { const next = queue.then(task); queue = next.catch(() => {}); return next; };

  function apply(fileId, op, args, { source = 'ui', user } = {}) {
    return serial(async () => {
      const file = getFile(fileId);
      let assetNames = {};
      if (op === 'write_html') { const x = await assets.externalize(file.id, args.html); args = { ...args, html: x.html }; assetNames = x.names; }
      if (op === 'add_fonts') {
        const hosted = await Promise.all((args.fonts || []).slice(0, 80).map(f => assets.font(file.id, String(f.src || '')).then(url => ({ ...f, url }), () => null)));
        args = { fonts: hosted.filter(Boolean) };
      }
      if (op === 'import_tree') { const x = await assets.externalize(file.id, JSON.stringify(args.artboards)); args = { ...args, artboards: JSON.parse(x.html) }; assetNames = x.names; }
      if (oklab) {
        const keys = uncachedGradientColors(JSON.stringify(args));
        if (keys.length) for (const [k, v] of Object.entries(await oklab(keys).catch(() => ({})))) chromiumOklab.set(k, v);
      }
      const run = async (draft, input) => {
        const result = mutate(draft, op, input, { parse, assetNames, userId: user?.id, userName: user?.name });
        if (resolveFont) await resolveFonts(draft, op, input, result);
        return result;
      };
      let boards = boardsReferenced(file, args), draft = draftOf(file, boards), result;
      try { result = await run(draft, clone(args)); }
      catch (error) {
        if (!isFrozenWrite(error)) throw error;
        boards = null; draft = clone(file); result = await run(draft, args);
      }
      draft.revision++;
      draft.updatedAt = new Date().toISOString();
      if (source === 'agent') markWorking(draft, op, args, result);
      const h = historyOf(file.id);
      const [before, after] = (boards && changedViews(file, draft, boards)) || [file, draft];
      const patch = diff(before, after);
      if (patch) {
        h.past.push({ undo: invert(before, patch), redo: patch }); h.future = [];
        if (h.past.length > HISTORY_LIMIT) h.past.shift();
      }
      keep(draft);
      await persist(draft);
      events.emit('change', { fileId: file.id, op, source, patch });
      return result;
    });
  }

  // Which artboards an agent is working on (shown on the canvas until finish_working_on_nodes).
  function markWorking(file, op, args, result) {
    const ids = [args.targetNodeId, args.nodeId, ...(args.nodeIds || []), ...(args.updates || []).flatMap(u => u.nodeIds || [u.nodeId]), ...(args.moves || []).map(m => m.nodeId), result?.id].filter(Boolean);
    for (const id of ids) {
      const found = locate(file, id);
      const board = found?.artboard?.id;
      if (board && !file.working.includes(board)) file.working.push(board);
    }
  }

  // Text layers that were written or restyled store the font they will actually use (see fonts.resolve).
  async function resolveFonts(file, op, args, result) {
    const ids = op === 'write_html' || op === 'import_tree' ? (result?.createdNodes || []).map(n => n.id)
      : op === 'update_styles' ? (args.updates || []).filter(u => Object.keys(u.styles || {}).some(k => /^font(-?family|-?weight|-?style)?$|^fontFamily$|^fontWeight$|^fontStyle$/i.test(k))).flatMap(u => u.nodeIds || [])
      : [];
    const nodes = [];
    const collect = n => { if (n.type === 'text') nodes.push(n); n.children?.forEach(collect); };
    for (const id of new Set(ids)) { const found = locate(file, id); if (found) collect(found.node); }
    for (const n of nodes) {
      const family = n.styles.fontFamily;
      if (!family || /var\(/.test(family)) continue;
      const r = await resolveFont(family, n.styles.fontWeight || '400', n.styles.fontStyle === 'italic').catch(() => null);
      if (!r) continue;
      n.styles.fontFamily = r.fontFamily;
      n.styles.fontWeight = r.fontWeight;
      if (r.fontVariationSettings) n.styles.fontVariationSettings = r.fontVariationSettings;
      else if (/^"wght" /.test(n.styles.fontVariationSettings || '')) delete n.styles.fontVariationSettings;
    }
  }

  // Selection, page and agent markers never sync and need not reach disk at once, and a large file's
  // copy, comparison and save would otherwise run on every click.
  function persistLater(id) {
    if (lazySaves.has(id)) return;
    const timer = setTimeout(() => {
      lazySaves.delete(id);
      serial(async () => { const file = files.get(id); if (file) await persist(file).catch(() => {}); });
    }, 1000);
    timer.unref?.();
    lazySaves.set(id, timer);
  }
  async function saveLazy() {
    for (const [id, timer] of [...lazySaves]) {
      clearTimeout(timer); lazySaves.delete(id);
      const file = files.get(id);
      if (file) await persist(file).catch(() => {});
    }
  }
  function setMeta(fileId, patch) {
    return serial(async () => {
      const file = getFile(fileId);
      const keys = Object.keys(patch);
      if (keys.every(k => LOCAL_META.has(k))) {
        Object.assign(file, patch);
        persistLater(file.id);
        events.emit('change', { fileId: file.id, op: 'meta', source: 'ui', transient: true, keys, patch: null });
        return;
      }
      const before = clone(file);
      Object.assign(file, patch);
      await persist(file);
      events.emit('change', { fileId: file.id, op: 'meta', source: 'ui', transient: true, keys, patch: diff(before, file) });
    });
  }

  function undo(fileId, redo = false) {
    return serial(async () => {
      const file = getFile(fileId);
      const h = historyOf(file.id);
      const from = redo ? h.future : h.past, to = redo ? h.past : h.future;
      if (!from.length) throw Error(`Nothing to ${redo ? 'redo' : 'undo'}`);
      const entry = from[from.length - 1];
      const { draft: restored, boards } = patched(file, [redo ? entry.redo : entry.undo]);
      restored.revision = file.revision + 1;
      restored.updatedAt = new Date().toISOString();
      repairMeta(restored);
      keep(restored);
      await persist(restored);
      from.pop(); to.push(entry);
      const [before, after] = (boards && changedViews(file, restored, boards)) || [file, restored];
      events.emit('change', { fileId: file.id, op: redo ? 'redo' : 'undo', source: 'ui', patch: diff(before, after) });
      return { revision: restored.revision };
    });
  }

  function createFile(name, cloneFrom) {
    return serial(async () => {
      let file;
      if (cloneFrom) { file = clone(getFile(cloneFrom)); file.id = newFile().id; file.name = name || `${file.name} copy`; file.revision = 0; file.working = []; file.selection = []; }
      else file = newFile(name || 'Untitled');
      keep(file);
      await persist(file);
      focusTab(file.id);
      await saveIndex();
      events.emit('files', {});
      events.emit('change', { fileId: file.id, op: 'create', source: 'ui', patch: null });
      return file;
    });
  }

  // A draft with the patches applied, copying only the boards they reference when possible.
  function patched(file, patches) {
    const boards = boardsReferenced(file, patches);
    try {
      const draft = draftOf(file, boards);
      for (const p of patches) applyPatch(draft, p, { origin });
      return { draft, boards };
    } catch (error) {
      if (!isFrozenWrite(error)) throw error;
      const draft = clone(file);
      for (const p of patches) applyPatch(draft, p, { origin });
      return { draft, boards: null };
    }
  }

  function repairMeta(file) {
    file.selection = (file.selection || []).filter(id => locate(file, id));
    if (!file.pages.some(p => p.id === file.activePageId)) file.activePageId = file.pages[0]?.id || null;
  }

  // Several patches share one copy, one save and one change event.
  function applyRemote(fileId, patch) {
    return serial(async () => {
      const file = getFile(fileId);
      const patches = Array.isArray(patch) ? patch : [patch];
      const { draft } = patched(file, patches);
      draft.revision = file.revision + 1;
      draft.updatedAt = new Date().toISOString();
      repairMeta(draft);
      await persist(draft);
      keep(draft);
      events.emit('change', { fileId: file.id, op: 'patch', source: 'remote', patch: patches.length === 1 ? patches[0] : null, patches });
      return draft;
    });
  }

  function putFile(file) {
    return serial(async () => {
      const draft = clone(file);
      repairMeta(draft);
      await persist(draft);
      keep(draft);
      history.delete(draft.id);
      events.emit('files', {});
      events.emit('change', { fileId: draft.id, op: 'put', source: 'remote', patch: null });
      return draft;
    });
  }

  function removeFile(id, { trash = false, expectedRevision } = {}) {
    return serial(async () => {
      const file = getFile(id);
      // Sync retires a starter only if no edit landed while this removal was queued.
      if (expectedRevision !== undefined && file.revision !== expectedRevision) return false;
      const name = fileNames.get(file.id) || diskName(file);
      if (trash) {
        const dir = path.join(paths.system, 'trash');
        await fs.mkdir(dir, { recursive: true });
        await fs.rename(path.join(filesDir, name), path.join(dir, `${Date.now()}-${name}`));
      } else await fs.rm(path.join(filesDir, name), { force: true });
      clearTimeout(lazySaves.get(file.id)); lazySaves.delete(file.id);
      files.delete(file.id); summaries.delete(file.id); used.delete(file.id); stamps.delete(file.id); saveSummariesSoon();
      history.delete(file.id); fileNames.delete(file.id);
      persistenceErrors.delete(`file:${file.id}`);
      removeTab(file.id);
      pinnedFileIds = pinnedFileIds.filter(id => id !== file.id);
      // There is always a file to show: deleting the last one leaves a fresh, empty starter.
      let starter = null;
      if (!summaries.size) { starter = newFile('Untitled'); keep(starter); await persist(starter); focusTab(starter.id); }
      await saveIndex();
      events.emit('files', {});
      events.emit('change', { fileId: file.id, op: 'delete', source: trash ? 'remote' : 'ui', patch: null });
      // A starter isn't shared until it's edited (sync holds it back).
      if (starter) events.emit('change', { fileId: starter.id, op: 'starter', source: 'ui', patch: null });
    });
  }
  const deleteFile = id => removeFile(id);


  function focusTab(id) {
    if (!openTabs.includes(id)) openTabs.splice(activeFileId ? openTabs.indexOf(activeFileId) + 1 : openTabs.length, 0, id);
    activeFileId = id;
  }
  function removeTab(id) {
    const i = openTabs.indexOf(id);
    if (i < 0) return;
    openTabs.splice(i, 1);
    if (activeFileId === id) activeFileId = openTabs[i] || openTabs[i - 1] || null;
  }
  function open(id) { return serial(async () => { if (!summaries.has(id)) getFile(id); focusTab(id); await saveIndex(); events.emit('files', {}); }); }
  function openReference(reference, pageId) {
    return serial(async () => {
      const target = parseReference(reference);
      const file = getFile(target.fileId);
      const found = target.nodeIds.map(id => {
        const node = locate(file, id);
        if (!node) throw Error(`Linked layer not found: ${id}. It may have been deleted. Copy a new link from Sheet.`);
        return node;
      });
      const pages = new Set(found.map(f => f.page.id));
      if (pages.size > 1) throw Error('Linked layers are now on different pages. Copy a new link for each page.');
      // Validate the entire target before changing the open file, page or selection.
      const page = pageOf(file, pageId || found[0]?.page.id || target.pageId);
      if (found.some(f => f.page.id !== page.id)) throw Error('Linked layers do not belong to the requested page.');
      const before = clone(file);
      file.activePageId = page.id;
      if (target.nodeIds.length || before.activePageId !== page.id) file.selection = target.nodeIds;
      await persist(file);
      focusTab(file.id);
      await saveIndex();
      events.emit('change', { fileId: file.id, op: 'meta', source: 'ui', transient: true, patch: diff(before, file) });
      events.emit('files', {});
      return { fileId: file.id, pageId: page.id, nodeIds: target.nodeIds };
    });
  }
  function closeTab(id = activeFileId) { return serial(async () => { removeTab(id); await saveIndex(); events.emit('files', {}); }); }
  function showFiles() { return serial(async () => { activeFileId = null; await saveIndex(); events.emit('files', {}); }); }
  function reorderTabs(ids) {
    return serial(async () => {
      if (!Array.isArray(ids) || ids.length !== openTabs.length || new Set(ids).size !== ids.length || ids.some(id => !openTabs.includes(id))) throw Error('Expected every open tab exactly once');
      openTabs = [...ids];
      await saveIndex(); events.emit('files', {});
    });
  }

  // Pins are this machine's Dashboard shortcuts, kept in the order they were pinned; teammates keep their own.
  function setPinned(id, pinned) {
    return serial(async () => {
      if (!summaries.has(id)) getFile(id);
      if (typeof pinned !== 'boolean') throw Error('Expected pinned to be true or false');
      if (pinned === pinnedFileIds.includes(id)) return;
      pinnedFileIds = pinned ? [...pinnedFileIds, id] : pinnedFileIds.filter(other => other !== id);
      await saveIndex(); events.emit('files', {});
    });
  }

  function log(entry) {
    activity.unshift({ ...entry, time: new Date().toISOString() });
    activity.length = Math.min(activity.length, 60);
    events.emit('activity', entry);
  }

  return {
    events, parse, apply, applyRemote, putFile, removeFile, assets, undo, setMeta, createFile, deleteFile, open, openReference, closeTab, reorderTabs, showFiles, setPinned, log, getFile,
    has: id => summaries.has(id),
    summary: id => { if (!summaries.has(id)) throw Error(`File not found: ${id}`); return summaryOf(id); },
    trim: () => serial(trim),
    get loaded() { return [...files.keys()]; },
    // The serial queue recovers from individual errors so editing can continue.
    // A shutdown barrier must also remember failures: memory may hold changes
    // that a failed save never wrote. Only a successful normal save clears it.
    flush: () => serial(async () => {
      await saveLazy();
      await saveSummaries();
      if (persistenceErrors.size) throw Error('Some changes could not be saved. Check available disk space and folder access, then save the affected design again before reloading.');
    }),
    get openTabs() { return [...openTabs]; },
    get pinnedFileIds() { return [...pinnedFileIds]; },
    get activeFileId() { return activeFileId; },
    list: () => [...summaries.keys()].map(summaryOf).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(({ preview, ...f }) => ({ ...f, isOpen: f.id === activeFileId })),
    activity: () => activity,
    canUndo: id => ({ undo: !!historyOf(id).past.length, redo: !!historyOf(id).future.length }),
    isMutation: op => MUTATIONS.has(op),
  };
}
