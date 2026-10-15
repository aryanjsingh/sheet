// SVG layers. An SVG is a layer whose children are its drawing elements (groups, shapes, lines,
// text, uses), each a layer of its own ("svg-element"); definitions (gradients, clip paths,
// filters…) stay as raw markup on the SVG. Paint (fill, stroke…) is stored on the shapes that
// draw it: an ancestor's paint is copied down at import and groups and the root keep none.
import { assertSafeValue, parseDeclarations } from './css.mjs';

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
const styleOf = styles => Object.entries(styles || {}).filter(([k, v]) => {
  try { assertSafeValue(k, String(v)); return true; } catch { return false; }
}).map(([k, v]) => `${kebab(k)}:${v}`).join(';');

// Synced files do not pass through HTML import. Reconstruct their SVG at the rendering
// boundary instead of trusting stored markup. No active HTML, animation or foreignObject
// elements can enter either the editor DOM or an exported document through this serializer.
const SAFE_TAGS = new Map(`svg g a switch path rect circle ellipse line polyline polygon defs linearGradient radialGradient stop clipPath mask pattern use symbol text tspan filter feGaussianBlur feOffset feBlend feColorMatrix feFlood feComposite feMerge feMergeNode feComponentTransfer feFuncR feFuncG feFuncB feFuncA feConvolveMatrix feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feImage feMorphology fePointLight feSpecularLighting feSpotLight feTile feTurbulence image title desc marker`.split(' ').map(tag => [tag.toLowerCase(), tag]));
const SAFE_ATTRS = new Set(`
  id viewbox preserveaspectratio x y x1 y1 x2 y2 dx dy cx cy r rx ry width height d points pathlength transform
  fill fill-opacity fill-rule stroke stroke-width stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset stroke-miterlimit stroke-opacity
  clip-rule clip-path mask mask-type filter opacity color color-interpolation color-interpolation-filters vector-effect paint-order
  shape-rendering text-rendering image-rendering visibility display overflow cursor transform-origin
  gradientunits gradienttransform spreadmethod offset stop-color stop-opacity patternunits patterncontentunits patterntransform
  maskunits maskcontentunits clippathunits marker-start marker-mid marker-end markerwidth markerheight markerunits refx refy orient
  filterunits primitiveunits in in2 result stddeviation mode type values operator k1 k2 k3 k4 scale xchannelselector ychannelselector
  order kernelmatrix divisor bias targetx targety edgemode kernelunitlength preservealpha surfacescale diffuseconstant specularconstant specularexponent
  limitingconeangle azimuth elevation pointsatx pointsaty pointsatz z radius basefrequency numoctaves seed stitchtiles flood-color flood-opacity lighting-color
  amplitude exponent intercept slope tablevalues textlength lengthadjust text-anchor dominant-baseline alignment-baseline baseline-shift
  font-family font-size font-style font-weight font-stretch font-variant letter-spacing word-spacing text-decoration writing-mode direction unicode-bidi
  rotate startoffset method spacing side xml:space role aria-label aria-hidden focusable
`.trim().split(/\s+/));
const decodeAttribute = value => String(value).replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (entity, name) => {
  if (name[0] !== '#') return { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' }[name.toLowerCase()];
  const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\uFFFD';
});
const attributePairs = source => [...String(source || '').matchAll(/([^\s=<>/"']+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s<>"'=\x60]+))/g)].map(m => [m[1], decodeAttribute(m[2] ?? m[3] ?? m[4])]);

export function safeSvgAttributes(attributes, tag = 'svg') {
  const pairs = Array.isArray(attributes) ? attributes : attributePairs(attributes);
  const seen = new Set(), result = [];
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length < 2 || typeof pair[0] !== 'string') continue;
    const [name, raw] = pair, key = name.toLowerCase(), value = String(raw);
    if (seen.has(key)) continue;
    if (key === 'href' || key === 'xlink:href') {
      // Local references support gradients and <use>. Embedded images are images only,
      // never navigation targets or external documents for <use>/<a>.
      if (!/^#[^\s<>]*$/.test(value) && !(tag.toLowerCase() === 'image' && /^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml)[;,]/i.test(value))) continue;
    } else if (key === 'style') {
      const style = styleOf(Object.fromEntries(parseDeclarations(value)));
      if (style) result.push(`style="${escAttr(style)}"`);
      seen.add(key); continue;
    } else if (!SAFE_ATTRS.has(key)) continue;
    seen.add(key);
    result.push(`${name}="${escAttr(value)}"`);
  }
  return result.join(' ');
}

export function safeSvgMarkup(source = '') {
  // Every emitted tag/attribute is constructed from the allowlists above. Unrecognized
  // or malformed input is text or omitted; it is never passed back to the HTML parser.
  const stack = [], output = [];
  for (const [part] of String(source).matchAll(/<!--[^]*?(?:-->|$)|<\/?[A-Za-z][^<>"']*(?:(?:"[^"]*"|'[^']*')[^<>"']*)*>|[^<]+|</g)) {
    if (part.startsWith('<!--')) continue;
    if (part[0] !== '<') { output.push(part.replace(/&(?!(?:#\d+|#x[\da-f]+|[a-z][\w]+);)/gi, '&amp;').replace(/>/g, '&gt;')); continue; }
    const token = /^<(\/)?([A-Za-z][\w-]*)([^]*)>$/.exec(part);
    if (!token) { output.push('&lt;'); continue; }
    const tag = SAFE_TAGS.get(token[2].toLowerCase());
    if (!tag) continue;
    if (token[1]) {
      const index = stack.lastIndexOf(tag);
      if (index >= 0) while (stack.length > index) output.push(`</${stack.pop()}>`);
    } else {
      const attrs = safeSvgAttributes(token[3], tag);
      output.push(`<${tag}${attrs ? ` ${attrs}` : ''}>`);
      if (/\/\s*$/.test(token[3])) output.push(`</${tag}>`);
      else stack.push(tag);
    }
  }
  while (stack.length) output.push(`</${stack.pop()}>`);
  return output.join('');
}

// The markup inside an SVG layer: its definitions, then its visible drawing elements.
// `ids` adds data-id attributes (for measuring and picking on the canvas).
export function svgInner(node, { ids = false } = {}) {
  const el = n => {
    if (n.hidden) return '';
    const tag = SAFE_TAGS.get(String(n.tag).toLowerCase());
    if (!tag) return '';
    const style = styleOf(n.styles);
    const attrs = safeSvgAttributes(n.attrs || [], tag);
    const open = `<${tag}${ids ? ` data-id="${escAttr(n.id)}"` : ''}${attrs ? ` ${attrs}` : ''}${style ? ` style="${escAttr(style)}"` : ''}`;
    const inner = GROUPS.has(tag) ? (n.children || []).map(el).join('') : safeSvgMarkup(n.content || '');
    return `${open}>${inner}</${tag}>`;
  };
  return safeSvgMarkup(node.svg?.defs || '') + (node.children || []).map(el).join('');
}

// Every color used by an SVG layer's elements and definitions.
export function* svgColors(node) {
  if (node.svg?.defs) yield* node.svg.defs.matchAll(/#[0-9A-F]{6}\b/gi);
  if (node.type === 'svg-element') for (const [, v] of node.attrs || []) yield* String(v).matchAll(/#[0-9A-F]{6}\b/gi);
}
