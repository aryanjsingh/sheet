// The Sheet document model. Every mutation is a pure function on a cloned file, so a failed
// batch never leaves a half-applied change, and every change is undoable.
import { normalizeStyles, finalizeStyles, TEXT_PROPS, INHERITED_TEXT_PROPS } from './css.mjs';
import { importHTML, fixShrink } from './html-import.mjs';
import { PRESENTATION, PAINT_ORDER, paintValue } from './svg.mjs';
import { orderBoard, keepPlaces, placeKey } from './style-order.mjs';

export const clone = x => structuredClone(x);
let site = '0';
export const setSite = code => { site = String(code); };
const randomId = () => Math.random().toString(36).slice(2, 8).toUpperCase() + Date.now().toString(36).slice(-4).toUpperCase();

export function newFile(name = 'Untitled') {
  const file = { id: randomId(), schema: 7, name, pages: [], tokens: [], comments: [], selection: [], working: [], revision: 0, nextId: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  // Keep the first page id without consuming the legacy layer counter.
  const page = { id: `p-${nextId({ nextId: 1 })}`, name: 'Page 1', background: '#1E1E1E', children: [] };
  file.pages.push(page);
  file.activePageId = page.id;
  return file;
}

// Node ids: base-36 counter plus a client suffix ("1-0", "A-0", "1K-0").
export const nextId = file => `${(file.nextId++).toString(36).toUpperCase()}-${site}`;

export function* walk(file) {
  function* visit(node, parent, page, artboard) {
    yield { node, parent, page, artboard };
    for (const child of node.children || []) yield* visit(child, node, page, artboard || node);
  }
  for (const page of file.pages) for (const node of page.children) yield* visit(node, page, page, null);
}
export function locate(file, id) {
  for (const entry of walk(file)) if (entry.node.id === id) return { ...entry, artboard: entry.artboard || entry.node };
  return null;
}
export function find(file, id) {
  const found = locate(file, id);
  if (!found) throw Error(`Node not found: ${id}. Use get_basic_info or get_tree_summary to read current ids.`);
  return found;
}
// The page a Files card shows: the open page if it has visible layers, else the first page that does.
export function previewPage(file) {
  const visible = p => p?.children?.some(n => !n.hidden);
  const active = file.pages.find(p => p.id === file.activePageId);
  return (visible(active) ? active : file.pages.find(visible)) || active || file.pages[0];
}
// What lists and previews need about a file without keeping the whole document in memory.
export function fileSummary(file) {
  const page = previewPage(file);
  return { id: file.id, name: file.name, updatedAt: file.updatedAt, createdAt: file.createdAt || file.updatedAt, pageCount: file.pages.length, activePageId: file.activePageId, revision: file.revision, preview: page ? { id: page.id, background: page.background } : null };
}
export function pageOf(file, id) {
  const page = file.pages.find(p => p.id === (id || file.activePageId));
  if (!page) throw Error(`Page not found: ${id}`);
  return page;
}
// A target that can hold children: a node, a page, or the page root alias.
export function container(file, id) {
  if (id === 'root' || /^root_node_/.test(id)) return pageOf(file, id === 'root' ? undefined : id.replace('root_node_', ''));
  const page = file.pages.find(p => p.id === id);
  if (page) return page;
  const { node } = find(file, id);
  if (node.type === 'text' || node.type === 'svg' || node.type === 'svg-element') throw Error(`${node.type === 'text' ? 'Text' : 'SVG'} layers cannot contain other layers`);
  return node;
}

const COMPONENT = { artboard: 'Frame', frame: 'Frame', rectangle: 'Rectangle', text: 'Text', svg: 'SVG', 'svg-element': 'SVGVisualElement' };
export const component = node => COMPONENT[node.type] || 'Frame';

function defaultArtboardPosition(page, width) {
  if (!page.children.length) return { left: -width / 2, top: -450 };
  const right = Math.max(...page.children.map(a => parseFloat(a.styles.left || 0) + (parseFloat(a.styles.width) || 0)));
  const top = Math.min(...page.children.map(a => parseFloat(a.styles.top || 0)));
  return { left: right + 80, top };
}

// Import HTML for the server (linkedom) or the browser (DOMParser); the caller supplies `parse`.
export function importInto(file, html, targetStyles, parse, warnings = [], assetNames = {}, options = {}) {
  if (typeof html !== 'string' || html.length > 5_000_000) throw Error('HTML must be a string under 5 MB');
  const body = parse(html);
  const nodes = importHTML(body, { newId: () => nextId(file), findNode: id => locate(file, id)?.node, parentStyles: targetStyles, warnings, assetNames, tokenNames: new Set((file.tokens || []).map(t => t.name)), ...options });
  if (!nodes.length) throw Error('No supported elements found in the HTML');
  return nodes;
}

// Position without measuring: known for artboards and for absolutely placed
// layers whose parent position is known; null when it depends on layout.
export function placement(file, node) {
  const none = { worldX: null, worldY: null, x: null, y: null };
  const found = locate(file, node.id);
  if (!found) return none;
  if (node.type === 'artboard') { const x = parseFloat(node.styles.left) || 0, y = parseFloat(node.styles.top) || 0; return { worldX: x, worldY: y, x, y }; }
  const s = node.styles;
  if (s.position !== 'absolute' || s.left === undefined || s.top === undefined || !/px$/.test(s.left) || !/px$/.test(s.top)) return none;
  const p = placement(file, found.parent);
  if (p.worldX === null) return none;
  const x = parseFloat(s.left), y = parseFloat(s.top);
  return { worldX: p.worldX + x, worldY: p.worldY + y, x, y };
}

const summarizeCreated = (file, nodes) => {
  const out = [];
  const visit = n => { out.push({ id: n.id, name: n.name, component: component(n), ...placement(file, n) }); n.children.forEach(visit); };
  nodes.forEach(visit);
  return out;
};

// Set (or with null, remove) one paint attribute of an SVG element; false if the key isn't paint.
function setSvgPaint(node, key, value) {
  const k = key.replace(/[A-Z]/g, c => '-' + c.toLowerCase());
  if (!PRESENTATION.includes(k)) return false;
  const attrs = node.attrs.filter(([a]) => a !== k);
  if (value !== null && value !== undefined) attrs.push([k, paintValue(k, value)]);
  // Paint stays last, in its fixed order.
  node.attrs = [...attrs.filter(([a]) => !PAINT_ORDER.includes(a)), ...PAINT_ORDER.flatMap(p => attrs.filter(([a]) => a === p))];
  return true;
}

export function removeNode(file, id) {
  const found = locate(file, id);
  if (!found) return false;
  found.parent.children.splice(found.parent.children.indexOf(found.node), 1);
  return true;
}

// Apply one named operation. `env` supplies parse() for HTML and the acting source.
export function mutate(file, op, a, env = {}) {
  switch (op) {
    case 'create_page': {
      const n = file.pages.length + 1;
      let id; do { id = `p-${nextId(file)}`; } while (file.pages.some(p => p.id === id));
      const page = { id, name: a.name || `Page ${n}`, background: '#1E1E1E', children: [] };
      file.pages.push(page);
      return { pageId: page.id, name: page.name };
    }
    case 'rename_pages':
      for (const u of a.updates) pageOf(file, u.pageId).name = u.name;
      return { updates: a.updates.map(u => ({ pageId: u.pageId, name: u.name })) };
    case 'delete_page': {
      if (file.pages.length === 1) throw Error('A file needs at least one page');
      file.pages = file.pages.filter(p => p.id !== pageOf(file, a.pageId).id);
      if (!file.pages.some(p => p.id === file.activePageId)) file.activePageId = file.pages[0].id;
      return {};
    }
    case 'set_page_background': pageOf(file, a.pageId).background = a.background; return {};
    case 'add_fonts': {
      // Web fonts the file uses (copied pages bring theirs): @font-face entries with hosted files.
      file.fonts ||= [];
      const key = f => [f.family, f.weight, f.style, f.stretch, f.unicodeRange].join('|');
      const have = new Set(file.fonts.map(key));
      let added = 0;
      for (const f of a.fonts || []) {
        if (!f?.family || !f.url || have.has(key(f))) continue;
        const face = { family: String(f.family).slice(0, 100), url: String(f.url), weight: String(f.weight || '400'), style: String(f.style || 'normal'), ...(f.stretch && f.stretch !== '100%' && f.stretch !== 'normal' ? { stretch: String(f.stretch) } : {}), ...(f.unicodeRange && f.unicodeRange !== 'U+0-10FFFF' ? { unicodeRange: String(f.unicodeRange) } : {}) };
        file.fonts.push(face); have.add(key(face)); added++;
      }
      return { added, fonts: file.fonts.length };
    }
    case 'create_artboard': {
      const page = pageOf(file, a.pageId);
      let styles = normalizeStyles({ display: 'flex', overflow: 'clip', ...a.styles }); // board defaults
      const direction = styles.flexDirection;
      finalizeStyles(styles);
      if (!direction) styles.flexDirection = 'column'; // a board is a column unless told otherwise
      styles = orderBoard(styles);
      if (!/^\d+px$/.test(styles.width || '') || !(/^\d+px$/.test(styles.height || '') || styles.height === 'fit-content')) throw Error('Artboards need whole-pixel width and height, e.g. {"width":"1440px","height":"900px"}');
      if (styles.left === undefined || styles.top === undefined) {
        const pos = defaultArtboardPosition(page, parseFloat(styles.width));
        styles.left ??= `${Math.round(pos.left)}px`; styles.top ??= `${Math.round(pos.top)}px`;
      }
      const node = { id: nextId(file), type: 'artboard', name: a.name || 'Artboard', styles, children: [] };
      page.children.push(node);
      return { id: node.id, name: node.name, worldX: parseFloat(styles.left), worldY: parseFloat(styles.top), width: parseFloat(styles.width), height: styles.height === 'fit-content' ? null : parseFloat(styles.height) };
    }
    case 'write_html': {
      const warnings = [];
      if (a.mode === 'replace') {
        const { node, parent } = find(file, a.targetNodeId);
        if (node.type === 'artboard') throw Error('Replace an artboard\'s children instead of the artboard itself');
        const nodes = importInto(file, a.html, parent.styles, env.parse, warnings, env.assetNames);
        parent.children.splice(parent.children.indexOf(node), 1, ...nodes);
        return { createdNodes: summarizeCreated(file, nodes), ...(warnings.length ? { warnings } : {}) };
      }
      const target = container(file, a.targetNodeId);
      if (target.type === 'rectangle') throw Error(`Node "${target.name}" (Rectangle) cannot have children`);
      const nodes = importInto(file, a.html, target.styles, env.parse, warnings, env.assetNames);
      target.children.push(...nodes);
      // A layer that now holds absolutely positioned layers becomes their containing block, and
      // in-flow layers added after one are positioned so they stack above it.
      if (target.type === 'frame' && !target.styles.position && nodes.some(n => n.styles.position === 'absolute')) target.styles = placeKey(target.styles, 'position', 'relative');
      const firstAbsolute = target.children.findIndex(c => c.styles.position === 'absolute');
      if (firstAbsolute >= 0 && target.children.slice(firstAbsolute).some(c => c.styles.position !== 'absolute')) {
        for (const n of target.children) if (!n.styles.position) n.styles = placeKey(n.styles, 'position', 'relative', { text: n.type === 'text' });
      }
      return { createdNodes: summarizeCreated(file, nodes), ...(warnings.length ? { warnings } : {}) };
    }
    case 'update_styles': {
      const results = [];
      for (const u of a.updates) {
        const styles = normalizeStyles(u.styles);
        for (const id of u.nodeIds) {
          const { node, parent } = find(file, id);
          const ignored = [];
          const merged = { ...node.styles };
          for (const [k, v] of Object.entries(styles)) {
            // An existing key keeps its place; a new one is added last.
            // An SVG element's paint (fill, stroke…) is an attribute of the element.
            if (node.type === 'svg-element' && setSvgPaint(node, k, v)) continue;
            // Text styles are inert on frames; frames don't hold typography.
            if (TEXT_PROPS.has(k) && node.type !== 'text') { ignored.push(k); continue; }
            merged[k] = v;
          }
          const keepHeight = merged.height === 'fit-content';
          node.styles = keepPlaces(merged, finalizeStyles({ ...merged }));
          if (keepHeight) node.styles.height = 'fit-content';
          if (parent && !file.pages.includes(parent)) fixShrink(node, parent);
          results.push({ nodeId: id, ...(ignored.length ? { ignoredStyles: ignored } : {}) });
        }
      }
      return { updates: results };
    }
    case 'remove_styles':
      for (const id of a.nodeIds) { const { node } = find(file, id); for (const k of a.properties) { delete node.styles[k]; if (node.type === 'svg-element') setSvgPaint(node, k, null); } }
      return {};
    case 'set_text_content': {
      for (const u of a.updates) {
        const { node } = find(file, u.nodeId);
        if (node.type !== 'text') throw Error(`set_text_content only works on Text nodes; ${u.nodeId} is a ${component(node)}`);
        node.text = String(u.textContent);
        if (!node.customName) node.name = node.text.length > 20 ? node.text.slice(0, 20) + '…' : node.text;
      }
      return { updates: a.updates.map(u => ({ nodeId: u.nodeId, textContent: String(u.textContent) })) };
    }
    case 'rename_nodes':
      for (const u of a.updates) { const { node } = find(file, u.nodeId); node.name = u.name; node.customName = true; }
      return { updates: a.updates.map(u => ({ nodeId: u.nodeId, name: u.name })) };
    case 'delete_nodes': {
      const deleted = [];
      for (const id of a.nodeIds) if (removeNode(file, id)) deleted.push(id);
      if (!deleted.length) throw Error('None of those nodes exist');
      file.selection = file.selection.filter(id => locate(file, id));
      file.working = file.working.filter(id => locate(file, id));
      return { deletedNodeIds: deleted };
    }
    case 'duplicate_nodes': {
      const duplicatedNodes = [];
      const lastCopy = new Map(); // several copies of one layer in a call line up in order after it
      for (const item of a.nodes) {
        const { node, parent, page } = find(file, item.id);
        const copy = clone(node);
        const descendantIdMap = {};
        const reid = (n, src) => { n.id = nextId(file); descendantIdMap[src.id] = n.id; n.children?.forEach((c, i) => reid(c, src.children[i])); };
        reid(copy, node);
        delete descendantIdMap[node.id];
        const target = item.parentId ? container(file, item.parentId) : parent;
        if (copy.type === 'artboard' && target === page) {
          const pos = defaultArtboardPosition(page, parseFloat(copy.styles.width));
          copy.styles.left = `${Math.round(pos.left)}px`; copy.styles.top = `${Math.round(pos.top)}px`;
          target.children.push(copy);
        } else {
          if (copy.type === 'artboard') { copy.type = 'frame'; delete copy.styles.left; delete copy.styles.top; }
          const after = target === parent ? (lastCopy.get(node.id) || node) : null;
          target.children.splice(after ? target.children.indexOf(after) + 1 : target.children.length, 0, copy);
          lastCopy.set(node.id, copy);
        }
        duplicatedNodes.push({ sourceId: node.id, newId: copy.id, name: copy.name, component: component(copy), ...placement(file, copy), descendantIdMap });
      }
      return { duplicatedNodes };
    }
    case 'move_nodes': {
      const moves = [], affected = new Map();
      for (const m of a.moves) {
        const { node, parent } = find(file, m.nodeId);
        let target, index;
        if (m.before || m.after) {
          const sibling = find(file, m.before || m.after);
          target = sibling.parent; index = target.children.indexOf(sibling.node) + (m.after ? 1 : 0);
        } else {
          target = container(file, m.parentId); index = m.index ?? target.children.length;
        }
        const contains = (n, id) => n.id === id || (n.children || []).some(c => contains(c, id));
        if (contains(node, target.id)) throw Error('Cannot move a node inside itself');
        // SVG elements stay inside an SVG, and nothing else goes in one.
        const inSvg = t => t.type === 'svg' || t.type === 'svg-element';
        if ((node.type === 'svg-element') !== inSvg(target)) throw Error(node.type === 'svg-element' ? 'SVG elements can only move within an SVG' : 'Layers cannot move into an SVG');
        const isPage = file.pages.includes(target);
        const old = parent.children.indexOf(node);
        parent.children.splice(old, 1);
        if (target === parent && old < index) index--;
        if (isPage && node.type !== 'artboard') {
          // Promote to an artboard at its current place on the canvas.
          node.type = 'artboard';
          node.styles.left = m.worldX !== undefined ? `${Math.round(m.worldX)}px` : node.styles.left || '0px';
          node.styles.top = m.worldY !== undefined ? `${Math.round(m.worldY)}px` : node.styles.top || '0px';
          node.styles.display ||= 'flex'; node.styles.flexDirection ||= 'column';
          delete node.styles.position;
        } else if (!isPage && node.type === 'artboard') {
          node.type = 'frame'; delete node.styles.left; delete node.styles.top;
        }
        const at = Math.max(0, Math.min(index, target.children.length));
        target.children.splice(at, 0, node);
        const idOf = p => file.pages.includes(p) ? `root_node_${p.id}` : p.id;
        moves.push({ nodeId: node.id, parentId: idOf(target), index: at });
        affected.set(idOf(target), target); affected.set(idOf(parent), parent);
      }
      return { moves, affectedParents: [...affected].map(([parentId, p]) => ({ parentId, childIds: p.children.map(c => c.id) })) };
    }
    case 'create_tokens':
      for (const t of a.tokens) {
        if (!/^--[\w-]+$/.test(t.name)) throw Error(`Token names are CSS custom properties, e.g. --color-primary (got ${t.name})`);
        normalizeStyles({ [t.name]: String(t.value) });
        file.tokens.push({ name: t.name, type: t.type, value: String(t.value), ...(t.description ? { description: t.description } : {}) });
      }
      return { tokens: a.tokens.map(t => ({ name: t.name, result: 'created' })), count: a.tokens.length };
    case 'set_tokens': {
      const results = [];
      for (const t of a.tokens) {
        const token = file.tokens.find(x => x.name === t.name);
        if (!token) throw Error(`Token not found: ${t.name}`);
        if (t.delete) { file.tokens = file.tokens.filter(x => x !== token); results.push({ name: t.name, result: 'deleted' }); continue; }
        if (t.newName && t.newName !== token.name) {
          if (!/^--[\w-]+$/.test(t.newName)) throw Error(`Invalid token name ${t.newName}`);
          const from = `var(${token.name})`, to = `var(${t.newName})`;
          for (const { node } of walk(file)) for (const k in node.styles) node.styles[k] = node.styles[k].replaceAll(from, to);
          for (const x of file.tokens) x.value = x.value.replaceAll(from, to);
          token.name = t.newName;
        }
        if (t.value !== undefined) { normalizeStyles({ [token.name]: String(t.value) }); token.value = String(t.value); }
        if (t.description !== undefined) token.description = t.description || undefined;
        results.push({ name: token.name, result: 'updated' });
      }
      return { tokens: results, count: results.length };
    }
    case 'add_comment': {
      if (!a.text?.trim()) throw Error('Write a comment first');
      if (a.nodeId) find(file, a.nodeId);
      const thread = { id: `c-${randomId()}`, nodeId: a.nodeId || null, pageId: a.nodeId ? find(file, a.nodeId).page.id : file.activePageId, status: 'open', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messages: [] };
      thread.messages.push({ id: `m-${randomId()}`, authorUserId: env.userId || 'local-user', author: env.userName || 'You', text: a.text.trim(), createdAt: thread.createdAt });
      file.comments.push(thread);
      return { commentThreadId: thread.id };
    }
    case 'reply_comment': {
      const thread = file.comments.find(c => c.id === a.commentThreadId);
      if (!thread) throw Error('Comment thread not found');
      thread.messages.push({ id: `m-${randomId()}`, authorUserId: env.userId || 'local-user', author: env.userName || 'You', text: a.text.trim(), createdAt: new Date().toISOString() });
      thread.updatedAt = new Date().toISOString();
      return {};
    }
    case 'set_comment_thread_status': {
      const thread = file.comments.find(c => c.id === a.commentThreadId);
      if (!thread) throw Error('Comment thread not found');
      thread.status = a.status; thread.updatedAt = new Date().toISOString();
      return { commentThreadId: thread.id, status: thread.status };
    }
    case 'set_node_flags': {
      for (const id of a.nodeIds) { const { node } = find(file, id); for (const key of ['hidden', 'locked']) if (key in a) node[key] = !!a[key] || undefined; }
      return {};
    }
    case 'group_nodes': {
      // Wrap siblings in a new auto-layout frame placed where the first one was.
      const found = a.nodeIds.map(id => find(file, id));
      const parent = found[0].parent;
      if (found.some(f => f.parent !== parent)) throw Error('Group layers that share the same parent');
      if (found.some(f => f.node.type === 'artboard')) throw Error('Artboards cannot be grouped');
      if (found.some(f => f.node.type === 'svg-element')) throw Error('SVG elements cannot be grouped into a frame');
      const ordered = found.sort((x, y) => parent.children.indexOf(x.node) - parent.children.indexOf(y.node));
      const column = /column/.test(parent.styles?.flexDirection || '') || !/flex/.test(parent.styles?.display || '');
      const frame = { id: nextId(file), type: 'frame', name: a.name || 'Frame', styles: { display: 'flex', flexDirection: column ? 'column' : 'row', gap: '0px', flexShrink: '0' }, children: [] };
      const allAbsolute = !a.flex && ordered.every(f => f.node.styles.position === 'absolute');
      if (allAbsolute) {
        const lefts = ordered.map(f => parseFloat(f.node.styles.left) || 0), tops = ordered.map(f => parseFloat(f.node.styles.top) || 0);
        const x = Math.min(...lefts), y = Math.min(...tops);
        Object.assign(frame.styles, { position: 'absolute', left: `${x}px`, top: `${y}px`, display: 'block', width: a.width ? `${a.width}px` : undefined, height: a.height ? `${a.height}px` : undefined });
        for (const f of ordered) { f.node.styles.left = `${(parseFloat(f.node.styles.left) || 0) - x}px`; f.node.styles.top = `${(parseFloat(f.node.styles.top) || 0) - y}px`; }
        for (const k of Object.keys(frame.styles)) if (frame.styles[k] === undefined) delete frame.styles[k];
      }
      parent.children.splice(parent.children.indexOf(ordered[0].node), 0, frame);
      for (const f of ordered) { parent.children.splice(parent.children.indexOf(f.node), 1); frame.children.push(f.node); }
      return { id: frame.id };
    }
    case 'ungroup_nodes': {
      const ids = [];
      for (const id of a.nodeIds) {
        const { node, parent } = find(file, id);
        if (node.type !== 'frame' || !node.children.length) continue;
        parent.children.splice(parent.children.indexOf(node), 1, ...node.children);
        ids.push(...node.children.map(c => c.id));
      }
      return { nodeIds: ids };
    }
    case 'rename_file': file.name = String(a.name).trim() || file.name; return {};
    case 'import_tree': {
      // Exact copy of layers read from another design file: types, names, stored
      // styles, text and SVG markup are taken as given, without HTML import rules.
      const page = pageOf(file, a.pageId);
      let count = 0;
      const build = (t, parentStyles, top) => {
        count++;
        let n;
        if (t.type === 'svg') {
          const [svg] = importInto(file, t.svgMarkup, parentStyles || {}, env.parse, [], env.assetNames, { keepSvgIds: true });
          if (!svg || svg.type !== 'svg') throw Error(`Could not read the SVG "${t.name}"`);
          // The given style object in its order; the size from the markup if it wasn't a style.
          n = { ...svg, styles: { ...t.styles }, svg: { ...svg.svg, ...(t.styleSize ? { styleSize: true } : {}) } };
          if (!n.styles.width && svg.styles.width) n.styles.width = svg.styles.width;
          if (!n.styles.height && svg.styles.height) n.styles.height = svg.styles.height;
          if (!t.styleSize) delete n.svg.styleSize;
        } else {
          n = { id: nextId(file), type: top ? 'artboard' : t.type, styles: { ...t.styles }, children: [] };
          if (top && typeof t.jsxSize === 'boolean') n.jsxSize = t.jsxSize;
          if (t.type === 'text') n.text = String(t.text ?? '');
        }
        n.name = t.name; n.customName = true;
        if (t.hidden) n.hidden = true;
        if (t.locked) n.locked = true;
        if (n.type !== 'svg') n.children = (t.children || []).map(c => build(c, n.styles, false));
        return n;
      };
      const ids = [];
      for (const t of a.artboards) { const n = build(t, null, true); page.children.push(n); ids.push(n.id); }
      return { artboardIds: ids, nodeCount: count };
    }
    case 'set_exports': {
      const { node } = find(file, a.nodeId);
      const list = (a.exports || []).map(e => ({ format: ['png', 'jpg', 'webp', 'avif', 'pdf', 'svg', 'mp4', 'webm'].includes(e.format) ? e.format : 'png', scale: /^[\d.]+x$/.test(e.scale) ? e.scale : '1x' }));
      if (list.length) node.exports = list; else delete node.exports;
      return { exports: list };
    }
    case 'replace_color': {
      // Swap one hex color for another in styles and SVG paint across the given subtrees.
      const from = String(a.from).toUpperCase(), to = String(a.to);
      const re = new RegExp(from + '(?![0-9A-F])', 'gi');
      let count = 0;
      const visit = node => {
        for (const [k, v] of Object.entries(node.styles || {})) { const next = String(v).replace(re, () => (count++, to)); if (next !== v) node.styles[k] = next; }
        if (node.svg) for (const part of ['attrs', 'defs']) if (node.svg[part]) node.svg[part] = node.svg[part].replace(re, () => (count++, to));
        if (node.type === 'svg-element') node.attrs = node.attrs.map(([k, v]) => [k, String(v).replace(re, () => (count++, to))]);
        (node.children || []).forEach(visit);
      };
      for (const id of a.nodeIds) visit(find(file, id).node);
      return { replaced: count };
    }
    default: throw Error(`Unknown operation: ${op}`);
  }
}

// Operations that change the document (and therefore history and revision).
export const MUTATIONS = new Set(['add_fonts', 'create_page', 'rename_pages', 'delete_page', 'set_page_background', 'create_artboard', 'write_html', 'update_styles', 'remove_styles', 'set_text_content', 'rename_nodes', 'delete_nodes', 'duplicate_nodes', 'move_nodes', 'create_tokens', 'set_tokens', 'add_comment', 'reply_comment', 'set_comment_thread_status', 'set_node_flags', 'group_nodes', 'ungroup_nodes', 'rename_file', 'set_exports', 'replace_color', 'import_tree']);

export function summary(node, depth = 3, sizes = {}) {
  const size = sizes[node.id];
  // A flat SVG element (a horizontal line, say) has no size on that axis.
  const dim = v => node.type === 'svg-element' && !v ? '?' : Math.round(v);
  const dims = size ? `${dim(size.width)}×${dim(size.height)}` : '?×?';
  const label = `${component(node)} "${node.name}" (${node.id}) ${dims}${node.hidden ? ' hidden' : ''}${node.type === 'text' ? ` "${node.text.length > 40 ? node.text.slice(0, 40) + '…' : node.text}"` : ''}`;
  const lines = [label];
  if (node.children?.length) {
    if (depth <= 0) lines.push(`  ... ${node.children.length} children`);
    else for (const c of node.children) lines.push(...summary(c, depth - 1, sizes).split('\n').map(l => '  ' + l));
  }
  return lines.join('\n');
}

export { INHERITED_TEXT_PROPS };
