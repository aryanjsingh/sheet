// CSS helpers shared by the server and the browser editor. No Node or DOM dependencies.
import { normalizeBackgroundImage, parseColor, splitCommas, toHex } from './gradient.mjs';

export const camel = name => name.startsWith('--') ? name : name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
export const kebab = name => name.startsWith('--') ? name : name.replace(/[A-Z]/g, c => '-' + c.toLowerCase()).replace(/^(webkit|moz|ms)-/, '-$1-');

// Split a declaration block on semicolons that are not inside parentheses or quotes,
// so values like url(data:image/png;base64,...) survive.
export function parseDeclarations(text = '') {
  const out = [];
  let depth = 0, quote = null, start = 0;
  const push = end => {
    const chunk = text.slice(start, end);
    const colon = chunk.indexOf(':');
    if (colon > 0) {
      const name = chunk.slice(0, colon).trim();
      const value = chunk.slice(colon + 1).trim().replace(/\s*!important$/i, '');
      if (name && value) out.push([name.startsWith('--') ? name : name.toLowerCase(), value]);
    }
    start = end + 1;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote && text[i - 1] !== '\\') quote = null; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === ';' && depth === 0) push(i);
  }
  push(text.length);
  return out;
}

const UNITLESS = new Set(['opacity', 'zIndex', 'fontWeight', 'flex', 'flexGrow', 'flexShrink', 'order', 'lineHeight', 'scale', 'aspectRatio', 'gridRow', 'gridColumn']);
const UNSAFE = /expression\s*\(|javascript:|vbscript:|@import|<\/?\w|behavior\s*:|-moz-binding/i;

export function assertSafeValue(name, value) {
  if (!/^--[\w-]+$|^-?[a-zA-Z][\w-]*$/.test(name) || name === '__proto__') throw Error(`Invalid CSS property "${name}"`);
  if (UNSAFE.test(value)) throw Error(`Unsafe CSS value for ${name}`);
  for (const [, url] of value.matchAll(/url\(\s*['"]?([^'")]*)['"]?\s*\)/gi)) {
    if (!/^(https?:|data:image\/|#|\/assets\/)/i.test(url.trim())) throw Error(`Unsupported url() in ${name}: use https or data:image URLs`);
  }
}

// Normalize one style object into the stored form: camelCase keys, px for bare numbers,
// uppercase 6-digit hex colors, oklab gradient interpolation, and top-left rotation.
export function normalizeStyles(input = {}) {
  const out = {};
  for (let [name, value] of Object.entries(input)) {
    if (value === undefined || value === null || value === '') continue;
    const key = camel(name.startsWith('--') ? name : name.toLowerCase().includes('-') ? name.toLowerCase() : name);
    if (typeof value === 'number') value = value !== 0 && !UNITLESS.has(key) && !key.startsWith('--') ? `${value}px` : String(value);
    value = String(value).trim();
    assertSafeValue(key, value);
    for (const [k, v] of Object.entries(expand(key, normalizeValue(value)))) Object.assign(out, canonical(k, v));
  }
  return out;
}

// Stored values: colors as uppercase hex (hex8 with alpha), shadows as
// "color x y blur [spread] [inset]", overflow hidden → clip, bare 0 → 0px, and text decoration
// lines with an explicit 1px thickness plus text-underline-position: from-font.
const LENGTH_KEYS = /^(width|height|minWidth|maxWidth|minHeight|maxHeight|top|left|right|bottom|inset|flexBasis|gap|rowGap|columnGap|padding\w*|margin\w*|border\w*Width|border\w*Radius|outlineWidth|outlineOffset|fontSize|textIndent|textUnderlineOffset|textDecorationThickness)$/;
const hexOf = v => { const c = parseColor(v); return c && !/^var\(/.test(v) ? toHex(c) : v; };
function shadow(value) {
  if (/^none$/i.test(value)) return value;
  return splitCommas(value).map(layer => {
    const t = splitTopLevel(layer);
    const inset = t.some(x => /^inset$/i.test(x));
    const lengths = t.filter(x => /^-?[\d.]+(px|em|rem)?$/.test(x)).map(x => /^-?[\d.]+$/.test(x) ? `${x}px` : x);
    const color = t.find(x => !/^inset$/i.test(x) && !/^-?[\d.]+(px|em|rem)?$/.test(x));
    return [color ? hexOf(color) : null, ...lengths, inset ? 'inset' : null].filter(Boolean).join(' ');
  }).join(', ');
}
function canonical(key, value) {
  if (key.startsWith('--')) return { [key]: value };
  if (/Color$|^color$/.test(key)) return { [key]: hexOf(value) };
  if (key === 'boxShadow' || key === 'textShadow') return { [key]: shadow(value) };
  if (/^overflow[XY]?$/.test(key) && value === 'hidden') return { [key]: 'clip' };
  if (LENGTH_KEYS.test(key)) return { [key]: value.split(/\s+/).map(v => v === '0' ? '0px' : v).join(' ') };
  if ((key === 'textDecoration' || key === 'textDecorationLine') && /(underline|line-through|overline)/.test(value)) {
    const out = { [key]: /\d/.test(value) ? value : `${value} 1px` };
    out.textUnderlinePosition = 'from-font';
    return out;
  }
  return { [key]: value };
}

export function normalizeValue(value) {
  return value
    .replace(/#([0-9a-f]{3,4})\b/gi, (_, h) => '#' + [...h].map(c => c + c).join('').toUpperCase())
    .replace(/#([0-9a-f]{6}|[0-9a-f]{8})\b/gi, (_, h) => '#' + h.toUpperCase())
    ;
}

// \`background\` split into longhands: color and image layers become longhands, \`center\` → 50%,
// a trailing \`auto\` size is dropped, and \`no-repeat\` is not kept.
function backgroundShorthand(value) {
  const layers = splitCommas(value);
  const images = [], out = {};
  let position, size, repeat;
  for (const [i, l] of layers.entries()) {
    const tokens = splitTopLevel(l);
    const rest = [];
    for (const t of tokens) {
      if (/^(url|(repeating-)?(linear|radial|conic)-gradient)\(/i.test(t)) images.push(t);
      else if (/^(repeat|no-repeat|repeat-x|repeat-y|space|round)$/i.test(t)) { if (i === 0) repeat = t; }
      else if (i === layers.length - 1 && parseColor(t)) out.backgroundColor = t;
      else if (/^var\(/.test(t) && i === layers.length - 1 && !images.length) out.backgroundColor = t;
      else if (/^(scroll|fixed|local|border-box|padding-box|content-box|text)$/i.test(t)) continue;
      else rest.push(t);
    }
    if (i === 0 && rest.length) {
      const joined = rest.join(' ');
      const [pos, sz] = joined.split('/').map(x => x.trim());
      if (pos) position = pos.split(/\s+/).map(p => p === 'center' ? '50%' : p).join(' ').replace(/^50% 50%$/, '50%');
      if (sz) size = sz.replace(/\s+auto$/, '');
    }
  }
  if (out.backgroundColor) out.backgroundColor = normalizeValue(out.backgroundColor);
  if (images.length) Object.assign(out, normalizeBackgroundImage(images.join(', ')));
  if (images.length && position) out.backgroundPosition = position;
  if (images.length && size) out.backgroundSize = size;
  if (images.length && repeat && repeat !== 'no-repeat') out.backgroundRepeat = repeat;
  return out;
}

// Shorthands that the inspector needs as longhands. Everything else is stored as written.
function expand(key, value) {
  if (key === 'background') return backgroundShorthand(value);
  if (key === 'backgroundImage') return normalizeBackgroundImage(value);
  if (key === 'border' || key === 'borderTop' || key === 'borderRight' || key === 'borderBottom' || key === 'borderLeft') {
    if (value === 'none' || value === '0') return { [key + 'Width']: '0px' };
    const parts = splitTopLevel(value);
    const width = parts.find(p => /^-?[\d.]+(px|em|rem)?$|^(thin|medium|thick)$/.test(p));
    const style = parts.find(p => /^(none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)$/.test(p));
    const color = parts.find(p => p !== width && p !== style);
    return { [key + 'Width']: width || '1px', [key + 'Style']: style || 'solid', ...(color ? { [key + 'Color']: color } : {}) };
  }
  if (key === 'transform') {
    const rotate = value.match(/^rotate\(\s*(-?[\d.]+deg)\s*\)$/i);
    if (rotate) return { rotate: rotate[1], transformOrigin: '0% 0%' };
  }
  if (key === 'rotate') return { rotate: value, transformOrigin: '0% 0%' };
  // No motion: animations and transitions are dropped, but the \`animation\` shorthand leaves the
  // three longhands it resets behind.
  if (key === 'animation') return { animationRangeEnd: 'normal', animationRangeStart: 'normal', animationTimeline: 'auto' };
  if (/^(animation|transition)/.test(key)) return {};
  if (ALIGN_KEYS.has(key)) return { [key]: value === 'flex-start' ? 'start' : value === 'flex-end' ? 'end' : value };
  return { [key]: value };
}
const ALIGN_KEYS = new Set(['alignItems', 'alignSelf', 'alignContent', 'justifyContent', 'justifyItems', 'justifySelf']);

// ---- Stored form ----
// Box values are kept as the smallest longhand set: uniform → padding, equal pairs →
// paddingBlock / paddingInline, otherwise individual sides; zero sides are dropped.
const ZERO = /^-?0(\.0+)?(px|em|rem|%)?$/;
const SIDES = ['Top', 'Right', 'Bottom', 'Left'];
const CORNERS = ['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft'];
function foldBox(styles, prefix) {
  const keys = Object.keys(styles).filter(k => k === prefix || k === prefix + 'Block' || k === prefix + 'Inline' || SIDES.some(s => k === prefix + s));
  if (!keys.length) return;
  const s = { Top: '0px', Right: '0px', Bottom: '0px', Left: '0px' };
  for (const k of keys) {
    const v = styles[k] === 'unset' || styles[k] === 'initial' ? '0px' : styles[k];
    delete styles[k];
    if (k === prefix) { const [t, r = t, b = t, l = r] = splitTopLevel(v); Object.assign(s, { Top: t, Right: r, Bottom: b, Left: l }); }
    else if (k === prefix + 'Block') { const [a, b = a] = splitTopLevel(v); s.Top = a; s.Bottom = b; }
    else if (k === prefix + 'Inline') { const [a, b = a] = splitTopLevel(v); s.Left = a; s.Right = b; }
    else s[k.slice(prefix.length)] = v;
  }
  const { Top: t, Right: r, Bottom: b, Left: l } = s;
  const put = (k, v) => { if (!ZERO.test(v)) styles[k] = v; };
  if (t === r && r === b && b === l) return put(prefix, t);
  if (t === b) put(prefix + 'Block', t); else { put(prefix + 'Top', t); put(prefix + 'Bottom', b); }
  if (l === r) put(prefix + 'Inline', l); else { put(prefix + 'Left', l); put(prefix + 'Right', r); }
}
function foldRadius(styles) {
  const keys = Object.keys(styles).filter(k => k === 'borderRadius' || CORNERS.some(c => k === `border${c}Radius`));
  if (!keys.length || String(styles.borderRadius || '').includes('/')) return;
  const c = { TopLeft: '0px', TopRight: '0px', BottomRight: '0px', BottomLeft: '0px' };
  for (const k of keys) {
    const v = styles[k] === 'unset' ? '0px' : styles[k];
    delete styles[k];
    if (k === 'borderRadius') { const [a, b = a, d = a, e = b] = splitTopLevel(v); Object.assign(c, { TopLeft: a, TopRight: b, BottomRight: d, BottomLeft: e }); }
    else c[k.slice(6, -6)] = v;
  }
  const values = Object.values(c);
  if (values.every(v => v === values[0])) { if (!ZERO.test(values[0])) styles.borderRadius = values[0]; return; }
  for (const k of CORNERS) if (!ZERO.test(c[k])) styles[`border${k}Radius`] = c[k];
}
// Values left out because they are the CSS default.
const DEFAULTS = {
  gap: ZERO, rowGap: ZERO, columnGap: ZERO, justifyContent: /^(start|normal)$/, alignItems: /^(normal|stretch)$/, alignContent: /^normal$/,
  flexDirection: /^row$/, flexWrap: /^nowrap$/, fontWeight: /^(400|normal)$/, fontStyle: /^normal$/, opacity: /^1(\.0+)?$/,
  textTransform: /^none$/, textDecoration: /^none$/, letterSpacing: /^(normal|0(px|em)?)$/, position: /^static$/,
  overflow: /^visible$/, flexGrow: /^0$/, rotate: /^0(deg)?$/, filter: /^none$/, boxShadow: /^none$/,
};
// Values left out of JSX exports because they are the CSS default.
export const isDefault = (k, v) => (k !== 'overflow' && (DEFAULTS[k]?.test(String(v)) ?? false)) || (k === 'textAlign' && /^(left|start)$/.test(String(v)))
  || (/^(padding|margin)(Top|Right|Bottom|Left|Block|Inline)?$|Radius$/.test(k) && ZERO.test(String(v)));

export function finalizeStyles(styles) {
  foldBox(styles, 'padding');
  foldBox(styles, 'margin');
  foldRadius(styles);
  for (const [k, re] of Object.entries(DEFAULTS)) if (styles[k] !== undefined && re.test(String(styles[k]))) delete styles[k];
  if (!styles.rotate && styles.transformOrigin === '0% 0%') delete styles.transformOrigin;
  for (const side of ['', 'Top', 'Right', 'Bottom', 'Left']) {
    if (styles[`border${side}Width`] !== undefined && ZERO.test(styles[`border${side}Width`])) for (const p of ['Width', 'Style', 'Color']) delete styles[`border${side}${p}`];
  }
  for (const k of Object.keys(styles)) if (styles[k] === 'unset' || styles[k] === 'initial' || styles[k] === undefined) delete styles[k];
  return styles;
}

export function splitTopLevel(value) {
  const parts = []; let depth = 0, cur = '';
  for (const c of value) {
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (/\s/.test(c) && depth === 0) { if (cur) parts.push(cur); cur = ''; } else cur += c;
  }
  if (cur) parts.push(cur);
  return parts;
}

export const styleText = styles => Object.entries(styles).map(([k, v]) => `${kebab(k)}:${v}`).join(';');

// Text properties live on Text nodes only. Frames never carry them:
// inherited values are resolved into each Text node at import time.
export const TEXT_PROPS = new Set(['color', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'wordSpacing', 'textAlign', 'textTransform', 'fontVariant', 'fontVariantNumeric', 'fontFeatureSettings', 'fontVariationSettings', 'fontStretch', 'textShadow', 'textWrap', 'textIndent', 'hyphens', 'whiteSpace', 'textDecoration', 'textDecorationLine', 'textDecorationColor', 'textDecorationStyle', 'textDecorationThickness', 'textUnderlineOffset', 'textUnderlinePosition', 'textOverflow', 'webkitLineClamp', 'WebkitLineClamp']);
export const INHERITED_TEXT_PROPS = new Set([...TEXT_PROPS].filter(p => !p.startsWith('textDecoration') && !['textOverflow', 'textUnderlineOffset', 'textUnderlinePosition', 'webkitLineClamp', 'WebkitLineClamp'].includes(p)));
// Styles that make a text element a box: its text is wrapped in a Frame when these are present.
export const BOX_PROPS = /^(padding|background|border|boxShadow|outline|backdropFilter|overflow)/;

// Default line height: 1.2 × font size, rounded up to the next even pixel.
export function defaultLineHeight(fontSize) {
  const px = parseFloat(fontSize);
  if (!Number.isFinite(px)) return '20px';
  const v = Math.ceil(px * 1.2);
  return `${v % 2 ? v + 1 : v}px`;
}

const GENERIC = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace', 'ui-rounded', 'emoji', 'math', 'inherit', 'initial']);
export function fontFamilies(value = '') {
  return value.split(',').map(f => f.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
}
// Render a stored family with a fallback stack: "Inter", system-ui, sans-serif. A stack that names its own
// generic fallback keeps it ("Georgia", serif stays serif; plain sans-serif stays the browser's sans-serif).
export function fontStack(value) {
  if (/^\s*var\(/.test(String(value))) return String(value).trim(); // a token: keep the reference
  const families = fontFamilies(value);
  const quote = f => GENERIC.has(f.toLowerCase()) ? f : `"${f}"`;
  if (!families.length) return 'system-ui, sans-serif';
  if (families.some(f => GENERIC.has(f.toLowerCase()))) return families.map(quote).join(', ');
  return [...families.map(quote), 'system-ui', 'sans-serif'].join(', ');
}
export const isGenericFamily = f => GENERIC.has(String(f).toLowerCase());
