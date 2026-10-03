// Whole-node patches leave local editor state and unrelated edits alone.
import { clone, walk } from './document.mjs';

const LOCAL = new Set(['selection', 'activePageId', 'revision', 'updatedAt', 'nextId', 'source', 'createdAt', 'working']);
const own = ({ children, ...fields }) => fields;
function stable(value) {
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(v => stable(v) ?? 'null').join(',')}]`;
  return `{${Object.keys(value).sort().filter(k => value[k] !== undefined).map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
}
function index(file) {
  const nodes = new Map();
  for (const entry of walk(file)) nodes.set(entry.node.id, entry);
  return nodes;
}
const ids = items => items.map(n => n.id);
const equalOrder = (a, b) => a.length === b.length && a.every((id, i) => id === b[i]);

export function diff(before, after) {
  const patch = { file: {}, comments: { upsert: {}, remove: [] }, pages: { upsert: {}, remove: [] }, nodes: { upsert: {}, remove: [] }, children: {} };
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (LOCAL.has(key) || ['pages', 'comments'].includes(key)) continue;
    // Null is the wire tombstone for a removed file-level field.
    if (stable(before[key]) !== stable(after[key])) patch.file[key] = key in after ? clone(after[key]) : null;
  }
  const collection = (a, b, changes, fields) => {
    const old = new Map(a.map(n => [n.id, n]));
    for (const n of b) {
      if (!old.has(n.id) || stable(fields(old.get(n.id))) !== stable(fields(n))) changes.upsert[n.id] = clone(fields(n));
      old.delete(n.id);
    }
    changes.remove = [...old.keys()];
  };
  collection(before.comments || [], after.comments || [], patch.comments, n => n);
  collection(before.pages, after.pages, patch.pages, ({ id, children, ...fields }) => fields);
  if (!equalOrder(ids(before.pages), ids(after.pages))) patch.pages.order = ids(after.pages);
  const a = index(before), b = index(after);
  for (const [id, { node, parent }] of b) {
    const prev = a.get(id);
    if (!prev || prev.parent.id !== parent.id || stable(own(prev.node)) !== stable(own(node))) patch.nodes.upsert[id] = { ...clone(own(node)), parent: parent.id };
  }
  patch.nodes.remove = [...a.keys()].filter(id => !b.has(id));
  const parents = new Map([...before.pages.map(p => [p.id, p]), ...[...a].map(([id, e]) => [id, e.node])]);
  for (const parent of [...after.pages, ...[...b.values()].map(e => e.node)]) {
    const order = ids(parent.children || []), old = parents.get(parent.id);
    if (!old || !equalOrder(ids(old.children || []), order)) patch.children[parent.id] = order;
  }
  return Object.keys(patch.file).length || Object.keys(patch.children).length || patch.pages.order ||
    [patch.comments, patch.pages, patch.nodes].some(p => p.remove.length || Object.keys(p.upsert).length) ? patch : null;
}

// Unknown children keep their old anchor, even when the known siblings are reordered.
function mergeOrder(items, order) {
  const have = new Map(items.map(n => [n.id, n])), known = new Set(order), buckets = new Map();
  let anchor = null;
  for (const n of items) {
    if (known.has(n.id)) anchor = n.id;
    else { if (!buckets.has(anchor)) buckets.set(anchor, []); buckets.get(anchor).push(n); }
  }
  const result = [...(buckets.get(null) || [])], seen = new Set();
  for (const id of order) if (have.has(id) && !seen.has(id)) {
    seen.add(id); result.push(have.get(id), ...(buckets.get(id) || []));
  }
  return result;
}

export function applyPatch(file, patch, { origin } = {}) {
  if (!patch) return file;
  patch = clone(patch);
  if (origin) {
    const rewrite = value => {
      if (typeof value === 'string') return value.replace(/http:\/\/(?:127\.0\.0\.1|localhost):\d+\/file-assets\//g, () => `${origin.replace(/\/$/, '')}/file-assets/`);
      if (value && typeof value === 'object') for (const k of Object.keys(value)) value[k] = rewrite(value[k]);
      return value;
    };
    rewrite(patch);
  }
  const old = index(file), removed = new Set(patch.nodes?.remove || []);
  // Retain references to detached descendants: ungrouping removes the wrapper first.
  for (const parent of [...file.pages, ...[...old.values()].map(e => e.node)]) {
    if (parent.children) parent.children = parent.children.filter(n => !removed.has(n.id));
  }
  file.pages = file.pages.filter(p => !(patch.pages?.remove || []).includes(p.id));
  for (const [id, fields] of Object.entries(patch.pages?.upsert || {})) {
    let page = file.pages.find(p => p.id === id);
    if (!page) { page = { id, children: [] }; file.pages.push(page); }
    for (const k of Object.keys(page)) if (k !== 'id' && k !== 'children') delete page[k];
    Object.assign(page, own(fields), { id });
  }
  const live = new Map([...file.pages.map(p => [p.id, p]), ...[...index(file)].map(([id, e]) => [id, e.node])]);
  const upserts = patch.nodes?.upsert || {}, done = new Set(), visiting = new Set();
  const upsert = id => {
    if (done.has(id)) return live.get(id);
    if (visiting.has(id)) return null;
    visiting.add(id);
    const { parent: parentId, children, ...fields } = upserts[id];
    const parent = Object.hasOwn(upserts, parentId) ? upsert(parentId) : live.get(parentId);
    if (parent) {
      const node = live.get(id) || old.get(id)?.node || { id, children: [] };
      const previous = old.get(id)?.parent;
      if (previous && previous !== parent) previous.children = previous.children.filter(n => n.id !== id);
      for (const k of Object.keys(node)) if (k !== 'children') delete node[k];
      Object.assign(node, fields, { id });
      if (!parent.children) parent.children = [];
      if (!parent.children.some(n => n.id === id)) parent.children.push(node);
      live.set(id, node);
    }
    visiting.delete(id); done.add(id);
    return parent ? live.get(id) : null;
  };
  for (const id of Object.keys(upserts)) upsert(id);
  for (const [id, order] of Object.entries(patch.children || {})) {
    const parent = live.get(id);
    if (parent) parent.children = mergeOrder(parent.children || [], order);
  }
  if (patch.pages?.order) file.pages = mergeOrder(file.pages, patch.pages.order);
  const comments = patch.comments;
  if (comments) {
    file.comments = (file.comments || []).filter(c => !(comments.remove || []).includes(c.id));
    for (const [id, thread] of Object.entries(comments.upsert || {})) {
      const at = file.comments.findIndex(c => c.id === id);
      if (at < 0) file.comments.push(thread); else file.comments[at] = thread;
    }
  }
  for (const [key, value] of Object.entries(patch.file || {})) if (!LOCAL.has(key) && !['pages', 'comments'].includes(key)) {
    if (value === null) delete file[key]; else file[key] = value;
  }
  return file;
}

export function invert(before, patch) {
  return diff(applyPatch(clone(before), patch), before);
}
