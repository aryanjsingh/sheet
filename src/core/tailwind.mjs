// Styles → Tailwind v4 classes (matched against reference exports of the benchmark boards): the ¼-rem spacing scale (pt-6.75, gap-px), named radii
// and text sizes with a line-height modifier (text-sm/4.5), arbitrary values in brackets, and
// gradients/rotation left as inline styles. Classes follow a fixed property order.

const SPECIAL = { '0px': '0', '1px': 'px', '100%': 'full', 'fit-content': 'fit', 'max-content': 'max', 'min-content': 'min', auto: 'auto', '100vw': 'screen', '100vh': 'screen' };
const trim = n => String(Math.round(n * 10000) / 10000);
// A length on the spacing scale (0.25rem steps), or an arbitrary value.
function space(v) {
  if (SPECIAL[v]) return SPECIAL[v];
  const m = String(v).match(/^(-?[\d.]+)px$/);
  if (m && Number.isInteger(+m[1])) return trim(+m[1] / 4); // whole pixels only: 34.5px stays arbitrary
  return token(v) || `[${String(v).replace(/\s+/g, '_')}]`;
}
// var(--color-brand) → "brand" for color utilities; any other variable → "(--name)".
function token(v, namespace) {
  const m = String(v).match(/^var\(--([\w-]+)\)$/);
  if (!m) return null;
  if (namespace && m[1].startsWith(`${namespace}-`)) return m[1].slice(namespace.length + 1);
  return `(--${m[1]})`;
}
const color = v => v === '#000000' ? 'black' : v === '#FFFFFF' ? 'white' : token(v, 'color') || `[${String(v).replace(/\s+/g, '_')}]`;
const arbitrary = (k, v) => `[${k.replace(/[A-Z]/g, c => '-' + c.toLowerCase()).replace(/^(webkit|moz|ms)-/, '-$1-')}:${String(v).replace(/\s+/g, '_')}]`;
const neg = (prefix, v) => /^-/.test(v) ? `-${prefix}-${space(v.slice(1))}` : `${prefix}-${space(v)}`;

const RADII = { '2px': 'xs', '4px': 'sm', '6px': 'md', '8px': 'lg', '12px': 'xl', '16px': '2xl', '24px': '3xl', '32px': '4xl', '9999px': 'full' };
const TEXT = { '12px': 'xs', '14px': 'sm', '16px': 'base', '18px': 'lg', '20px': 'xl', '24px': '2xl', '30px': '3xl', '36px': '4xl', '48px': '5xl', '60px': '6xl', '72px': '7xl', '96px': '8xl', '128px': '9xl' };
const WEIGHTS = { 100: 'thin', 200: 'extralight', 300: 'light', 400: 'normal', 500: 'medium', 600: 'semibold', 700: 'bold', 800: 'extrabold', 900: 'black' };
const TRACKING = { '-0.05em': 'tighter', '-0.025em': 'tight', '0em': 'normal', '0.025em': 'wide', '0.05em': 'wider', '0.1em': 'widest' };
const ALIGN = { start: 'start', end: 'end', center: 'center', 'flex-start': 'start', 'flex-end': 'end', baseline: 'baseline', stretch: 'stretch', 'space-between': 'between', 'space-around': 'around', 'space-evenly': 'evenly', normal: 'normal' };
const SIDE = { Top: 't', Right: 'r', Bottom: 'b', Left: 'l' };

// Class order: absolute placement, flex layout, size, flex item, padding, radius, overflow,
// gap, relative, effects, fill, border, transform. Text styles follow their box styles.
const BOX_ORDER = ['position:absolute', 'left', 'top', 'right', 'bottom', 'inset', 'zIndex', 'display', 'flexDirection', 'alignItems', 'justifyContent', 'flexWrap', 'justifyItems', 'alignSelf', 'alignContent',
  'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'flexGrow', 'flexBasis', 'flexShrink',
  'paddingTop', 'paddingBottom', 'paddingBlock', 'paddingRight', 'paddingLeft', 'paddingInline', 'padding', 'margin', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'marginBlock', 'marginInline',
  'borderRadius', 'borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius', 'overflow', 'overflowX', 'overflowY', 'gap', 'rowGap', 'columnGap', 'position',
  'boxShadow', 'opacity', 'mixBlendMode', 'filter', 'backdropFilter', 'backgroundColor', 'backgroundImage', 'backgroundSize', 'backgroundPosition', 'backgroundRepeat',
  'borderWidth', 'borderStyle', 'borderColor', 'borderTopWidth', 'borderTopStyle', 'borderTopColor', 'borderRightWidth', 'borderRightStyle', 'borderRightColor', 'borderBottomWidth', 'borderBottomStyle', 'borderBottomColor', 'borderLeftWidth', 'borderLeftStyle', 'borderLeftColor',
  'outlineWidth', 'outlineStyle', 'outlineColor', 'outlineOffset', 'transformOrigin', 'rotate', 'scale'];
const TEXT_FIRST = ['letterSpacing', 'textAlign', 'whiteSpace'];
const TEXT_LAST = ['fontFamily', 'fontStyle', 'fontWeight', 'display', 'justifyContent', 'flexWrap', 'textTransform', 'textUnderlinePosition', 'textDecoration', 'textDecorationColor', 'textShadow', 'color', 'fontSize', 'lineHeight'];

// Styles left inline in the Tailwind export.
const INLINE = new Set(['rotate', 'scale', 'backgroundImage']);

function classFor(k, v, s) {
  switch (k) {
    case 'display': return { flex: 'flex', block: 'block', 'inline-block': 'inline-block', 'inline-flex': 'inline-flex', grid: 'grid', none: 'hidden', inline: 'inline' }[v];
    case 'flexDirection': return { column: 'flex-col', row: 'flex-row', 'column-reverse': 'flex-col-reverse', 'row-reverse': 'flex-row-reverse' }[v];
    case 'flexWrap': return { wrap: 'flex-wrap', nowrap: 'flex-nowrap', 'wrap-reverse': 'flex-wrap-reverse' }[v];
    case 'alignItems': return ALIGN[v] && `items-${ALIGN[v]}`;
    case 'justifyContent': return ALIGN[v] && `justify-${ALIGN[v]}`;
    case 'justifyItems': return ALIGN[v] && `justify-items-${ALIGN[v]}`;
    case 'alignSelf': return ALIGN[v] && `self-${ALIGN[v]}`;
    case 'alignContent': return ALIGN[v] && `content-${ALIGN[v]}`;
    case 'flexGrow': return v === '1' ? 'grow' : v === '0' ? 'grow-0' : `grow-[${v}]`;
    case 'flexShrink': return v === '0' ? 'shrink-0' : v === '1' ? 'shrink' : `shrink-[${v}]`;
    case 'flexBasis': return `basis-${space(v)}`;
    case 'width': return `w-${space(v)}`;
    case 'height': return `h-${space(v)}`;
    case 'minWidth': return `min-w-${space(v)}`;
    case 'maxWidth': return `max-w-${space(v)}`;
    case 'minHeight': return `min-h-${space(v)}`;
    case 'maxHeight': return `max-h-${space(v)}`;
    case 'gap': return `gap-${space(v)}`;
    case 'rowGap': return `gap-y-${space(v)}`;
    case 'columnGap': return `gap-x-${space(v)}`;
    case 'padding': return /\s/.test(v) ? null : `p-${space(v)}`;
    case 'paddingInline': return `px-${space(v)}`;
    case 'paddingBlock': return `py-${space(v)}`;
    case 'paddingTop': return `pt-${space(v)}`;
    case 'paddingRight': return `pr-${space(v)}`;
    case 'paddingBottom': return `pb-${space(v)}`;
    case 'paddingLeft': return `pl-${space(v)}`;
    case 'margin': return /\s/.test(v) ? null : neg('m', v);
    case 'marginInline': return neg('mx', v);
    case 'marginBlock': return neg('my', v);
    case 'marginTop': return neg('mt', v);
    case 'marginRight': return neg('mr', v);
    case 'marginBottom': return neg('mb', v);
    case 'marginLeft': return neg('ml', v);
    case 'left': case 'top': case 'right': case 'bottom': case 'inset': return neg(k, v);
    case 'position': return ['absolute', 'relative', 'fixed', 'sticky', 'static'].includes(v) ? v : null;
    case 'zIndex': return /^-?\d+$/.test(v) ? (v.startsWith('-') ? `-z-${v.slice(1)}` : `z-${v}`) : null;
    case 'overflow': return `overflow-${v}`;
    case 'gridTemplateColumns': return `grid-cols-[${v.replace(/,\s*/g, ',').replace(/\s+/g, '_')}]`;
    case 'gridTemplateRows': return `grid-rows-[${v.replace(/,\s*/g, ',').replace(/\s+/g, '_')}]`;
    case 'backgroundOrigin': return { 'border-box': 'bg-origin-border', 'padding-box': 'bg-origin-padding', 'content-box': 'bg-origin-content' }[v];
    case 'overflowX': return `overflow-x-${v}`;
    case 'overflowY': return `overflow-y-${v}`;
    case 'overflowWrap': return { anywhere: 'wrap-anywhere', 'break-word': 'wrap-break-word', normal: 'wrap-normal' }[v];
    case 'borderRadius': return /\s/.test(v) ? null : RADII[v] ? `rounded-${RADII[v]}` : `rounded-${token(v, 'radius') || `[${v}]`}`;
    case 'borderTopLeftRadius': return `rounded-tl-${RADII[v] || `[${v}]`}`;
    case 'borderTopRightRadius': return `rounded-tr-${RADII[v] || `[${v}]`}`;
    case 'borderBottomRightRadius': return `rounded-br-${RADII[v] || `[${v}]`}`;
    case 'borderBottomLeftRadius': return `rounded-bl-${RADII[v] || `[${v}]`}`;
    case 'backgroundColor': return `bg-${color(v)}`;
    case 'opacity': { const pct = +v * 100; return Number.isInteger(Math.round(pct * 1e6) / 1e6) ? `opacity-${Math.round(pct)}` : `opacity-[${v}]`; }
    case 'transformOrigin': return { '0% 0%': 'origin-top-left', '50% 50%': 'origin-center', '100% 0%': 'origin-top-right', '0% 100%': 'origin-bottom-left', '100% 100%': 'origin-bottom-right' }[v] || `origin-[${v.replace(/\s+/g, '_')}]`;
    case 'color': return `text-${color(v)}`;
    case 'fontSize': {
      const size = TEXT[v] || token(v, 'text') || `[${v}]`;
      const lh = s.lineHeight;
      if (!lh) return `text-${size}`;
      if (/%$/.test(lh)) return `text-[${v}] leading-[${lh}]`;
      const m = lh.match(/^([\d.]+)px$/);
      const mod = m && Number.isInteger(+m[1]) ? trim(+m[1] / 4) : token(lh) || `[${lh}]`;
      return `text-${size}/${mod}`;
    }
    case 'lineHeight': return s.fontSize ? '' : `leading-${space(v)}`;
    case 'fontWeight': return WEIGHTS[v] ? `font-${WEIGHTS[v]}` : `font-[${v}]`;
    case 'fontFamily': return /^system-ui,\s*sans-serif$/.test(v) ? 'font-sans' : token(v, 'font') ? `font-${token(v, 'font')}` : `font-[${v.replace(/"/g, "'").replace(/,\s+/g, ',').replace(/ /g, '_')}]`;
    case 'fontStyle': return v === 'italic' ? 'italic' : v === 'normal' ? 'not-italic' : null;
    case 'letterSpacing': return `tracking-${TRACKING[v] || token(v, 'tracking') || `[${v}]`}`;
    case 'textAlign': return { left: 'text-left', center: 'text-center', right: 'text-right', justify: 'text-justify', start: 'text-start', end: 'text-end' }[v];
    case 'whiteSpace': return `whitespace-${v}`;
    case 'textTransform': return { uppercase: 'uppercase', lowercase: 'lowercase', capitalize: 'capitalize', none: 'normal-case' }[v];
    case 'borderWidth': case 'borderTopWidth': case 'borderRightWidth': case 'borderBottomWidth': case 'borderLeftWidth': {
      const side = SIDE[k.slice(6, -5)] ? `-${SIDE[k.slice(6, -5)]}` : '';
      if (v === '1px') return `border${side}`;
      const m = v.match(/^(\d+)px$/);
      return m ? `border${side}-${m[1]}` : null;
    }
    case 'borderStyle': case 'borderTopStyle': case 'borderRightStyle': case 'borderBottomStyle': case 'borderLeftStyle': {
      const side = SIDE[k.slice(6, -5)] ? `-${SIDE[k.slice(6, -5)]}` : '';
      return `border${side}-${v}`;
    }
    case 'borderColor': case 'borderTopColor': case 'borderRightColor': case 'borderBottomColor': case 'borderLeftColor': {
      const side = SIDE[k.slice(6, -5)] ? `-${SIDE[k.slice(6, -5)]}` : '';
      return `border${side}-${token(v, 'color') || `[${String(v).replace(/\s+/g, '_')}]`}`;
    }
    default: return null;
  }
}

export function tailwindFor(node, styles, { root = false } = {}) {
  const s = { ...styles };
  delete s.boxSizing;
  const rootLead = [], rootTail = [];
  if (root) {
    if (s.fontSynthesis) { rootLead.push(arbitrary('fontSynthesis', s.fontSynthesis)); delete s.fontSynthesis; }
    if (s.overflowWrap === 'anywhere') { rootLead.push('wrap-anywhere'); delete s.overflowWrap; }
    if (s.WebkitFontSmoothing === 'antialiased') rootTail.push('antialiased');
    delete s.WebkitFontSmoothing; delete s.MozOsxFontSmoothing;
    // A layer's line font (for inline-level children) closes its classes: text-xs/4.
    if (node.type !== 'text' && s.fontSize) { rootTail.push(classFor('fontSize', s.fontSize, s)); delete s.fontSize; delete s.lineHeight; }
  }
  const keys = Object.keys(s);
  const rank = k => {
    const box = k === 'position' && s.position === 'absolute' ? 0 : BOX_ORDER.indexOf(k);
    if (node.type !== 'text') return box >= 0 ? box : 500;
    if (TEXT_FIRST.includes(k)) return -10 + TEXT_FIRST.indexOf(k);
    if (TEXT_LAST.includes(k)) return 1000 + TEXT_LAST.indexOf(k);
    return box >= 0 ? box : 500;
  };
  const classes = [], rest = {};
  for (const k of keys.sort((a, b) => rank(a) - rank(b))) {
    const v = String(s[k]);
    if (INLINE.has(k) && !(k === 'backgroundImage' && !/gradient/.test(v))) { rest[k] = s[k]; continue; }
    const c = classFor(k, v, s);
    if (c === '') continue;
    classes.push(c || arbitrary(k, v));
  }
  return { className: [...rootLead, ...classes, ...rootTail].join(' '), rest };
}
