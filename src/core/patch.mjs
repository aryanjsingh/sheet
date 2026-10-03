// Whole-node patches leave local editor state and unrelated edits alone.
import { clone } from './document.mjs';

const LOCAL = new Set(['selection', 'activePageId', 'revision', 'updatedAt', 'nextId', 'source', 'createdAt', 'working']);
const own = ({ children, ...fields }) => fields;
function stable(value) {
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(v => stable(v) ?? 'null').join(',')}]`;
  return `{${Object.keys(value).sort().filter(k => value[k] !== undefined).map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
}
// Compare object fields without sorting or serializing unchanged layer styles.
// Arrays use native serialization, with sorted fallback for reordered nested keys.
function equal(a, b) {
  if (a === b) return true;
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) return equalFields(a, b);
  return JSON.stringify(a) === JSON.stringify(b) || stable(a) === stable(b);
}
function equalFields(a, b, omit) {
  let count = 0;
  for (const key of Object.keys(a)) if (key !== omit && a[key] !== undefined) {
    count++;
    if (!equal(a[key], b[key])) return false;
  }
  const keys = Object.keys(b), length = keys.length - (omit !== undefined && Object.hasOwn(b, omit) ? 1 : 0);
  if (count === length) return true;
  return count === keys.filter(key => key !== omit && b[key] !== undefined).length;
}
const equalOwn = (a, b) => equalFields(a, b, 'children');
function index(file, live, removed = new Set(), removedPages = new Set()) {
  const nodes = new Map();
  const visit = (parent, attached) => {
    for (const node of parent.children || []) {
      nodes.set(node.id, { node, parent });
      const present = attached && !removed.has(node.id);
      if (present) live?.set(node.id, node);
      visit(node, present);
    }
  };
  for (const page of file.pages) {
    const present = !removedPages.has(page.id);
    if (present) live?.set(page.id, page);
    visit(page, present);
  }
  return nodes;
}
const ids = items => items.map(n => n.id);
const equalOrder = (a, b) => a.length === b.length && a.every((id, i) => id === b[i]);

export function diff(before, after) {
  const patch = { file: {}, comments: { upsert: {}, remove: [] }, pages: { upsert: {}, remove: [] }, nodes: { upsert: {}, remove: [] }, children: {} };
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (LOCAL.has(key) || ['pages', 'comments'].includes(key)) continue;
    // Null is the wire tombstone for a removed file-level field.
    if (!equal(before[key], after[key])) patch.file[key] = key in after ? clone(after[key]) : null;
  }
  const collection = (a, b, changes, fields) => {
    const old = new Map(a.map(n => [n.id, n]));
    for (const n of b) {
      if (!old.has(n.id) || !equal(fields(old.get(n.id)), fields(n))) changes.upsert[n.id] = clone(fields(n));
      old.delete(n.id);
    }
    changes.remove = [...old.keys()];
  };
  collection(before.comments || [], after.comments || [], patch.comments, n => n);
  collection(before.pages, after.pages, patch.pages, ({ id, children, ...fields }) => fields);
  if (!equalOrder(ids(before.pages), ids(after.pages))) patch.pages.order = ids(after.pages);
  const old = index(before), seen = new Set();
  const pages = new Map(before.pages.map(p => [p.id, p]));
  const children = (parent, previous) => {
    const list = parent.children || [], prior = previous?.children || [];
    if (!previous || list.length !== prior.length || list.some((n, i) => n.id !== prior[i].id)) patch.children[parent.id] = ids(list);
  };
  const visit = parent => {
    for (const node of parent.children || []) {
      const previous = old.get(node.id);
      seen.add(node.id);
      if (!previous || previous.parent.id !== parent.id || !equalOwn(previous.node, node)) patch.nodes.upsert[node.id] = { ...clone(own(node)), parent: parent.id };
      children(node, previous?.node);
      visit(node);
    }
  };
  for (const page of after.pages) { children(page, pages.get(page.id)); visit(page); }
  for (const id of old.keys()) if (!seen.has(id)) patch.nodes.remove.push(id);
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
  const removed = new Set(patch.nodes?.remove || []), removedPages = new Set(patch.pages?.remove || []);
  const live = new Map(), old = index(file, live, removed, removedPages);
  // Retain detached descendants for reparenting, but only filter affected parents.
  const parents = new Set();
  for (const id of removed) if (old.has(id)) parents.add(old.get(id).parent);
  for (const parent of parents) parent.children = parent.children.filter(n => !removed.has(n.id));
  if (removedPages.size) file.pages = file.pages.filter(p => !removedPages.has(p.id));
  for (const [id, fields] of Object.entries(patch.pages?.upsert || {})) {
    let page = live.get(id);
    if (!page) { page = { id, children: [] }; file.pages.push(page); live.set(id, page); }
    for (const k of Object.keys(page)) if (k !== 'id' && k !== 'children') delete page[k];
    Object.assign(page, own(fields), { id });
  }
  const upserts = patch.nodes?.upsert || {}, done = new Set(), visiting = new Set();
  const memberships = new Map();
  const members = parent => {
    if (!memberships.has(parent)) memberships.set(parent, new Set(ids(parent.children || [])));
    return memberships.get(parent);
  };
  const upsert = id => {
    if (done.has(id)) return live.get(id);
    if (visiting.has(id)) return null;
    visiting.add(id);
    const { parent: parentId, children, ...fields } = upserts[id];
    const parent = Object.hasOwn(upserts, parentId) ? upsert(parentId) : live.get(parentId);
    if (parent) {
      const node = live.get(id) || old.get(id)?.node || { id, children: [] };
      const previous = old.get(id)?.parent;
      if (previous && previous !== parent) {
        previous.children = previous.children.filter(n => n.id !== id);
        memberships.get(previous)?.delete(id);
      }
      for (const k of Object.keys(node)) if (k !== 'children') delete node[k];
      Object.assign(node, fields, { id });
      if (!parent.children) parent.children = [];
      const siblings = members(parent);
      if (!siblings.has(id)) { parent.children.push(node); siblings.add(id); }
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
    const removedComments = new Set(comments.remove || []);
    file.comments = (file.comments || []).filter(c => !removedComments.has(c.id));
    const positions = new Map(file.comments.map((c, i) => [c.id, i]));
    for (const [id, thread] of Object.entries(comments.upsert || {})) {
      const at = positions.get(id);
      if (at === undefined) { positions.set(id, file.comments.length); file.comments.push(thread); } else file.comments[at] = thread;
    }
  }
  for (const [key, value] of Object.entries(patch.file || {})) if (!LOCAL.has(key) && !['pages', 'comments'].includes(key)) {
    if (value === null) delete file[key]; else file[key] = value;
  }
  return file;
}

export function invert(before, patch) {
  if (!patch) return null;
  const inverse = { file: {}, comments: { upsert: {}, remove: [] }, pages: { upsert: {}, remove: [] }, nodes: { upsert: {}, remove: [] }, children: {} };
  const removed = new Set(patch.nodes?.remove || []), removedPages = new Set(patch.pages?.remove || []);
  const live = new Map(), old = index(before, live, removed, removedPages);
  const pages = new Map(before.pages.map(p => [p.id, p]));
  const pageUpserts = patch.pages?.upsert || {}, upserts = patch.nodes?.upsert || {};
  // Resolve parents without applying or cloning the full document. Detached nodes
  // only return when explicitly upserted, just as they do during application.
  const valid = new Map(), visiting = new Set();
  const accepts = id => {
    if (valid.has(id)) return valid.get(id);
    if (visiting.has(id)) return false;
    visiting.add(id);
    const parent = upserts[id].parent;
    const result = Object.hasOwn(upserts, parent) ? accepts(parent) : live.has(parent) || Object.hasOwn(pageUpserts, parent);
    visiting.delete(id); valid.set(id, result);
    return result;
  };
  const order = parent => {
    if (parent && !Object.hasOwn(inverse.children, parent.id)) inverse.children[parent.id] = ids(parent.children || []);
  };
  const surviving = new Map();
  const survives = id => {
    if (surviving.has(id)) return surviving.get(id);
    const entry = old.get(id);
    const present = Object.hasOwn(upserts, id) && accepts(id) || !removed.has(id) &&
      (old.has(entry.parent.id) ? survives(entry.parent.id) : !removedPages.has(entry.parent.id));
    surviving.set(id, present);
    return present;
  };
  const restored = new Set();
  const restore = (node, parent) => {
    if (restored.has(node.id)) return;
    restored.add(node.id);
    const missing = !survives(node.id);
    if (missing) inverse.nodes.upsert[node.id] = { ...clone(own(node)), parent: parent.id };
    if (missing || (node.children || []).some(n => !survives(n.id) || Object.hasOwn(upserts, n.id) && accepts(n.id) && upserts[n.id].parent !== node.id)) order(node);
    for (const child of node.children || []) restore(child, node);
  };
  for (const [key, value] of Object.entries(patch.file || {})) {
    if (LOCAL.has(key) || key === 'pages' || key === 'comments') continue;
    if (value === null ? key in before : !equal(before[key], value)) inverse.file[key] = key in before ? clone(before[key]) : null;
  }
  const comments = new Map((before.comments || []).map(c => [c.id, c]));
  const removedComments = new Set(patch.comments?.remove || []);
  for (const id of removedComments) if (comments.has(id)) inverse.comments.upsert[id] = clone(comments.get(id));
  for (const [id, thread] of Object.entries(patch.comments?.upsert || {})) {
    if (comments.has(id)) {
      if (!equal(comments.get(id), thread) || removedComments.has(id)) inverse.comments.upsert[id] = clone(comments.get(id));
    } else inverse.comments.remove.push(id);
  }
  for (const id of removedPages) {
    const page = pages.get(id);
    if (!page) continue;
    const { id: pageId, children, ...fields } = page;
    inverse.pages.upsert[id] = clone(fields);
    order(page);
    for (const node of page.children || []) restore(node, page);
  }
  for (const [id, fields] of Object.entries(pageUpserts)) {
    const page = pages.get(id);
    if (page) {
      const { id: pageId, children, ...previous } = page;
      if (removedPages.has(id) || !equal(previous, own(fields))) inverse.pages.upsert[id] = clone(previous);
    } else inverse.pages.remove.push(id);
  }
  if (patch.pages?.order || inverse.pages.remove.length || Object.keys(inverse.pages.upsert).some(id => removedPages.has(id))) inverse.pages.order = ids(before.pages);
  for (const id of removed) {
    const entry = old.get(id);
    if (!entry) continue;
    restore(entry.node, entry.parent);
    order(entry.parent);
  }
  for (const [id, fields] of Object.entries(upserts)) {
    if (!accepts(id)) continue;
    const entry = old.get(id);
    if (entry) {
      const { parent, ...next } = fields;
      if (!live.has(id) || parent !== entry.parent.id || !equalOwn(entry.node, next)) inverse.nodes.upsert[id] = { ...clone(own(entry.node)), parent: entry.parent.id };
      if (!live.has(id) || parent !== entry.parent.id) order(entry.parent);
    } else inverse.nodes.remove.push(id);
    const parent = pages.get(fields.parent) || old.get(fields.parent)?.node;
    if (!entry || !live.has(id) || fields.parent !== entry.parent.id) order(parent);
  }
  for (const id of Object.keys(patch.children || {})) order(pages.get(id) || old.get(id)?.node);
  return Object.keys(inverse.file).length || Object.keys(inverse.children).length || inverse.pages.order ||
    [inverse.comments, inverse.pages, inverse.nodes].some(p => p.remove.length || Object.keys(p.upsert).length) ? inverse : null;
}
