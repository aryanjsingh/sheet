// HTML → Sheet nodes. The import rules:
// - Text styles are inherited at import and baked into each Text node; Frames carry none. Text styles on the
//   target container and its ancestors (e.g. color and font-family on an artboard) are inherited too.
// - Rich text is flattened: <span>/<strong>/… inside text keep their text but not their styles. Inside a flex or
//   grid container each child is its own layer instead, since CSS lays them out as separate items.
// - No browser default styles: <h1>, <p>, <button> are plain text (16px system-ui, #000).
// - Default line height is 1.2 × font size rounded up to an even pixel.
// - A text element with box styles (padding, background, border…) becomes Frame + Text.
// - Empty elements become Rectangles, unless they are flex/grid containers (Frames).
// - Children with a fixed px size on the parent's main axis get flex-shrink: 0.
// - <img> becomes a Frame with a background image; SVG ids are made unique per write.
import { parseDeclarations, normalizeStyles, finalizeStyles, TEXT_PROPS, INHERITED_TEXT_PROPS, BOX_PROPS, defaultLineHeight } from './css.mjs';

const INLINE = new Set(['span', 'strong', 'em', 'b', 'i', 'a', 'small', 'code', 'sup', 'sub', 'mark', 'u', 's', 'label', 'abbr', 'cite', 'q', 'time', 'kbd', 'var', 'del', 'ins']);
const SKIP = new Set(['script', 'style', 'link', 'meta', 'iframe', 'object', 'embed', 'template', 'noscript', 'head', 'title', 'base', 'form', 'input', 'textarea', 'select', 'video', 'audio', 'canvas']);
const SVG_TAGS = new Set(['svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'defs', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'pattern', 'use', 'symbol', 'text', 'tspan', 'filter', 'fegaussianblur', 'feoffset', 'feblend', 'fecolormatrix', 'feflood', 'fecomposite', 'femerge', 'femergenode', 'image', 'title', 'desc']);
const SVG_CASE = { lineargradient: 'linearGradient', radialgradient: 'radialGradient', clippath: 'clipPath', fegaussianblur: 'feGaussianBlur', feoffset: 'feOffset', feblend: 'feBlend', fecolormatrix: 'feColorMatrix', feflood: 'feFlood', fecomposite: 'feComposite', femerge: 'feMerge', femergenode: 'feMergeNode', viewbox: 'viewBox', preserveaspectratio: 'preserveAspectRatio', gradientunits: 'gradientUnits', gradienttransform: 'gradientTransform', clippathunits: 'clipPathUnits', patternunits: 'patternUnits', stddeviation: 'stdDeviation', maskunits: 'maskUnits', 'xlink:href': 'href' };
const DEFAULT_TEXT = { color: '#000000', fontFamily: 'system-ui, sans-serif', fontSize: '16px' };

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/**
 * @param {Element} body  parsed container whose children are the HTML to import
 * @param {object} ctx    { newId(), findNode(id), parentStyles, warnings: [] }
 */
export function importHTML(body, ctx) {
  ctx.warnings ||= [];
  ctx.count = 0;
  const parent = { styles: ctx.parentStyles || { display: 'flex', flexDirection: 'column' } };
  return [...body.childNodes].map(el => convert(el, { ...(ctx.inherited || {}) }, parent, ctx)).flat().filter(Boolean);
}

function ownStyles(el, ctx) {
  const decls = parseDeclarations(el.getAttribute('style') || '');
  try { return finalizeStyles(normalizeStyles(Object.fromEntries(decls))); }
  catch (e) { ctx.warnings.push(`${el.localName}: ${e.message} (element skipped styles)`); return {}; }
}

function convert(el, inherited, parent, ctx, depth = 0) {
  if (++ctx.count > 20000 || depth > 120) throw Error('HTML exceeds 20,000 nodes or 120 levels of nesting');
  if (el.nodeType === 3) {
    const text = collapse(el.textContent);
    return text.trim() ? textNode(ctx, text.trim(), inherited, {}, parent) : null;
  }
  if (el.nodeType !== 1) return null;
  const tag = el.localName.toLowerCase();
  if (SKIP.has(tag)) { if (tag !== 'style') ctx.warnings.push(`<${tag}> is not supported and was removed`); return null; }
  if (tag === 'x-sheet-clone') return cloneNode(el, ctx);

  const own = ownStyles(el, ctx);
  const name = el.getAttribute('layer-name') || el.getAttribute('data-name');
  const textStyles = { ...inherited };
  for (const [k, v] of Object.entries(own)) if (INHERITED_TEXT_PROPS.has(k)) textStyles[k] = v;
  const boxStyles = Object.fromEntries(Object.entries(own).filter(([k]) => !TEXT_PROPS.has(k)));
  const decoration = Object.fromEntries(Object.entries(own).filter(([k]) => TEXT_PROPS.has(k) && !INHERITED_TEXT_PROPS.has(k)));

  if (tag === 'svg') return svgNode(el, ctx, boxStyles, name, parent);
  if (tag === 'img') return imageNode(el, ctx, boxStyles, name, parent);
  if (tag === 'br' || tag === 'hr') {
    if (tag === 'hr') return fixShrink({ id: ctx.newId(), type: 'rectangle', name: name || 'Divider', styles: { height: '1px', backgroundColor: '#E5E5E5', ...boxStyles }, children: [] }, parent);
    return null;
  }

  const kids = [...el.childNodes].filter(c => !(c.nodeType === 3 && !c.textContent.trim() && !/ /.test(c.textContent)) && c.nodeType !== 8);
  // Children of a flex or grid container are separate items (as in CSS), not one run of rich text.
  const layoutContainer = /^(inline-)?(flex|grid)$/.test(boxStyles.display || '') && el.children.length > 0;
  if (!layoutContainer && isTextOnly(el)) {
    const text = flattenText(el);
    if (!text.trim()) return emptyNode(ctx, name, boxStyles, parent);
    const hasBox = Object.keys(boxStyles).some(k => BOX_PROPS.test(k));
    if (!hasBox) {
      // Plain text element: layout/position styles stay on the Text node itself.
      const node = textNode(ctx, text, textStyles, { ...boxStyles, ...decoration }, parent, name);
      if (tag === 'span' && !boxStyles.display) node.styles.display = 'inline-block';
      return node;
    }
    const frame = fixShrink({ id: ctx.newId(), type: 'frame', name: name || 'Frame', styles: boxStyles, children: [] }, parent);
    // A flex element's display stays on its Text; aligned text is centered/ended in the wrapper.
    const text2 = textNode(ctx, text, textStyles, { ...decoration, ...(/flex/.test(boxStyles.display || '') ? { display: 'flex' } : {}) }, frame);
    const justify = ALIGN_JUSTIFY[text2.styles.textAlign];
    if (justify) frame.styles.justifyItems = justify;
    frame.children.push(text2);
    return frame;
  }
  if (!kids.length) return emptyNode(ctx, name, boxStyles, parent);
  const frame = fixShrink({ id: ctx.newId(), type: 'frame', name: name || 'Frame', styles: boxStyles, children: [] }, parent);
  const children = kids.map(c => convert(c, textStyles, frame, ctx, depth + 1)).flat().filter(Boolean);
  // Absolutely positioned children go after the in-flow ones.
  frame.children = [...children.filter(c => c.styles.position !== 'absolute'), ...children.filter(c => c.styles.position === 'absolute')];
  return frame;
}

function isTextOnly(el) {
  return [...el.childNodes].every(c => c.nodeType === 3 || c.nodeType === 8 || (c.nodeType === 1 && (c.localName === 'br' || (INLINE.has(c.localName) && isTextOnly(c)))));
}

function flattenText(el) {
  let out = '';
  const walk = node => {
    for (const c of node.childNodes) {
      if (c.nodeType === 3) out += collapse(c.textContent);
      else if (c.nodeType === 1 && c.localName === 'br') out += '\n';
      else if (c.nodeType === 1) walk(c);
    }
  };
  walk(el);
  return out.split('\n').map(line => line.replace(/ +/g, ' ').trim()).join('\n').replace(/^\n+|\n+$/g, '');
}
const collapse = s => s.replace(/[ \t\r\n\f]+/g, ' ');

const ALIGN_JUSTIFY = { center: 'center', right: 'end', end: 'end' };

function textNode(ctx, text, textStyles, extra, parent, name) {
  const styles = { ...DEFAULT_TEXT, ...textStyles, ...extra };
  if (!styles.lineHeight) styles.lineHeight = defaultLineHeight(styles.fontSize);
  // Non-wrapping text becomes max-content wide; aligned text becomes a wrapping flex row.
  if (/^(nowrap|pre)$/.test(styles.whiteSpace || '')) { if (!styles.width) styles.width = 'max-content'; styles.whiteSpace = 'pre-wrap'; }
  if (!styles.whiteSpace) styles.whiteSpace = 'pre-wrap';
  const justify = ALIGN_JUSTIFY[styles.textAlign];
  if (justify && !styles.display) Object.assign(styles, { display: 'flex', flexWrap: 'wrap', justifyContent: justify });
  const label = name || (text.length > 20 ? text.slice(0, 20) + '…' : text);
  return fixShrink({ id: ctx.newId(), type: 'text', name: label, styles, text, children: [] }, parent);
}

function emptyNode(ctx, name, styles, parent) {
  // Simple fills (colors, gradients, image fills) stay Rectangles; containers, absolute
  // positioning and margins make a Frame.
  const container = /^(flex|grid|inline-flex)$/.test(styles.display || '') || styles.position === 'absolute' || Object.keys(styles).some(k => k.startsWith('margin'));
  // An image fill names the layer after the image's file name ("…/120/80" → "80").
  const src = styles.backgroundImage?.match(/url\(\s*['"]?([^'")]+)/)?.[1];
  const imageName = src && !src.startsWith('data:') && (ctx.assetNames?.[src] || decodeURIComponent(src.split(/[?#]/)[0].split('/').filter(Boolean).pop() || ''));
  return fixShrink({ id: ctx.newId(), type: container ? 'frame' : 'rectangle', name: name || imageName || (container ? 'Frame' : 'Rectangle'), styles, children: [] }, parent);
}

// A child with a fixed px size along its flex parent's main axis does not shrink.
export function fixShrink(node, parent) {
  const p = parent?.styles || {};
  if (!/flex/.test(p.display || '') || node.styles.flexShrink !== undefined || node.styles.flex !== undefined || node.styles.position === 'absolute') return node;
  const column = /column/.test(p.flexDirection || '');
  const main = column ? node.styles.height : node.styles.width;
  if (node.type === 'svg' || /^[\d.]+px$/.test(main || '')) node.styles.flexShrink = '0';
  return node;
}

function imageNode(el, ctx, styles, name, parent) {
  const src = el.getAttribute('src') || '';
  if (!/^(https?:\/\/|data:image\/(png|jpe?g|gif|webp|avif|svg\+xml);base64,|\/assets\/)/i.test(src)) {
    ctx.warnings.push('<img> skipped: src must be an https URL, a data:image URL, or sheet-asset:///absolute/path');
    return null;
  }
  const fit = styles.objectFit; delete styles.objectFit;
  const position = styles.objectPosition; delete styles.objectPosition;
  return fixShrink({
    id: ctx.newId(), type: 'frame', name: name || el.getAttribute('alt') || 'Image', alt: el.getAttribute('alt') || '',
    styles: { ...styles, backgroundImage: `url(${src})`, backgroundSize: fit === 'cover' ? 'cover' : fit === 'contain' ? 'contain' : '100% 100%', backgroundPosition: position || '50%', backgroundRepeat: 'no-repeat' },
    children: [],
  }, parent);
}

function svgNode(el, ctx, styles, name, parent) {
  // Ids are made unique per write: "_" + 6 random base-36 characters + an index.
  const idMap = new Map();
  let n = 0;
  // (An exact copy keeps the source's ids, which are already unique.)
  for (const node of el.querySelectorAll('[id]')) idMap.set(node.getAttribute('id'), ctx.keepSvgIds ? node.getAttribute('id') : `_${Math.random().toString(36).slice(2, 8).padEnd(6, '0')}${n++}`);
  const rewrite = v => v.replace(/url\(\s*#([^)\s]+)\s*\)/g, (m, id) => idMap.has(id) ? `url(#${idMap.get(id)})` : m).replace(/^#(.+)$/, (m, id) => idMap.has(id) ? `#${idMap.get(id)}` : m);
  const rootOrder = []; // the root's attributes as written, in order (the export keeps this order)
  const serialize = (node, root) => {
    if (node.nodeType === 3) return esc(node.textContent);
    if (node.nodeType !== 1) return '';
    const tag = node.localName.toLowerCase();
    if (!SVG_TAGS.has(tag)) return '';
    const attrs = [];
    for (const a of node.attributes) {
      const key = a.name.toLowerCase();
      if (key.startsWith('on') || key === 'style' && /url\((?!\s*#)/i.test(a.value)) continue;
      if ((key === 'href' || key === 'xlink:href') && !/^(#|data:image\/)/.test(a.value)) continue;
      if (root && !['style', 'class', 'layer-name'].includes(key)) rootOrder.push([SVG_CASE[key] || a.name, a.value]);
      if (root && ['width', 'height', 'style', 'class', 'layer-name', 'xmlns'].includes(key)) continue;
      // Paint colors are stored as 6/8-digit uppercase hex, like CSS colors (#000 → #000000).
      const value = /^(fill|stroke|stop-color|flood-color|lighting-color|color)$/.test(key) ? a.value.replace(/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i, (_, h) => '#' + (h.length <= 4 ? [...h].map(c => c + c).join('') : h).toUpperCase()) : a.value;
      attrs.push(`${SVG_CASE[key] || a.name}="${esc(key === 'id' ? idMap.get(value) || value : rewrite(value))}"`);
    }
    const inner = [...node.childNodes].map(c => serialize(c, false)).join('');
    const t = SVG_CASE[tag] || tag;
    return root ? { attrs: attrs.join(' '), inner } : `<${t}${attrs.length ? ' ' + attrs.join(' ') : ''}>${inner}</${t}>`;
  };
  const { attrs, inner } = serialize(el, true);
  const width = el.getAttribute('width'), height = el.getAttribute('height');
  const svgStyles = { ...styles };
  if (width && !svgStyles.width) svgStyles.width = /^\d+(\.\d+)?$/.test(width) ? `${width}px` : width;
  if (height && !svgStyles.height) svgStyles.height = /^\d+(\.\d+)?$/.test(height) ? `${height}px` : height;
  // styleSize: the size was set as CSS (the export then also writes it in the style).
  return fixShrink({ id: ctx.newId(), type: 'svg', name: name || 'SVG', styles: svgStyles, svg: { attrs, inner, rootOrder, ...(styles.width || styles.height ? { styleSize: true } : {}) }, children: [] }, parent);
}

function cloneNode(el, ctx) {
  const source = ctx.findNode(el.getAttribute('node-id'));
  if (!source) { ctx.warnings.push(`x-sheet-clone: node ${el.getAttribute('node-id')} not found`); return null; }
  const copy = structuredClone(source);
  const reid = n => { n.id = ctx.newId(); n.children?.forEach(reid); };
  reid(copy);
  delete copy.artboard;
  if (copy.type === 'artboard') copy.type = 'frame';
  Object.assign(copy.styles, ownStyles(el, ctx));
  if (el.getAttribute('layer-name')) copy.name = el.getAttribute('layer-name');
  return copy;
}
