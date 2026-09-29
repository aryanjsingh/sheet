// SVG layers. An SVG is a layer whose children are its drawing elements (groups, shapes, lines,
// text, uses), each a layer of its own ("svg-element"); definitions (gradients, clip paths,
// filters…) stay as raw markup on the SVG. Paint (fill, stroke…) is stored on the shapes that
// draw it: an ancestor's paint is copied down at import and groups and the root keep none.

// Presentation attributes that inherit down the tree.
export const PRESENTATION = ['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-miterlimit', 'stroke-opacity', 'fill-opacity', 'fill-rule', 'clip-rule'];
// Paint written after an element's other attributes, in this order.
export const PAINT_ORDER = ['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray'];
// Shapes whose unset fill is the default black (written out explicitly); a line has no fill.
export const SHAPES = new Set(['path', 'rect', 'circle', 'ellipse', 'polyline', 'polygon']);
// Elements kept as raw markup in the SVG's definitions.
export const RAW = new Set(['defs', 'lineargradient', 'radialgradient', 'clippath', 'mask', 'pattern', 'filter', 'symbol', 'title', 'desc', 'style', 'marker']);
// Drawing elements that become layers (a and switch act as groups).
export const VISUAL = new Set(['g', 'a', 'switch', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'use', 'svg']);
export const GROUPS = new Set(['g', 'a', 'switch']);

const NAMES = { g: 'Group', a: 'Group', switch: 'Group', svg: 'SVG' };
export const svgElementName = (tag, text) => tag === 'text' && text?.trim() ? text.trim().replace(/\s+/g, ' ').slice(0, 40) : NAMES[tag] || tag[0].toUpperCase() + tag.slice(1);

// SVG paint colors are stored like CSS colors: 6/8-digit uppercase hex (#111 → #111111, blue → #0000FF).
const NAMED = { black: '#000000', white: '#FFFFFF', red: '#FF0000', green: '#008000', blue: '#0000FF', yellow: '#FFFF00', gray: '#808080', grey: '#808080', orange: '#FFA500', purple: '#800080' };
export function paintValue(key, value) {
  if (!/^(fill|stroke|stop-color|flood-color|lighting-color|color)$/.test(key)) return value;
  const v = String(value).trim();
  const hex = v.match(/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (hex) return '#' + (hex[1].length <= 4 ? [...hex[1]].map(c => c + c).join('') : hex[1]).toUpperCase();
  return NAMED[v.toLowerCase()] || v;
}

const escAttr = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const kebab = k => k.replace(/[A-Z]/g, c => '-' + c.toLowerCase());
const styleOf = styles => Object.entries(styles || {}).map(([k, v]) => `${kebab(k)}:${v}`).join(';');

// The markup inside an SVG layer: its definitions, then its visible drawing elements.
// `ids` adds data-id attributes (for measuring and picking on the canvas).
export function svgInner(node, { ids = false } = {}) {
  const el = n => {
    if (n.hidden) return '';
    const style = styleOf(n.styles);
    const open = `<${n.tag}${ids ? ` data-id="${escAttr(n.id)}"` : ''}${(n.attrs || []).map(([k, v]) => ` ${k}="${escAttr(v)}"`).join('')}${style ? ` style="${escAttr(style)}"` : ''}`;
    const inner = GROUPS.has(n.tag) ? (n.children || []).map(el).join('') : n.content || '';
    return `${open}>${inner}</${n.tag}>`;
  };
  return (node.svg?.defs || '') + (node.children || []).map(el).join('');
}

// Every color used by an SVG layer's elements and definitions.
export function* svgColors(node) {
  if (node.svg?.defs) yield* node.svg.defs.matchAll(/#[0-9A-F]{6}\b/gi);
  if (node.type === 'svg-element') for (const [, v] of node.attrs || []) yield* String(v).matchAll(/#[0-9A-F]{6}\b/gi);
}
