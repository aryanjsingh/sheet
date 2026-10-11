// MCP tools: definitions and handlers. Handlers run inside the Sheet server process.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { find, locate, pageOf, walk, component, summary, container } from '../core/document.mjs';
import { fontStack, normalizeStyles, displayFamily } from '../core/css.mjs';
import { toJSX } from '../core/jsx.mjs';
import { tokenCSS, familiesIn } from '../core/render.mjs';
import { GUIDES } from './guide.mjs';
import { safeFileName } from './paths.mjs';
import { pngToAvif, encodeVideo } from './media.mjs';

import SCHEMAS from './tool-schemas.json' with { type: 'json' };
import { svgInner } from '../core/svg.mjs';
import { selectionLink } from '../core/links.mjs';
import { DESCRIPTIONS } from './tool-descriptions.mjs';

// Tool list: schemas and annotations from tool-schemas.json, descriptions from tool-descriptions.mjs.
export const TOOLS = SCHEMAS.map(t => ({ name: t.name, description: DESCRIPTIONS[t.name], inputSchema: t.inputSchema, annotations: t.annotations }));

// FNV-1a over the token set: the file header's contentHash (empty set → 811c9dc5).
function fnv1a(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
const tokenHash = file => fnv1a(file.tokens.length ? JSON.stringify(file.tokens) : '');
const header = file => ({ type: 'text', text: JSON.stringify({ file: { id: file.id, name: file.name }, contentHash: { tokens: tokenHash(file) } }, null, 2) });
const json = data => ({ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) });
const wildcard = (pattern, value) => new RegExp('^' + String(pattern).split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i').test(String(value));

export function createToolHandlers({ ws, browser, fonts, origin, exportsDir = path.join(os.homedir(), 'Downloads') }) {
  const read = id => ws.getFile(id);

  async function sizes(file, artboardIds) {
    const out = {};
    for (const id of artboardIds) Object.assign(out, await browser.layout(file, id).catch(() => ({})));
    return out;
  }
  async function artboardInfo(file, page) {
    const boxes = await sizes(file, page.children.map(a => a.id));
    return page.children.map(a => ({ id: a.id, name: a.name, childCount: a.children.length, width: boxes[a.id]?.width ?? parseFloat(a.styles.width), height: boxes[a.id]?.height ?? parseFloat(a.styles.height), worldX: parseFloat(a.styles.left) || 0, worldY: parseFloat(a.styles.top) || 0 }));
  }
  async function basicInfo(file, pid) {
    const page = pageOf(file, pid);
    const families = new Set();
    for (const { node } of walk(file)) if (node.styles?.fontFamily && !/var\(/.test(node.styles.fontFamily)) families.add(displayFamily(node.styles.fontFamily));
    return {
      fileName: file.name, pageName: page.name, pageId: page.id, url: `${origin}/?file=${file.id}&page=${page.id}`, rootNodeId: `root_node_${page.id}`,
      nodeCount: [...walk(file)].length + 1, artboardCount: page.children.length, artboards: await artboardInfo(file, page),
      pages: file.pages.map(p => ({ id: p.id, name: p.name, isActive: p.id === file.activePageId })),
      fontFamilies: [...families],
      tokens: { items: file.tokens.map(t => ({ name: t.name, type: t.type, value: t.value })) },
    };
  }

  // Size and position from the rendered layout (world = canvas coordinates).
  async function nodeGeometry(file, found) {
    const { node, parent, artboard } = found;
    const boxes = await browser.layout(file, artboard.id).catch(() => ({}));
    const box = boxes[node.id], pbox = boxes[parent.id];
    const ax = parseFloat(artboard.styles.left) || 0, ay = parseFloat(artboard.styles.top) || 0;
    const r = n => Math.round(n * 100) / 100;
    return {
      id: node.id, name: node.name, component: component(node),
      // A flat SVG element (a horizontal line, say) has no size on that axis.
      width: box && !(node.type === 'svg-element' && !box.width) ? r(box.width) : null, height: box && !(node.type === 'svg-element' && !box.height) ? r(box.height) : null,
      worldX: box ? r(ax + box.x) : null, worldY: box ? r(ay + box.y) : null,
      x: node.type === 'artboard' ? ax : box ? r(box.x - (pbox?.x || 0)) : null, y: node.type === 'artboard' ? ay : box ? r(box.y - (pbox?.y || 0)) : null,
    };
  }
  const parentIdOf = ({ parent, page }) => parent === page ? `root_node_${page.id}` : parent.id;
  const childCount = node => node.children.length;

  const mutation = op => async (a, ctx) => {
    const result = await ws.apply(a.fileId, op, a, ctx);
    return [header(read(a.fileId)), json(result)];
  };

  const handlers = {
    write_html: mutation('write_html'),
    async get_guide(a) {
      const guide = GUIDES[a.topic];
      if (!guide) return [json(`Unknown topic "${a.topic}". Available: ${Object.keys(GUIDES).join(', ')}`)];
      return [json(guide)];
    },
    async get_basic_info(a) { const f = read(a.fileId); return [header(f), json(await basicInfo(f, a.pageId))]; },
    async list_files(a) {
      const all = ws.list(), limit = Math.min(200, a.limit || 50);
      const files = all.slice(0, limit).map(f => ({ id: f.id, name: f.name, updatedAt: Date.parse(f.updatedAt), createdAt: Date.parse(f.createdAt || f.updatedAt), ...(f.isOpen ? { open: true, active: true } : {}) }));
      return [json({ teamId: 'local', teamName: 'This computer', files, count: all.length, ...(all.length > limit ? { truncated: true, truncatedMessage: `Showing first ${limit} of ${all.length} files. Pass a larger limit (up to 200) to see more.` } : {}) })];
    },
    async create_file(a) { const f = await ws.createFile(a.name, a.cloneFileId); return [header(f), json({ fileId: f.id, name: f.name })]; },
    async open_file(a) {
      const target = await ws.openReference(a.fileId, a.pageId);
      const f = read(target.fileId);
      const info = await basicInfo(f);
      if (target.nodeIds.length) {
        info.url = selectionLink(origin, f.id, target.nodeIds);
        info.selectedNodes = target.nodeIds.map(id => {
          const { node, artboard, page } = find(f, id);
          return { id, name: node.name, component: component(node), pageId: page.id, artboardId: artboard.id, artboardName: artboard.name };
        });
      }
      return [header(f), json(info)];
    },
    create_page: mutation('create_page'),
    rename_pages: mutation('rename_pages'),
    create_artboard: mutation('create_artboard'),
    update_styles: mutation('update_styles'),
    set_text_content: mutation('set_text_content'),
    rename_nodes: mutation('rename_nodes'),
    delete_nodes: mutation('delete_nodes'),
    duplicate_nodes: mutation('duplicate_nodes'),
    move_nodes: mutation('move_nodes'),
    create_tokens: mutation('create_tokens'),
    set_tokens: mutation('set_tokens'),
    set_comment_thread_status: mutation('set_comment_thread_status'),
    async get_selection(a) {
      const f = read(a.fileId);
      const selected = [];
      for (const found of f.selection.map(id => locate(f, id)).filter(Boolean)) selected.push({ ...(await nodeGeometry(f, found)), artboardId: found.artboard.id, artboardName: found.artboard.name, parentId: parentIdOf(found), childCount: childCount(found.node) });
      return [header(f), json({ selectedNodes: selected, count: selected.length })];
    },
    async get_node_info(a) {
      const f = read(a.fileId);
      const found = find(f, a.nodeId);
      const { node } = found;
      return [header(f), json({
        ...(await nodeGeometry(f, found)),
        isVisible: !node.hidden && node.styles.display !== 'none', isLocked: !!node.locked, parentId: parentIdOf(found),
        childIds: node.children.map(c => c.id), childCount: childCount(node),
        artboardId: node.type === 'artboard' ? null : found.artboard.id, textContent: node.type === 'text' ? node.text : null,
      })];
    },
    async get_children(a) {
      const f = read(a.fileId);
      // Any layer's children (an SVG's elements included), or a page's artboards.
      const target = locate(f, a.nodeId)?.node || container(f, a.nodeId);
      const children = [];
      for (const c of target.children || []) {
        const g = await nodeGeometry(f, locate(f, c.id));
        children.push({ id: c.id, name: c.name, component: component(c), childCount: childCount(c), worldX: g.worldX, worldY: g.worldY, x: g.x, y: g.y });
      }
      return [header(f), json({ children, count: children.length })];
    },
    async get_tree_summary(a) {
      const f = read(a.fileId);
      const { node, artboard } = find(f, a.nodeId);
      const depth = Math.min(10, a.depth ?? 3);
      return [header(f), json({ summary: summary(node, depth, await browser.layout(f, artboard.id).catch(() => ({}))), nodeId: node.id, depth })];
    },
    async get_computed_styles(a) {
      const f = read(a.fileId);
      const out = {};
      for (const id of a.nodeIds) {
        const { node } = find(f, id);
        const s = { ...node.styles };
        if (s.fontFamily) s.fontFamily = fontStack(s.fontFamily);
        if (node.type === 'text' && !s.whiteSpace) s.whiteSpace = 'pre-wrap';
        if (node.type === 'artboard' && !s.overflow) s.overflow = 'clip';
        // An SVG's size is its width/height attributes unless it was set as a style.
        if (node.type === 'svg' && !node.svg?.styleSize) { delete s.width; delete s.height; }
        if (/^\d+$/.test(s.fontWeight || '')) s.fontWeight = Number(s.fontWeight);
        out[id] = s;
      }
      return [header(f), json({ styles: out })];
    },
    async get_jsx(a) { const f = read(a.fileId); return [header(f), json(toJSX(find(f, a.nodeId).node, { format: a.format || 'tailwind' }))]; },
    async get_screenshot(a) {
      const f = read(a.fileId);
      // JPEG: smaller than PNG for the same view.
      let quality = 90, data = await browser.capture(f, a.nodeId, { scale: a.scale ?? 1, cap: true, type: 'jpg', quality });
      while (data.length > 3_500_000 && quality > 50) data = await browser.capture(f, a.nodeId, { scale: a.scale ?? 1, cap: true, type: 'jpg', quality: quality -= 15 });
      return [header(f), { type: 'image', mimeType: 'image/jpeg', data: data.toString('base64') }];
    },
    async get_fill_image(a) {
      const f = read(a.fileId);
      const { node } = find(f, a.nodeId);
      if (node.type === 'svg') return [header(f), json(`Node "${node.id}" is an SVG, not an image fill. Use get_jsx to read the drawing.`)];
      const url = node.styles.backgroundImage?.match(/url\(\s*['"]?([^'")]+)['"]?\s*\)/)?.[1];
      if (!url) return [header(f), json(`Node "${node.id}" exists but does not have an image fill.`)];
      const image = await browser.imageForAI(url);
      return [header(f), { type: 'image', mimeType: 'image/jpeg', data: image.data }, json({ nodeId: node.id, url, width: image.width, height: image.height, originalWidth: image.originalWidth, originalHeight: image.originalHeight })];
    },
    async get_font_family_info(a) {
      // Errors first for unavailable families, then the styles of each family found.
      const { fontsPerFamily } = await fonts.info(a.familyNames);
      const errors = Object.entries(fontsPerFamily).filter(([, v]) => !v.length).map(([k]) => `Font family "${k}" is not available.`);
      const found = Object.fromEntries(Object.entries(fontsPerFamily).filter(([, v]) => v.length).map(([k, v]) => [k, v.map(({ source, ...f }) => f)]));
      return [json({ ...(errors.length ? { errors } : {}), ...(Object.keys(found).length ? { fontsPerFamily: found } : {}) })];
    },
    async find_nodes(a) {
      const f = read(a.fileId);
      let entries = [...walk(f)];
      if (a.nodeId) { const root = find(f, a.nodeId).node; const ids = new Set(); const v = n => { ids.add(n.id); n.children?.forEach(v); }; v(root); entries = entries.filter(e => ids.has(e.node.id)); }
      else if (a.pageId) entries = entries.filter(e => e.page.id === a.pageId);
      const filters = (a.filters || []).map(x => {
        let value = x.styleValue;
        if (value && /^--/.test(value)) value = `var(${value})`;
        if (value && !/[*]/.test(value) && !/^var\(/.test(value)) { try { value = Object.values(normalizeStyles({ color: value }))[0]; } catch {} }
        return { name: x.styleName, value };
      });
      const tokens = Object.fromEntries(f.tokens.map(t => [`var(${t.name})`, t.value.toUpperCase()]));
      const matches = [];
      for (const { node, page } of entries) {
        if (a.textValue && !(node.type === 'text' && wildcard(a.textValue, node.text))) continue;
        const matched = {};
        let ok = true;
        for (const flt of filters) {
          const hit = Object.entries(node.styles).find(([k, v]) => (!flt.name || wildcard(flt.name, k) || wildcard(flt.name, k.replace(/[A-Z]/g, c => '-' + c.toLowerCase())))
            && (!flt.value || wildcard(flt.value, v) || String(v).toUpperCase() === String(flt.value).toUpperCase() || tokens[v] === String(flt.value).toUpperCase()));
          if (!hit) { ok = false; break; }
          matched[hit[0]] = hit[1];
        }
        if (ok) matches.push({ id: node.id, name: node.name, component: component(node), matched: [...Object.entries(matched).map(([styleName, styleValue]) => ({ styleName, styleValue })), ...(a.textValue ? [{ textValue: node.text }] : [])] });
      }
      return [header(f), json({ nodes: matches.slice(0, 500), count: matches.length })];
    },
    async get_tokens(a) {
      const f = read(a.fileId);
      const items = f.tokens.filter(t => (!a.namePattern || wildcard(a.namePattern, t.name)) && (!a.types?.length || a.types.includes(t.type)));
      if (a.format === 'css') return [header(f), json(tokenCSS(items) || ':root{}')];
      if (a.format === 'tailwind') return [header(f), json(`@theme {\n${items.map(t => `  ${t.name}: ${t.value};`).join('\n')}\n}`)];
      return [header(f), json({ tokens: items.map(t => ({ name: t.name, type: t.type, value: t.value, ...(t.description ? { description: t.description } : {}) })) })];
    },
    async export(a, ctx) {
      const f = read(a.fileId);
      // Saved export presets live on layers (set in the editor's Export section).
      const pg = pageOf(f, a.pageId || f.activePageId);
      const targets = a.nodes === 'nodes-with-exports-only'
        ? Object.fromEntries([...walk(f)].filter(({ node, page }) => node.exports?.length && page === pg).map(({ node }) => [node.id, node.exports]))
        : a.nodes;
      const video = a.type === 'video';
      const exports = [];
      for (const [id, specs] of Object.entries(targets)) {
        const { node } = find(f, id);
        for (const spec of specs.length ? specs : [video ? { format: 'mp4', scale: '1x' } : { format: 'png', scale: '1x' }]) {
          if (video !== ['mp4', 'webm'].includes(spec.format)) throw Error(video ? `Video exports use mp4 or webm, not ${spec.format}` : `${spec.format} is a video format; pass type: "video"`);
          const bytes = await exportBytes(f, node, spec);
          const filePath = await saveDownload(`${node.name}${specs.length > 1 ? ` ${spec.scale}` : ''}.${spec.format}`, bytes);
          exports.push({ nodeId: id, filePath });
        }
      }
      ws.log({ name: 'export', source: ctx?.source || 'agent', detail: `${exports.length} file(s)` });
      return [header(f), json({ exports })];
    },
    async export_combined_pdf(a) {
      const f = read(a.fileId);
      const nodes = a.nodeIds.map(id => find(f, id).node).sort((x, y) => (parseFloat(x.styles.top) || 0) - (parseFloat(y.styles.top) || 0) || (parseFloat(x.styles.left) || 0) - (parseFloat(y.styles.left) || 0));
      const filePath = await saveDownload(`${f.name}.pdf`, await browser.combinedPDF(f, nodes.map(n => n.id)));
      return [header(f), json({ filePath, pageCount: nodes.length })];
    },
    async list_comment_threads(a) {
      const f = read(a.fileId);
      const status = a.status || 'open';
      const me = id => id === 'current-user' ? 'local-user' : id;
      const pageFilter = a.pageId || (a.currentPageOnly ? f.activePageId : null);
      const search = a.search?.toLowerCase();
      let threads = f.comments.filter(c => (status === 'all' || c.status === status)
        && (!pageFilter || c.pageId === pageFilter) && (!a.nodeId || c.nodeId === a.nodeId)
        && (!a.threadAuthorUserId || c.messages[0]?.authorUserId === me(a.threadAuthorUserId))
        && (!a.participantUserId || c.messages.some(m => m.authorUserId === me(a.participantUserId)))
        && (!search || (a.searchScope === 'first-message' ? c.messages.slice(0, 1) : c.messages).some(m => m.text.toLowerCase().includes(search) || m.author.toLowerCase().includes(search))));
      const field = a.sortField || 'page', dir = a.sortDirection === 'desc' ? -1 : 1;
      const pageIndex = c => f.pages.findIndex(p => p.id === c.pageId);
      threads.sort((x, y) => dir * (field === 'page' ? pageIndex(x) - pageIndex(y) || x.createdAt.localeCompare(y.createdAt) : String(x[field]).localeCompare(String(y[field]))));
      const offset = a.offset || 0, count = threads.length;
      const preview = a.previewLength ?? 240;
      return [header(f), json({ commentThreads: threads.slice(offset, offset + (a.limit || 50)).map(c => ({
        commentThreadId: c.id, status: c.status, pageId: c.pageId, nodeId: c.nodeId, nodeName: c.nodeId ? locate(f, c.nodeId)?.node.name ?? null : null,
        authorUserId: c.messages[0].authorUserId, authorName: c.messages[0].author, preview: c.messages[0].text.slice(0, preview),
        replyCount: c.messages.length - 1, createdAt: c.createdAt, updatedAt: c.updatedAt,
      })), count, offset })];
    },
    async get_comment_thread(a) {
      const f = read(a.fileId);
      const thread = f.comments.find(c => c.id === a.commentThreadId);
      if (!thread) throw Error(`Comment thread not found: ${a.commentThreadId}`);
      return [header(f), json({ commentThreadId: thread.id, status: thread.status, pageId: thread.pageId, nodeId: thread.nodeId, nodeName: thread.nodeId ? locate(f, thread.nodeId)?.node.name ?? null : null, createdAt: thread.createdAt, updatedAt: thread.updatedAt, messages: thread.messages.map(m => ({ messageId: m.id, authorUserId: m.authorUserId, authorName: m.author, text: m.text, createdAt: m.createdAt, reactions: [], attachments: [] })) })];
    },
    async list_comment_thread_authors(a) {
      const f = read(a.fileId);
      const authors = new Map();
      for (const c of f.comments) if (!a.pageId || c.pageId === a.pageId) c.messages.forEach((m, i) => {
        const e = authors.get(m.authorUserId) || { userId: m.authorUserId, displayName: m.author, threadCount: 0, messageCount: 0, lastActivityAt: m.createdAt };
        if (i === 0) e.threadCount++;
        e.messageCount++;
        if (m.createdAt > e.lastActivityAt) e.lastActivityAt = m.createdAt;
        authors.set(m.authorUserId, e);
      });
      return [header(f), json({ authors: [...authors.values()], count: authors.size })];
    },
    async finish_working_on_nodes(a) {
      const f = read(a.fileId);
      await ws.setMeta(f.id, { working: a.nodeIds?.length ? f.working.filter(id => !a.nodeIds.includes(id)) : [] });
      return [header(f), json('OK')];
    },
  };

  async function exportBytes(file, node, spec) {
    if (spec.format === 'svg') {
      if (node.type !== 'svg') throw Error('SVG export is only available for SVG layers; use png or pdf for frames');
      return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${parseFloat(node.styles.width) || ''}" height="${parseFloat(node.styles.height) || ''}" ${node.svg.attrs}>${svgInner(node)}</svg>`);
    }
    const { artboard } = find(file, node.id);
    const box = (await browser.layout(file, artboard.id))[node.id];
    const m = String(spec.scale || '1x').match(/^(\d+(?:\.\d+)?)(x|w|h|p)$/);
    if (!m) throw Error(`Invalid scale "${spec.scale}". Use 1x, 2x, 512w, 720h or 1080p.`);
    const v = +m[1];
    const scale = m[2] === 'x' ? v : m[2] === 'w' ? v / box.width : m[2] === 'h' ? v / box.height : v / Math.min(box.width, box.height);
    if (spec.format === 'mp4' || spec.format === 'webm') {
      const background = spec.format === 'mp4' ? find(file, node.id).page.background || '#FFFFFF' : undefined;
      return encodeVideo(browser.frames(file, node.id, { scale, seconds: spec.durationSeconds || 10, fps: 30, background }), { fps: 30, format: spec.format });
    }
    if (spec.format === 'avif') return pngToAvif(await browser.capture(file, node.id, { scale, type: 'png' }));
    return browser.capture(file, node.id, { scale, type: spec.format });
  }

  async function saveDownload(name, bytes) {
    const dir = exportsDir;
    await fs.mkdir(dir, { recursive: true });
    const safe = safeFileName(name);
    const ext = path.extname(safe), base = safe.slice(0, safe.length - ext.length);
    let filePath = path.join(dir, safe), n = 1;
    while (await fs.access(filePath).then(() => true, () => false)) filePath = path.join(dir, `${base} ${++n}${ext}`);
    await fs.writeFile(filePath, bytes);
    return filePath;
  }

  return { handlers, exportBytes };
}
