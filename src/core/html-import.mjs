// HTML → Sheet nodes. The import rules:
// - Text styles are inherited at import and baked into each Text node; Frames carry none.
// - Rich text is flattened into one Text node: an element whose children are text (with inline tags like
//   <span>/<strong> in it) keeps its text; the node takes the first color set in it, other span styles drop.
// - An element whose only content is one inline tag or any block, and any flex or grid container,
//   becomes a Frame; its inline children and loose text runs become inline-block Text nodes.
// - No browser default styles: <h1>, <p> are plain text (16px system-ui, weight 400, #000).
// - Default line height is 1.2 × font size rounded up to an even pixel.
// - A text element with box styles (padding, background, border…) becomes Frame + Text.
// - Empty elements become Rectangles.
// - Children with a fixed px size on the parent's main axis get flex-shrink: 0.
// - <img> becomes a Rectangle with a background image, named after its alt text or else its file name.
// - Form fields become an "Input" / "Text Area" / "Select" Frame with one clipped line of text.
// - <pre> and white-space: pre keep their spacing; non-wrapping text is sized to its content (max-content).
// - transform keeps only its rotation and translation; rotated layers turn about their center
//   (absolutely positioned ones about their top left).
// - var(--token, fallback) uses the fallback when the file has no such token.
// - SVG ids are made unique per write.
import { parseDeclarations, normalizeStyles, finalizeStyles, TEXT_PROPS, INHERITED_TEXT_PROPS, BOX_PROPS, defaultLineHeight } from './css.mjs';

const INLINE = new Set(['span', 'strong', 'em', 'b', 'i', 'a', 'small', 'code', 'sup', 'sub', 'mark', 'u', 's', 'label', 'abbr', 'cite', 'q', 'time', 'kbd', 'var', 'del', 'ins']);
const SKIP = new Set(['script', 'style', 'link', 'meta', 'iframe', 'object', 'embed', 'template', 'noscript', 'head', 'title', 'base', 'form', 'video', 'audio', 'canvas']);
const SVG_TAGS = new Set(['svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'defs', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'pattern', 'use', 'symbol', 'text', 'tspan', 'filter', 'fegaussianblur', 'feoffset', 'feblend', 'fecolormatrix', 'feflood', 'fecomposite', 'femerge', 'femergenode', 'image', 'title', 'desc']);
const SVG_CASE = { lineargradient: 'linearGradient', radialgradient: 'radialGradient', clippath: 'clipPath', fegaussianblur: 'feGaussianBlur', feoffset: 'feOffset', feblend: 'feBlend', fecolormatrix: 'feColorMatrix', feflood: 'feFlood', fecomposite: 'feComposite', femerge: 'feMerge', femergenode: 'feMergeNode', viewbox: 'viewBox', preserveaspectratio: 'preserveAspectRatio', gradientunits: 'gradientUnits', gradienttransform: 'gradientTransform', clippathunits: 'clipPathUnits', patternunits: 'patternUnits', stddeviation: 'stdDeviation', maskunits: 'maskUnits', 'xlink:href': 'href' };
const DEFAULT_TEXT = { color: '#000000', fontFamily: 'system-ui, sans-serif', fontSize: '16px', fontWeight: '400' };
// Layers named after the element they came from.
const TAG_NAMES = { button: 'Button' };

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/**
 * @param {Element} body  parsed container whose children are the HTML to import
 * @param {object} ctx    { newId(), findNode(id), parentStyles, warnings: [] }
 */
export function importHTML(body, ctx) {
  ctx.warnings ||= [];
  ctx.count = 0;
  const parent = { styles: ctx.parentStyles || { display: 'flex', flexDirection: 'column' } };
  return [...body.childNodes].map(el => convert(el, {}, parent, ctx)).flat().filter(Boolean);
}

// var(--name, fallback) → fallback when the file has no --name token.
function resolveFallbacks(value, ctx) {
  if (!ctx.tokenNames) return value;
  let out = value, prev;
  do { prev = out; out = out.replace(/var\(\s*(--[\w-]+)\s*,\s*([^()]*(?:\([^()]*\)[^()]*)*)\)/g, (m, name, fb) => ctx.tokenNames.has(name) ? m : fb.trim()); } while (out !== prev);
  return out;
}

function ownStyles(el, ctx) {
  const decls = parseDeclarations(el.getAttribute('style') || '').map(([k, v]) => [k, resolveFallbacks(v, ctx)]);
  try { return finalizeStyles(normalizeStyles(Object.fromEntries(decls))); }
  catch (e) { ctx.warnings.push(`${el.localName}: ${e.message} (element skipped styles)`); return {}; }
}

function convert(el, inherited, parent, ctx, depth = 0) {
  if (++ctx.count > 20000 || depth > 120) throw Error('HTML exceeds 20,000 nodes or 120 levels of nesting');
  if (el.nodeType === 3) {
    // A loose run of text between elements is its own inline-block Text node.
    const text = collapse(el.textContent);
    return text.trim() ? textNode(ctx, text.trim(), inherited, { display: 'inline-block' }, parent) : null;
  }
  if (el.nodeType !== 1) return null;
  const tag = el.localName.toLowerCase();
  if (SKIP.has(tag)) { if (tag !== 'style') ctx.warnings.push(`<${tag}> is not supported and was removed`); return null; }
  if (tag === 'x-sheet-clone') return cloneNode(el, ctx);

  // Rows written straight into a <table> sit in a table body, as a browser parses them.
  if (tag === 'table' && [...el.children].some(c => c.localName === 'tr')) {
    const body = el.ownerDocument.createElement('tbody');
    for (const c of [...el.childNodes]) if (c.nodeType === 1 && c.localName === 'tr') body.appendChild(c);
    el.appendChild(body);
  }
  const own = ownStyles(el, ctx);
  const name = el.getAttribute('layer-name') || el.getAttribute('data-name') || TAG_NAMES[tag];
  const textStyles = { ...inherited };
  for (const [k, v] of Object.entries(own)) if (INHERITED_TEXT_PROPS.has(k)) textStyles[k] = v;
  const boxStyles = Object.fromEntries(Object.entries(own).filter(([k]) => !TEXT_PROPS.has(k)));
  const decoration = Object.fromEntries(Object.entries(own).filter(([k]) => TEXT_PROPS.has(k) && !INHERITED_TEXT_PROPS.has(k)));
  placement(boxStyles);

  if (tag === 'svg') return svgNode(el, ctx, boxStyles, name, parent);
  if (tag === 'img') return imageNode(el, ctx, boxStyles, name, parent);
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return formNode(el, tag, ctx, boxStyles, textStyles, name, parent);
  if (tag === 'br' || tag === 'hr') {
    if (tag === 'hr') return fixShrink({ id: ctx.newId(), type: 'rectangle', name: name || 'Divider', styles: { height: '1px', backgroundColor: '#E5E5E5', ...boxStyles }, children: [] }, parent);
    return null;
  }

  const kids = [...el.childNodes].filter(c => !(c.nodeType === 3 && !c.textContent.trim() && !/ /.test(c.textContent)) && c.nodeType !== 8);
  // Children of a flex or grid container are separate items (as in CSS), not one run of rich text;
  // so is a lone inline child of an element with no text of its own.
  const layoutContainer = /^(inline-)?(flex|grid)$/.test(boxStyles.display || '') && el.children.length > 0;
  const ownText = [...el.childNodes].some(c => c.nodeType === 3 && c.textContent.trim());
  if (!layoutContainer && isTextOnly(el) && (ownText || el.children.length !== 1)) {
    const pre = tag === 'pre' || /^pre/.test(textStyles.whiteSpace || '');
    const text = flattenText(el, pre);
    if (!text.trim()) return emptyNode(ctx, name, boxStyles, parent);
    // Rich text takes the first color set in it: the element's own, or else its first colored span.
    if (!own.color) { const c = firstColor(el, ctx); if (c) textStyles.color = c; }
    // Non-wrapping text with a set width keeps that width on a wrapper Frame.
    const hasBox = Object.keys(boxStyles).some(k => BOX_PROPS.test(k)) || (textStyles.whiteSpace === 'nowrap' && boxStyles.width && boxStyles.width !== 'max-content');
    if (!hasBox) {
      // Plain text element: layout/position styles stay on the Text node itself.
      const node = textNode(ctx, text, textStyles, { ...boxStyles, ...decoration }, parent, name);
      if (INLINE.has(tag) && tag !== 'label' && !boxStyles.display) node.styles.display = 'inline-block';
      return node;
    }
    const frame = fixShrink({ id: ctx.newId(), type: 'frame', name: name || 'Frame', styles: boxStyles, children: [] }, parent);
    // A flex element's display stays on its Text (an inline one's Text is inline-block); aligned text is
    // centered/ended in the wrapper.
    const display = /^inline/.test(boxStyles.display || '') ? 'inline-block' : /flex/.test(boxStyles.display || '') ? 'flex' : null;
    const text2 = textNode(ctx, text, textStyles, { ...decoration, ...(display ? { display } : {}) }, frame);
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
  // A frame holding absolutely positioned layers is their containing block.
  if (!frame.styles.position && children.some(c => c.styles.position === 'absolute')) frame.styles.position = 'relative';
  return frame;
}

function isTextOnly(el) {
  return [...el.childNodes].every(c => c.nodeType === 3 || c.nodeType === 8 || (c.nodeType === 1 && (c.localName === 'br' || (INLINE.has(c.localName) && isTextOnly(c)))));
}
function firstColor(el, ctx) {
  for (const c of el.querySelectorAll('*')) {
    const color = parseDeclarations(c.getAttribute('style') || '').find(([k]) => k.toLowerCase() === 'color')?.[1];
    if (color) { try { return normalizeStyles({ color: resolveFallbacks(color, ctx) }).color; } catch { return null; } }
  }
  return null;
}

// The text of an element: <br> as a line break; whitespace collapsed unless it's preformatted.
function flattenText(el, pre = false) {
  let out = '';
  const walk = node => {
    for (const c of node.childNodes) {
      if (c.nodeType === 3) out += pre ? c.textContent : collapse(c.textContent);
      else if (c.nodeType === 1 && c.localName === 'br') out += '\n';
      else if (c.nodeType === 1) walk(c);
    }
  };
  walk(el);
  if (pre) return out.replace(/^\n/, '');
  return out.split('\n').map(line => line.replace(/ +/g, ' ').trim()).join('\n').replace(/^\n+|\n+$/g, '');
}
const collapse = s => s.replace(/[ \t\r\n\f]+/g, ' ');

const ALIGN_JUSTIFY = { center: 'center', right: 'end', end: 'end' };

function textNode(ctx, text, textStyles, extra, parent, name) {
  const styles = { ...DEFAULT_TEXT, ...textStyles, ...extra };
  if (!styles.lineHeight) styles.lineHeight = defaultLineHeight(styles.fontSize);
  // Non-wrapping text sizes to its content (width: max-content) and keeps its spaces: white-space pre,
  // or pre-wrap as an item of a flex row. Aligned text becomes a wrapping flex row.
  if (styles.whiteSpace === 'nowrap' || styles.whiteSpace === 'pre') {
    styles.width = 'max-content';
    const row = /flex/.test(parent?.styles?.display || '') && !/column/.test(parent?.styles?.flexDirection || '');
    styles.whiteSpace = row ? 'pre-wrap' : 'pre';
  }
  if (!styles.whiteSpace) styles.whiteSpace = 'pre-wrap';
  const justify = ALIGN_JUSTIFY[styles.textAlign];
  if (justify && !styles.display) Object.assign(styles, { display: 'flex', flexWrap: 'wrap', justifyContent: justify });
  const flat = text.replace(/\s*\n\s*/g, ' ').trim();
  const label = name || (flat.length > 20 ? flat.slice(0, 20) + '…' : flat);
  return fixShrink({ id: ctx.newId(), type: 'text', name: label, styles, text, children: [] }, parent);
}

// An image's layer name: its file name without the extension ("…/120/photo.jpg" → "photo").
function imageName(src, ctx) {
  if (!src || src.startsWith('data:')) return '';
  const file = ctx.assetNames?.[src] || decodeURIComponent(src.split(/[?#]/)[0].split('/').filter(Boolean).pop() || '');
  return file.replace(/\.[a-z0-9]{2,5}$/i, '');
}

function emptyNode(ctx, name, styles, parent) {
  // Empty elements are Rectangles; an image fill names the layer after the image's file.
  const src = styles.backgroundImage?.match(/url\(\s*['"]?([^'")]+)/)?.[1];
  return fixShrink({ id: ctx.newId(), type: 'rectangle', name: name || imageName(src, ctx) || 'Rectangle', styles, children: [] }, parent);
}

// Form fields: a Frame named after the field, holding one clipped line of text (the value, or the
// placeholder at half opacity). Checkboxes and radio buttons are drawn as small controls.
function formNode(el, tag, ctx, boxStyles, textStyles, name, parent) {
  const type = (el.getAttribute('type') || 'text').toLowerCase();
  if (tag === 'input' && ['hidden', 'range', 'file', 'color', 'image', 'submit', 'reset', 'button'].includes(type)) return null;
  if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
    const checked = el.hasAttribute('checked'), radio = type === 'radio';
    const styles = { width: '13px', height: '13px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginTop: '3px', marginRight: '3px', ...(radio ? {} : { marginBottom: '3px' }), marginLeft: radio ? '5px' : '4px', borderRadius: radio ? 'calc(infinity * 1px)' : '2px', flexShrink: '0', backgroundColor: checked ? '#007AFF' : '#FFFFFF', borderWidth: '1px', borderStyle: 'solid', borderColor: checked ? '#007AFF' : '#C7C7C7', ...boxStyles };
    const box = { id: ctx.newId(), type: checked ? 'frame' : 'rectangle', name: name || 'Input', styles, children: [] };
    if (checked) box.children.push(radio
      ? { id: ctx.newId(), type: 'rectangle', name: 'Rectangle', styles: { width: '7px', height: '7px', borderRadius: 'calc(infinity * 1px)', flexShrink: '0', backgroundColor: '#007AFF', outline: '2px solid #FFFFFF' }, children: [] }
      : { id: ctx.newId(), type: 'rectangle', name: 'Rectangle', styles: { width: '5px', height: '9px', marginBottom: '2px', rotate: '45deg', flexShrink: '0', borderBottomWidth: '2px', borderBottomStyle: 'solid', borderBottomColor: '#FFFFFF', borderRightWidth: '2px', borderRightStyle: 'solid', borderRightColor: '#FFFFFF', transformOrigin: '50% 50%' }, children: [] });
    return box;
  }
  const value = tag === 'select' ? ([...el.querySelectorAll('option')].find(o => o.hasAttribute('selected')) || el.querySelector('option'))?.textContent.trim() || ''
    : tag === 'textarea' ? el.textContent : el.getAttribute('value') || '';
  const placeholder = !value && el.getAttribute('placeholder') || '';
  const outer = fixShrink({ id: ctx.newId(), type: 'frame', name: name || { input: 'Input', textarea: 'Text Area', select: 'Select' }[tag], styles: { ...(tag === 'textarea' ? {} : { display: 'flex', alignItems: 'center' }), ...boxStyles }, children: [] }, parent);
  const inner = { id: ctx.newId(), type: 'frame', name: 'Frame', styles: { height: 'fit-content', width: '100%', ...(placeholder ? { opacity: '0.5' } : {}), overflow: 'clip' }, children: [] };
  const line = value || placeholder;
  if (line) inner.children.push(textNode(ctx, line, textStyles, { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: '1', overflow: 'hidden' }, inner));
  outer.children.push(inner);
  return outer;
}

// A child with a fixed px size along its flex parent's main axis does not shrink.
// Placement as stored: position: relative only where it holds absolutely positioned layers (added
// once the children are known); an absolute layer's margins move into its offsets; a gradient
// under a border starts at the border edge.
function placement(styles) {
  if (styles.position === 'relative' && !['top', 'right', 'bottom', 'left'].some(k => styles[k])) delete styles.position;
  if (styles.position === 'absolute') {
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
      const margin = styles['margin' + side], key = side.toLowerCase();
      if (margin === undefined) continue;
      delete styles['margin' + side];
      if (/^-?[\d.]+px$/.test(margin) && /^-?[\d.]+px$/.test(styles[key] || '')) styles[key] = `${parseFloat(styles[key]) + parseFloat(margin)}px`;
    }
  }
  if (/gradient/.test(styles.backgroundImage || '') && Object.keys(styles).some(k => /^border(Top|Right|Bottom|Left)?Width$/.test(k)) && !styles.backgroundOrigin) styles.backgroundOrigin = 'border-box';
}

export function fixShrink(node, parent) {
  const p = parent?.styles || {};
  if (!/flex/.test(p.display || '') || node.styles.flexShrink !== undefined || node.styles.flexGrow !== undefined || node.styles.flexBasis !== undefined || node.styles.position === 'absolute') return node;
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
    id: ctx.newId(), type: 'rectangle', name: name || el.getAttribute('alt')?.trim() || imageName(src, ctx) || 'Rectangle', alt: el.getAttribute('alt') || '',
    styles: { ...styles, backgroundImage: `url(${src})`, backgroundSize: fit === 'cover' ? 'cover' : fit === 'contain' ? 'contain' : '100% 100%', backgroundPosition: position || '50%', ...(fit === 'cover' ? {} : { backgroundRepeat: 'no-repeat' }) },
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
