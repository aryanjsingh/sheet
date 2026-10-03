// Keep paths and wire shapes narrow before touching storage or document state.
export const validId = value => typeof value === 'string' && /^[\w-]{1,100}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
export const validAsset = value => typeof value === 'string' && /^[a-f0-9]{24}\.(png|jpg|gif|webp|svg|avif|woff2|woff|ttf|otf)$/.test(value);
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = v => typeof v === 'string' && v.length <= 200;
const sequence = v => Number.isSafeInteger(v) && v >= 0;
const nodeFields = n => ['artboard', 'frame', 'rectangle', 'text', 'svg', 'svg-element'].includes(n.type) && object(n.styles) && (n.text === undefined || typeof n.text === 'string');
const ids = v => Array.isArray(v) && v.every(validId);
export function validFile(f) {
  const seen = new Set();
  const tree = nodes => Array.isArray(nodes) && nodes.every(n => {
    if (!object(n) || !validId(n.id) || seen.has(n.id)) return false;
    seen.add(n.id);
    return nodeFields(n) && (n.children === undefined || tree(n.children));
  });
  return object(f) && validId(f.id) && typeof f.name === 'string' && Array.isArray(f.pages) && f.pages.length > 0 && f.pages.every(p => {
    if (!object(p) || !validId(p.id) || seen.has(p.id) || typeof p.name !== 'string') return false;
    seen.add(p.id); return tree(p.children);
  }) && ['tokens', 'comments', 'fonts'].every(k => f[k] === undefined || Array.isArray(f[k]));
}
export function validPatch(p) {
  if (!object(p) || Object.keys(p).some(k => !['file', 'comments', 'pages', 'nodes', 'children'].includes(k))) return false;
  if (p.file !== undefined && (!object(p.file) || ['id', 'pages', 'comments', '__proto__', 'constructor', 'prototype'].some(k => Object.hasOwn(p.file, k)))) return false;
  for (const key of ['comments', 'pages', 'nodes']) {
    const c = p[key];
    if (c === undefined) continue;
    if (!object(c) || (c.remove !== undefined && !ids(c.remove)) || (c.order !== undefined && !ids(c.order))) return false;
    if (c.upsert !== undefined && (!object(c.upsert) || !Object.entries(c.upsert).every(([id, v]) => validId(id) && object(v) && (key !== 'nodes' || (validId(v.parent) && nodeFields(v)))))) return false;
  }
  return p.children === undefined || (object(p.children) && Object.entries(p.children).every(([id, order]) => validId(id) && ids(order)));
}
export function validPresence(m) {
  return object(m) && (m.fileId === null || (validId(m.fileId) && validId(m.pageId) && (m.x === null || Number.isFinite(m.x)) && (m.y === null || Number.isFinite(m.y))));
}
export function validMessage(m) {
  if (!object(m)) return false;
  const safe = v => !v || typeof v !== 'object' || Object.entries(v).every(([k, child]) => !['__proto__', 'constructor', 'prototype'].includes(k) && safe(child));
  if (!safe(m)) return false;
  switch (m.t) {
    case 'hello': return validId(m.deviceId) && validId(m.site) && text(m.name) && /^#[a-f0-9]{6}$/i.test(m.color) && text(m.app);
    case 'subscribe': return Array.isArray(m.files) && m.files.every(f => object(f) && validId(f.id) && sequence(f.seq));
    case 'create': return validFile(m.file);
    case 'patch': return validId(m.fileId) && sequence(m.clientSeq) && validPatch(m.patch);
    case 'delete': return validId(m.fileId);
    case 'presence': return validPresence(m);
    default: return false;
  }
}
