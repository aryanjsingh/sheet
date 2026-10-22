// Sheet server: the editor, its live-update stream, and the MCP endpoint agents connect to.
import http from 'node:http';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createWorkspace } from './workspace.mjs';
import { createFonts } from './fonts.mjs';
import { createBrowser } from './browser.mjs';
import { createFilePreviews } from './file-previews.mjs';
import { createUpdates } from './updates.mjs';
import { createPresentations } from './presentations.mjs';
import { TOOLS, createToolHandlers } from './tools.mjs';
import { SERVER_INSTRUCTIONS } from './guide.mjs';
import { createSync, readCloudConfig } from './sync.mjs';
import { find, setSite, newFile } from '../core/document.mjs';
import { PROJECT_ROOT, sheetPaths, prepareDataDir } from './paths.mjs';

const { version, repository } = JSON.parse(await fs.readFile(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));

// Start Sheet: the editor, its live-update stream and the MCP endpoint, all on one local port.
// Returns { origin, paths, stop, prepareReload, cancelReload }. Used by `npm start`
// (below) and by the desktop app. Reload control stays in-process, never on HTTP.
// The packaged desktop app passes `installUpdate({ archive, version, workDir })`, which
// replaces the app and restarts it; other copies can check for updates but not install them.
export async function startSheet({ port = Number(process.env.PORT || 4317), dataDir, installUpdate = null } = {}) {
  const root = PROJECT_ROOT;
  const origin = `http://127.0.0.1:${port}`;
  const paths = sheetPaths(dataDir);
  await prepareDataDir(paths);
  const tokenPath = path.join(paths.system, 'token');
  let token;
  try { token = (await fs.readFile(tokenPath, 'utf8')).trim(); } catch { token = randomBytes(24).toString('hex'); await fs.writeFile(tokenPath, token, { mode: 0o600 }); }

  const config = await readCloudConfig(paths);
  setSite(config?.site || '0');
  const fonts = createFonts(path.join(paths.system, 'cache'));
  const browser = createBrowser(fonts);
  const ws = await createWorkspace(paths, { origin, oklab: keys => browser.oklab(keys), resolveFont: (family, weight, italic) => fonts.resolve(family, weight, italic) });
  const sync = await createSync({ ws, paths, config, origin });
  const presentations = createPresentations({ ws, browser, paths });
  const previews = createFilePreviews({ ws, fonts, browser, origin, cacheDir: path.join(paths.system, 'cache', 'file-previews') });
  const updates = createUpdates({ version, repository: process.env.SHEET_UPDATE_REPOSITORY || repository });
  let installing = false;
  const { handlers, exportBytes } = createToolHandlers({ ws, browser, fonts, origin, exportsDir: paths.exports });
  // The MCP SDK and argument validators cost about 12 MB and 130 ms; load them when first needed.
  let sdk = null;
  const loadSDK = () => sdk ||= Promise.all([
    import('@modelcontextprotocol/sdk/server/index.js'), import('@modelcontextprotocol/sdk/server/streamableHttp.js'),
    import('@modelcontextprotocol/sdk/types.js'), import('@modelcontextprotocol/sdk/validation/ajv-provider.js'),
  ]).then(([{ Server }, { StreamableHTTPServerTransport }, { CallToolRequestSchema, ListToolsRequestSchema }, { AjvJsonSchemaValidator }]) =>
    ({ Server, StreamableHTTPServerTransport, CallToolRequestSchema, ListToolsRequestSchema, validator: new AjvJsonSchemaValidator() }));
  const validators = new Map();
  async function validatorFor(name, schema) {
    if (!schema) return null;
    if (!validators.has(name)) validators.set(name, (await loadSDK()).validator.getValidator(schema));
    return validators.get(name);
  }
  fonts.google().catch(() => {}); // warm the font catalog

  // ---- tool calls (MCP and the editor share this path) ----
  async function callTool(name, args = {}, source = 'agent') {
    const handler = handlers[name];
    if (!handler) throw Error(`Unknown tool: ${name}`);
    // Leaving out fileId means the file the user has open (the schema lists it as required).
    const schema = TOOLS.find(t => t.name === name)?.inputSchema;
    if (schema?.properties?.fileId && !args.fileId && name !== 'open_file') args = { ...args, fileId: ws.activeFileId };
    if (schema && !schema.properties?.fileId && 'fileId' in args) { const { fileId, ...rest } = args; args = rest; } // tolerate a habitual fileId
    const check = (await validatorFor(name, schema))?.(args);
    if (check && !check.valid) throw Error(`Invalid arguments for ${name}: ${check.errorMessage}`);
    const start = performance.now();
    try {
      const content = await handler(args, { source });
      if (source === 'agent') ws.log({ name, source, ms: Math.round(performance.now() - start) });
      return { content };
    } catch (e) {
      if (source === 'agent') ws.log({ name, source, ms: Math.round(performance.now() - start), error: e.message });
      throw e;
    }
  }

  // Editor-only operations (not exposed to agents).
  const UI_OPS = new Set(['add_fonts', 'create_page', 'rename_pages', 'delete_page', 'set_page_background', 'create_artboard', 'write_html', 'update_styles', 'remove_styles', 'set_text_content', 'rename_nodes', 'delete_nodes', 'duplicate_nodes', 'move_nodes', 'create_tokens', 'set_tokens', 'add_comment', 'reply_comment', 'set_comment_thread_status', 'set_node_flags', 'group_nodes', 'ungroup_nodes', 'rename_file', 'set_exports', 'replace_color', 'import_tree']);
  async function callUI(op, args) {
    const fileId = args.fileId || ws.activeFileId;
    if (UI_OPS.has(op)) return ws.apply(fileId, op, args, { source: 'ui' });
    switch (op) {
      case 'undo': return ws.undo(fileId);
      case 'redo': return ws.undo(fileId, true);
      case 'select': return ws.setMeta(fileId, { selection: args.nodeIds || [] });
      case 'set_active_page': return ws.setMeta(fileId, { activePageId: args.pageId, selection: [] });
      case 'close_tab': return ws.closeTab(args.fileId);
      case 'reorder_tabs': return ws.reorderTabs(args.openTabs);
      case 'show_files': return ws.showFiles();
      case 'set_pinned': return ws.setPinned(args.fileId, args.pinned);
      case 'open_file': return ws.open(args.fileId);
      case 'open_reference': return ws.openReference(args.reference);
      case 'create_file': return ws.createFile(args.name, args.cloneFileId);
      case 'delete_file': return ws.deleteFile(args.fileId);
      case 'finish_working': return ws.setMeta(fileId, { working: [] });
      case 'fonts': return fonts.list(args.query || '', args.limit || 40);
      case 'font_info': return fonts.info(args.familyNames);
      default: throw Error(`Unknown editor operation: ${op}`);
    }
  }

  // ---- MCP over streamable HTTP (stateless: one server per request) ----
  function mcpServer({ Server, CallToolRequestSchema, ListToolsRequestSchema }) {
    const server = new Server({ name: 'sheet', version }, { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
    server.setRequestHandler(CallToolRequestSchema, async req => {
      try { return await callTool(req.params.name, req.params.arguments || {}, 'agent'); }
      catch (e) { return { isError: true, content: [{ type: 'text', text: e.message }] }; }
    });
    return server;
  }

  // ---- HTTP ----
  // Editors that opt in receive the edits since the revision they hold instead of the whole file;
  // on a large file, serializing and parsing it costs far more than the edit itself.
  // known: the copy this stream last delivered; cached: other files that editor keeps, so switching
  // tabs back to one costs only the edits made since.
  const clients = new Map(); // SSE response → { id, deltas, known: { fileId, revision }, cached: [{ fileId, revision }] }
  const journal = new Map(); // fileId → recent [{ revision, patches }], consecutive revisions, oldest first
  const JOURNAL_LIMIT = 200;
  const LOCAL_FIELDS = ['selection', 'activePageId', 'updatedAt', 'nextId', 'working', 'createdAt', 'source'];
  function record(e) {
    if (e.op === 'meta' || e.op === 'starter') return;
    if (['put', 'create', 'delete'].includes(e.op)) { journal.delete(e.fileId); return; }
    let file;
    try { file = ws.getFile(e.fileId); } catch { return; }
    if (file.id !== e.fileId) return;
    const entries = journal.get(e.fileId) || [];
    if (entries.length && entries.at(-1).revision !== file.revision - 1) entries.length = 0;
    entries.push({ revision: file.revision, patches: e.patches || (e.patch ? [e.patch] : []) });
    if (entries.length > JOURNAL_LIMIT) entries.splice(0, entries.length - JOURNAL_LIMIT);
    journal.set(e.fileId, entries);
  }
  let idleFile;
  function snapshot(held = null) {
    // Keep a document for the idle renderer while the Files view covers it.
    const id = ws.activeFileId || ws.list()[0]?.id;
    const file = id ? ws.getFile(id) : (idleFile ||= newFile('Untitled'));
    const known = [].concat(held || []).find(k => k?.fileId === file.id);
    const rest = { activeFileId: ws.activeFileId, openTabs: ws.openTabs, pinnedFileIds: ws.pinnedFileIds, files: ws.list(), history: id ? ws.canUndo(file.id) : { undo: false, redo: false }, activity: ws.activity().slice(0, 30) };
    if (id && known?.fileId === file.id && Number.isInteger(known.revision)) {
      const meta = Object.fromEntries(LOCAL_FIELDS.filter(k => k in file).map(k => [k, file[k]]));
      if (known.revision === file.revision) return { ...rest, delta: { fileId: file.id, from: known.revision, revision: file.revision, entries: [], meta } };
      // The journal can trail the file by an edit that is still being saved; send what is recorded.
      const entries = (journal.get(file.id) || []).filter(e => e.revision > known.revision);
      if (entries.length && entries[0].revision === known.revision + 1) return { ...rest, delta: { fileId: file.id, from: known.revision, revision: entries.at(-1).revision, entries, meta } };
    }
    return { file, ...rest };
  }
  const holds = state => state.delta ? { fileId: state.delta.fileId, revision: state.delta.revision } : { fileId: state.file.id, revision: state.file.revision };
  let pending = null;
  function broadcast() {
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      let full = null;
      for (const [res, client] of clients) {
        const state = client.deltas ? snapshot([client.known, ...client.cached]) : null;
        if (state) { client.known = holds(state); res.write(`data: ${JSON.stringify(state)}\n\n`); continue; }
        full ||= `data: ${JSON.stringify(snapshot())}\n\n`;
        res.write(full);
      }
    }, 16);
  }
  ws.events.on('change', e => {
    record(e);
    // The editor that changed the selection already shows it.
    if (!(e.op === 'meta' && e.keys?.every(k => k === 'selection'))) broadcast();
  });
  ws.events.on('files', broadcast);
  ws.events.on('activity', broadcast);
  const named = (name, data) => { for (const res of clients.keys()) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`); };  sync.events.on('team', data => named('team', data));
  sync.events.on('presence', data => named('presence', data));

  const TYPES = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
  const sendJSON = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
  async function body(req, limit = 12_000_000) {
    let size = 0; const chunks = [];
    for await (const c of req) { size += c.length; if (size > limit) throw Object.assign(Error('Request too large'), { status: 413 }); chunks.push(c); }
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  }

  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const allowedOrigins = new Set([origin, `http://localhost:${port}`]);
  const activeRequests = new Map();
  let acceptingWork = true, reloadPreparation = null;

  const server = http.createServer(async (req, res) => {
    // DNS-rebinding and cross-site protection: only this machine's editor may talk to Sheet.
    const url = new URL(req.url, origin);
    // Hosted assets are public by unguessable URL; fonts load cross-origin, so they skip the origin check.
    const publicAsset = req.method === 'GET' && url.pathname.startsWith('/file-assets/');
    if (!allowedHosts.has(req.headers.host) || (req.headers.origin && !allowedOrigins.has(req.headers.origin) && !publicAsset)) { res.writeHead(403); res.end('Forbidden'); return; }
    // Track handlers, not sockets: disconnected callers may still have a write
    // running. SSE and assets remain available while an accepted render finishes.
    const work = url.pathname === '/mcp' || (url.pathname.startsWith('/api/') && !['/api/bootstrap', '/api/events', '/api/health', '/api/fonts.css'].includes(url.pathname));
    let complete;
    if (work) {
      if (!acceptingWork) {
        res.setHeader('Retry-After', '1');
        sendJSON(res, 503, { error: 'Sheet is reloading. Please try again in a moment.' });
        return;
      }
      const pendingRequest = new Promise(resolve => { complete = () => { activeRequests.delete(pendingRequest); resolve(); }; });
      activeRequests.set(pendingRequest, { pathname: url.pathname, method: req.method });
    }
    try {
      if (url.pathname === '/mcp') {
        if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return; }
        const loaded = await loadSDK();
        const transport = new loaded.StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        const server = mcpServer(loaded);
        res.on('close', () => { transport.close(); server.close(); });
        await server.connect(transport);
        await transport.handleRequest(req, res, await body(req));
        return;
      }
      if (url.pathname === '/api/bootstrap') { sendJSON(res, 200, { token, origin, root, tools: TOOLS.map(t => t.name), ...snapshot() }); return; }
      if (url.pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        const deltas = url.searchParams.has('deltas'), revision = Number(url.searchParams.get('revision'));
        const state = snapshot(deltas && url.searchParams.get('file') && Number.isInteger(revision) ? { fileId: url.searchParams.get('file'), revision } : null);
        res.write(`data: ${JSON.stringify(state)}\n\n`);
        res.write(`event: team\ndata: ${JSON.stringify(sync.team())}\n\n`);
        clients.set(res, { id: url.searchParams.get('client'), deltas, known: holds(state), cached: [] }); req.on('close', () => clients.delete(res));
        return;
      }
      const asset = url.pathname.match(/^\/file-assets\/([^/]+)\/([^/]+)$/);
      if (asset && req.method === 'GET') {
        const found = await ws.assets.read(asset[1], asset[2]) || await sync.fetchAsset(asset[1], asset[2]);
        if (!found) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': found.type, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': '*', ...(found.type === 'image/svg+xml' ? { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" } : {}) });
        res.end(found.bytes); return;
      }
      if (url.pathname === '/api/health') { sendJSON(res, 200, { app: 'sheet', origin, data: paths.root, pid: process.pid }); return; }
    if (url.pathname === '/api/fonts.css') { const css = await fonts.css(url.searchParams.getAll('family')); res.writeHead(200, { 'Content-Type': 'text/css', 'Cache-Control': 'max-age=3600' }); res.end(css); return; }
      if (url.pathname.startsWith('/api/')) {
        if (req.headers.authorization !== `Bearer ${token}`) { sendJSON(res, 401, { error: 'Unauthorized' }); return; }
        if (url.pathname === '/api/presentations/progress' && req.method === 'GET') { sendJSON(res, 200, { publishing: presentations.progress(url.searchParams.get('fileId')) }); return; }
        if (url.pathname === '/api/presentations' && req.method === 'GET') { sendJSON(res, 200, await presentations.list(url.searchParams.get('fileId'))); return; }
        if (url.pathname === '/api/presentations' && req.method === 'POST') { sendJSON(res, 201, await presentations.create(await body(req, 24_000))); return; }
        const presentation = /^\/api\/presentations\/([A-Za-z0-9_-]{43})$/.exec(url.pathname);
        if (presentation && req.method === 'DELETE') { sendJSON(res, 200, await presentations.revoke(presentation[1])); return; }
        if (url.pathname === '/api/file-preview') {
          if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET' }); res.end(); return; }
          const { bytes, degraded } = await previews.get(url.searchParams.get('fileId'));
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
            ...(degraded ? { 'X-Sheet-Preview-Degraded': '1' } : {}) });
          res.end(bytes); return;
        }
        if (url.pathname === '/api/updates' || url.pathname === '/api/updates/check') {
          const method = url.pathname.endsWith('/check') ? 'POST' : 'GET';
          if (req.method !== method) { res.writeHead(405, { Allow: method }); res.end(); return; }
          sendJSON(res, 200, { ...await updates.check({ force: method === 'POST' }), installable: !!installUpdate }); return;
        }
        if (url.pathname === '/api/updates/install') {
          if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return; }
          if (!installUpdate) { sendJSON(res, 409, { error: 'This copy of Sheet runs from a project checkout. Update it with git pull, or install the desktop app.' }); return; }
          if (installing) { sendJSON(res, 409, { error: 'An update is already being installed.' }); return; }
          installing = true;
          const controller = new AbortController();
          const cancel = () => { if (!res.writableFinished) controller.abort(); };
          res.once('close', cancel);
          const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-update-'));
          try {
            const download = await updates.download({ signal: controller.signal });
            const archive = path.join(workDir, download.filename);
            // The download stream fails before its last chunk unless size and checksum match.
            await pipeline(Readable.fromWeb(download.stream), createWriteStream(archive, { mode: 0o600 }));
            await installUpdate({ archive, version: download.version, workDir });
            sendJSON(res, 200, { status: 'restarting', version: download.version });
          } catch (e) {
            await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
            throw e;
          } finally { installing = false; res.removeListener('close', cancel); }
          return;
        }
        if (url.pathname === '/api/team' && req.method === 'GET') { sendJSON(res, 200, sync.team()); return; }
        if (url.pathname === '/api/team' && req.method === 'POST') { sendJSON(res, 200, await sync.configure(await body(req))); return; }
        if (url.pathname === '/api/team/leave' && req.method === 'POST') { sendJSON(res, 200, await sync.leave()); return; }
        if (url.pathname === '/api/presence' && req.method === 'POST') { sync.sendPresence(await body(req)); sendJSON(res, 200, { ok: true }); return; }
        // Mutations answer with the new snapshot so the editor can select what it just created.
        if (url.pathname === '/api/ui' && req.method === 'POST') {
          const { op, args, known, client: clientId } = await body(req);
          const held = [].concat(known || []).filter(k => typeof k?.fileId === 'string' && Number.isInteger(k.revision)).slice(0, 16);
          const stream = clientId && [...clients.values()].find(c => c.id === clientId);
          if (stream) stream.cached = held;
          const result = await callUI(op, args || {}) ?? null;
          sendJSON(res, 200, { result, snapshot: op === 'select' ? null : snapshot(held) });
          return;
        }
        if (url.pathname === '/api/tool' && req.method === 'POST') { const { name, args } = await body(req); sendJSON(res, 200, await callTool(name, args || {}, 'ui')); return; }
        if (url.pathname === '/api/export') {
          const file = ws.getFile(url.searchParams.get('fileId'));
          const { node } = find(file, url.searchParams.get('nodeId'));
          const format = url.searchParams.get('format') || 'png';
          const seconds = Math.min(300, Math.max(1, +url.searchParams.get('seconds') || 10));
          const bytes = await exportBytes(file, node, { format, scale: url.searchParams.get('scale') || '1x', durationSeconds: seconds });
          res.writeHead(200, { 'Content-Type': { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', avif: 'image/avif', pdf: 'application/pdf', svg: 'image/svg+xml', mp4: 'video/mp4', webm: 'video/webm' }[format] || 'application/octet-stream', 'Content-Disposition': `attachment; filename="${encodeURIComponent(node.name)}.${format}"` });
          res.end(bytes); return;
        }
        sendJSON(res, 404, { error: 'Not found' }); return;
      }
      // Static: the editor UI and the shared core modules it imports.
      const [base, rel] = url.pathname.startsWith('/core/') ? [path.join(root, 'src/core'), url.pathname.slice(6)] : [path.join(root, 'public'), url.pathname === '/' ? 'index.html' : url.pathname.slice(1)];
      const file = path.resolve(base, decodeURIComponent(rel));
      if (!file.startsWith(base + path.sep)) { res.writeHead(403); res.end(); return; }
      const data = await fs.readFile(file);
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
      res.end(data);
    } catch (e) {
      if (res.headersSent) { res.end(); return; }
      sendJSON(res, e.status || (e.code === 'ENOENT' ? 404 : 400), { error: e.message });
    } finally { complete?.(); }
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', e => reject(e.code === 'EADDRINUSE' ? Object.assign(Error(`Port ${port} is already in use`), { code: 'EADDRINUSE' }) : e));
      server.listen(port, '127.0.0.1', resolve);
    });
  } catch (e) { await sync.stop(); await previews.close(); await browser.close(); throw e; }
  const heartbeat = setInterval(() => { for (const c of clients.keys()) c.write(': ping\n\n'); }, 25000);
  let stopping = null;
  function cancelReload() {
    if (!stopping) acceptingWork = true;
  }
  function prepareReload({ timeoutMs = 15_000 } = {}) {
    if (stopping) return Promise.reject(Error('Sheet is already closing.'));
    if (reloadPreparation) return reloadPreparation;
    const accepted = [...activeRequests.values()];
    if (installing || accepted.some(request => request.pathname === '/api/updates/install' && request.method === 'POST')) return Promise.reject(Error('Wait for the update installation to finish before reloading.'));
    if (presentations.isPublishing || accepted.some(request => request.pathname === '/api/presentations' && request.method === 'POST')) return Promise.reject(Error('Wait for the presentation link to finish preparing before reloading.'));
    // Set the gate synchronously before awaiting any accepted operation.
    acceptingWork = false;
    let timeout;
    const drain = (async () => {
      await Promise.all([...activeRequests.keys()]);
      await ws.flush();
    })();
    reloadPreparation = Promise.race([
      drain,
      new Promise((_, reject) => { timeout = setTimeout(() => reject(Error('Sheet is still finishing work. Nothing was interrupted. Try reloading again shortly.')), timeoutMs); }),
    ]).catch(error => { cancelReload(); throw error; }).finally(() => {
      clearTimeout(timeout);
      reloadPreparation = null;
    });
    return reloadPreparation;
  }
  async function stop() {
    if (stopping) return stopping;
    let syncPaused = false, closing = false;
    stopping = (async () => {
      acceptingWork = false;
      await Promise.allSettled([...activeRequests.keys()]);
      await ws.flush();
      syncPaused = true;
      await sync.stop();
      // An already queued sync message may have saved a remote change while it
      // was shutting down. Keep the workspace alive until that write is done.
      await ws.flush();
      closing = true;
      clearInterval(heartbeat);
      if (pending) clearTimeout(pending);
      for (const c of clients.keys()) c.end();
      clients.clear();
      await previews.close();
      await browser.close();
      await new Promise(r => { server.close(r); server.closeAllConnections?.(); setTimeout(r, 1500).unref(); });
    })().catch(async error => {
      // Before any resource is closed, a save failure is fully recoverable.
      // Restore sync if its final queued save failed; only browser/resource
      // cleanup is irreversible. Never advertise a partially closed server.
      if (!closing) {
        if (syncPaused) await sync.resume();
        stopping = null;
        acceptingWork = true;
      }
      throw error;
    });
    return stopping;
  }
  return { origin, paths, stop, prepareReload, cancelReload };
}

// `node src/server/main.mjs` / `npm start`: run until Ctrl-C.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sheet = await startSheet().catch(e => { console.error(e.message); process.exit(1); });
  console.log(`Sheet is running at ${sheet.origin}`);
  console.log(`Your files: ${sheet.paths.root}`);
  console.log(`Connect an agent:  claude mcp add --transport http sheet ${sheet.origin}/mcp`);
  const quit = () => sheet.stop().then(() => process.exit(0));
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
}
