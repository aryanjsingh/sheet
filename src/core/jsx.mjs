// Node tree → React JSX, as inline styles or Tailwind classes (arbitrary values where needed).
import { fontStack, isDefault } from './css.mjs';
import { tailwindFor } from './tailwind.mjs';
import { PRESENTATION, PAINT_ORDER, SHAPES, svgInner } from './svg.mjs';

const ROOT_DEFAULTS = { fontSynthesis: 'none', WebkitFontSmoothing: 'antialiased', MozOsxFontSmoothing: 'grayscale', overflowWrap: 'anywhere' };

// Styles as exported: boxSizing on every element, root rendering defaults, the font
// fallback stack, text's default white-space omitted (inline styles sort keys case-insensitively).
// The exported root loses its own placement; a layer with absolute children becomes their
// containing block; the text rendering defaults only appear when the subtree has text, and the
// root's line font (12px/16px) only when it holds inline-level layers.
const hasText = n => n.type === 'text' || (n.children || []).some(c => !c.hidden && hasText(c));
// Inline-level layers sit on a line whose height comes from the inherited font (12px/16px).
const hasInline = n => (n.children || []).some(c => !c.hidden && (/^inline/.test(c.styles.display || '') || hasInline(c)));
function exportStyles(node, root, inFlowAfterAbsolute = false) {
  const s = { boxSizing: 'border-box', ...node.styles };
  for (const [k, v] of Object.entries(s)) if (isDefault(k, v)) delete s[k];
  if (node.type === 'artboard') {
    delete s.left; delete s.top;
    // A board's size is left out of the export when the board sits on the canvas at a fixed size
    // (stored position: absolute, pixel width and height); jsxSize can override this per board.
    const omitSize = node.jsxSize === false || (node.jsxSize === undefined && s.position === 'absolute' && /px$/.test(s.width || '') && /px$/.test(s.height || ''));
    if (omitSize) { delete s.width; delete s.height; }
  }
  // (A root that is the containing block for its layers keeps position: relative.)
  if (root) for (const k of ['position', 'left', 'top', 'right', 'bottom', 'inset', 'zIndex']) if (k !== 'position' || s.position !== 'relative') delete s[k];
  if (!s.position && (node.children || []).some(c => !c.hidden && c.styles.position === 'absolute')) s.position = 'relative';
  if (!s.position && inFlowAfterAbsolute) s.position = 'relative';
  if (s.fontFamily) s.fontFamily = fontStack(s.fontFamily);
  if (node.type === 'text' && /^pre(-wrap)?$/.test(s.whiteSpace || '') && !node.text.includes('\n')) delete s.whiteSpace;
  if (root && node.type !== 'text' && hasText(node)) Object.assign(s, ROOT_DEFAULTS);
  if (root && node.type !== 'text' && hasInline(node)) { s.fontSize ??= '12px'; s.lineHeight ??= '16px'; }
  return s;
}
const sorted = s => Object.fromEntries(Object.entries(s).sort(([a], [b]) => a.toLowerCase().localeCompare(b.toLowerCase())));

const jsString = v => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const jsValue = (k, v) => typeof v === 'number' ? String(v) : k === 'fontWeight' && /^\d+$/.test(String(v)) ? Number(v) : jsString(v);
const camelAttr = name => name === 'class' ? 'className' : name.includes(':') ? name : name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

// ---- minimal parser for Sheet's own serialized SVG markup ----
function parseSVG(markup) {
  const root = { children: [] }, stack = [root];
  const re = /<(\/?)([A-Za-z][\w:.-]*)((?:\s+[^\s=>\/]+="[^"]*")*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(markup))) {
    if (m[5] !== undefined) { if (m[5].trim()) stack.at(-1).children.push(m[5]); continue; }
    const [, close, tag, attrText, selfClose] = m;
    if (close) { stack.pop(); continue; }
    const attrs = [...attrText.matchAll(/([^\s=]+)="([^"]*)"/g)].map(([, k, v]) => [k, v]);
    const el = { tag, attrs, children: [] };
    stack.at(-1).children.push(el);
    if (!selfClose) stack.push(el);
  }
  return root.children;
}
const cssObject = css => Object.fromEntries(String(css).split(';').map(d => d.split(':')).filter(([k, v]) => k?.trim() && v !== undefined).map(([k, ...v]) => [k.trim().replace(/-([a-z])/g, (_, c) => c.toUpperCase()), v.join(':').trim()]));
const RAW_TAGS = new Set(['defs', 'linearGradient', 'radialGradient', 'clipPath', 'mask', 'pattern', 'filter', 'symbol', 'title', 'desc', 'style']);
const rawSVG = el => typeof el === 'string' ? el : `<${el.tag}${el.attrs.map(([k, v]) => ` ${k}="${v}"`).join('')}${el.children.length ? `>${el.children.map(rawSVG).join('')}</${el.tag}>` : '/>'}`;

function svgJSX(node, pad, styleAttr) {
  const rootAttrs = [...node.svg.attrs.matchAll(/([^\s=]+)="([^"]*)"/g)].map(([, k, v]) => [k, v]);
  const pushed = rootAttrs.filter(([k]) => PRESENTATION.includes(k));
  const kept = rootAttrs.filter(([k]) => !PRESENTATION.includes(k) && k !== 'xmlns');
  const w = parseFloat(node.styles.width), h = parseFloat(node.styles.height);
  // With the root's original attribute order known, write it as-is (width/height follow the layer's
  // size unless the size was set as a style); otherwise width, height, then the rest.
  const order = node.svg.rootOrder?.filter(([k]) => !PRESENTATION.includes(k));
  const head = order
    ? `${order.map(([k, v]) => ` ${k === 'xmlns' ? 'xmlns' : camelAttr(k)}="${k === 'width' && !node.svg.styleSize && Number.isFinite(w) ? w : k === 'height' && !node.svg.styleSize && Number.isFinite(h) ? h : v}"`).join('')}${order.some(([k]) => k === 'xmlns') ? '' : ' xmlns="http://www.w3.org/2000/svg"'}`
    : `${Number.isFinite(w) ? ` width="${w}"` : ''}${Number.isFinite(h) ? ` height="${h}"` : ''}${kept.map(([k, v]) => ` ${camelAttr(k)}="${v}"`).join('')} xmlns="http://www.w3.org/2000/svg"`;
  const child = (el, depth) => {
    const p = ' '.repeat(pad + 2 + depth * 2);
    if (typeof el === 'string') return `${p}${el.trim()}`;
    if (RAW_TAGS.has(el.tag)) return `${p}${rawSVG(el)}`;
    // Shapes are written canonically: geometry first, then paint in a fixed order; an unset fill
    // becomes an explicit #000000 and the default stroke-width 1 is dropped (probed).
    const own = new Set(el.attrs.map(([k]) => k));
    const paint = new Map([...el.attrs.filter(([k]) => PAINT_ORDER.includes(k)), ...(depth === 0 ? pushed.filter(([k]) => !own.has(k) && PAINT_ORDER.includes(k)) : [])]);
    const extraPushed = depth === 0 ? pushed.filter(([k]) => !own.has(k) && !PAINT_ORDER.includes(k)) : [];
    if (depth === 0 && SHAPES.has(el.tag) && !paint.has('fill')) paint.set('fill', '#000000');
    if (paint.get('stroke-width') === '1') paint.delete('stroke-width');
    // An element's CSS style (and an opacity attribute) is written as a JSX style object, last.
    const opacity = el.attrs.find(([k]) => k === 'opacity')?.[1];
    const style = { ...cssObject(el.attrs.find(([k]) => k === 'style')?.[1] || ''), ...(opacity !== undefined ? { opacity } : {}) };
    const attrs = [...el.attrs.filter(([k]) => !PAINT_ORDER.includes(k) && k !== 'opacity' && k !== 'style'), ...extraPushed, ...PAINT_ORDER.filter(k => paint.has(k)).map(k => [k, paint.get(k)])];
    const styleAttr = Object.keys(style).length ? ` style={{ ${Object.entries(style).map(([k, v]) => `${k}: ${jsString(v)}`).join(', ')} }}` : '';
    const open = `${p}<${el.tag}${attrs.map(([k, v]) => ` ${camelAttr(k)}="${v}"`).join('')}${styleAttr}`;
    return el.children.length ? `${open}>\n${el.children.map(c => child(c, depth + 1)).join('\n')}\n${p}</${el.tag}>` : `${open} />`;
  };
  const kids = parseSVG(svgInner(node));
  return `${' '.repeat(pad)}<svg${head}${styleAttr}>${kids.length ? `\n${kids.map(c => child(c, 0)).join('\n')}\n${' '.repeat(pad)}` : ''}</svg>`;
}

export function toJSX(node, { format = 'tailwind' } = {}) {
  // When an absolute layer precedes an in-flow sibling, every in-flow sibling becomes
  // position: relative so the export keeps the canvas stacking order.
  const stacked = parent => {
    const kids = (parent.children || []).filter(c => !c.hidden);
    const firstAbs = kids.findIndex(c => c.styles.position === 'absolute');
    return firstAbs >= 0 && kids.slice(firstAbs).some(c => c.styles.position !== 'absolute');
  };
  const walk = (n, pad, root, lift = false) => {
    // Inline styles are written sorted; Tailwind classes follow the stored order.
    const stored = exportStyles(n, root, lift && n.styles.position !== 'absolute');
    const styles = format === 'inline-styles' ? sorted(stored) : stored;
    let attr;
    if (format === 'inline-styles') attr = ` style={{ ${Object.entries(styles).map(([k, v]) => `${k}: ${jsValue(k, v)}`).join(', ')} }}`;
    else { const { className, rest } = tailwindFor(n, styles, { root }); attr = `${className ? ` className="${className}"` : ''}${Object.keys(rest).length ? ` style={{ ${Object.entries(rest).map(([k, v]) => `${k}: ${jsValue(k, v)}`).join(', ')} }}` : ''}`; }
    const p = ' '.repeat(pad);
    if (n.type === 'svg') {
      // An SVG's own styles are written in stored order; width/height appear only if they were set as styles.
      const svgStyles = Object.fromEntries(Object.entries(n.styles).filter(([k, v]) => k !== 'boxSizing' && !isDefault(k, v) && (n.svg.styleSize || !['width', 'height'].includes(k))));
      // An SVG's own styles stay inline in both formats.
      const svgAttr = Object.keys(svgStyles).length ? ` style={{ ${Object.entries(svgStyles).map(([k, v]) => `${k}: ${jsValue(k, v)}`).join(', ')} }}` : '';
      return svgJSX(n, pad, svgAttr);
    }
    if (n.type === 'svg-element') {
      // An SVG element exported on its own: its geometry attributes and its layer styles (paint
      // and definitions belong to the enclosing SVG).
      const own = (n.attrs || []).filter(([k]) => !PRESENTATION.includes(k)).map(([k, v]) => ` ${camelAttr(k)}="${v}"`).join('');
      const styleAttr = format === 'inline-styles' ? attr : ` className="${tailwindFor(n, styles, { root }).className}"`;
      const kids = (n.children || []).filter(c => !c.hidden);
      if (n.content) return `${p}<${n.tag}${own}${styleAttr}>\n${p}  ${n.content.replace(/<[^>]+>/g, '').trim()}\n${p}</${n.tag}>`;
      if (!kids.length) return `${p}<${n.tag}${own}${styleAttr} />`;
      return `${p}<${n.tag}${own}${styleAttr}>\n${kids.map(c => walk(c, pad + 2, false)).join('\n')}\n${p}</${n.tag}>`;
    }
    const aria = n.alt ? ` role="img" aria-label=${JSON.stringify(n.alt)}` : '';
    // Text is written verbatim (a compile step can escape {{tokens}} itself).
    if (n.type === 'text') return `${p}<div${attr}${aria}>\n${p}  ${n.text.split('\n').join('<br />')}\n${p}</div>`;
    const kids = (n.children || []).filter(c => !c.hidden);
    if (!kids.length) return `${p}<div${attr}${aria} />`;
    const liftKids = stacked(n);
    return `${p}<div${attr}${aria}>\n${kids.map(c => walk(c, pad + 2, false, liftKids)).join('\n')}\n${p}</div>`;
  };
  // A lone element with no children comes out bare.
  const bare = node.type !== 'text' && node.type !== 'svg' && !(node.children || []).some(c => !c.hidden);
  return bare ? walk(node, 0, true) : `(\n${walk(node, 4, true)}\n  )`;
}
