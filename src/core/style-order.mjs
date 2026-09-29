// The order a layer's styles are stored in (and exported in, as Tailwind classes). Properties
// written in the HTML keep their written order; the ones the import manages — padding, radius,
// overflow, gap, what it adds (position: relative, flex-shrink), text, effects, fills, borders,
// outline — follow in that fixed sequence.

const TEXT_ALWAYS = new Set(['whiteSpace', 'fontFamily', 'fontWeight', 'fontStyle', 'fontVariationSettings', 'textUnderlinePosition', 'textDecoration', 'textDecorationLine', 'textDecorationColor', 'textDecorationStyle', 'textDecorationThickness', 'textUnderlineOffset', 'textShadow', 'color']);
const TEXT_SEQUENCE = ['fontSize', 'width', 'whiteSpace', 'fontFamily', 'fontWeight', 'fontStyle', 'fontVariationSettings', 'lineHeight', 'display', 'justifyContent', 'flexWrap', 'textUnderlinePosition', 'textDecoration', 'textDecorationLine', 'textDecorationColor', 'textDecorationStyle', 'textDecorationThickness', 'textUnderlineOffset', 'textShadow', 'color'];
const CORNERS = ['borderRadius', 'borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius'];
const FILLS = ['backgroundColor', 'backgroundImage', 'backgroundSize', 'backgroundPosition', 'backgroundRepeat', 'backgroundOrigin', 'backgroundClip', 'backgroundBlendMode'];

// Where a managed key goes: [stage, position within the stage].
function managed(k, styles, text, source) {
  if (/^padding/.test(k)) {
    // Inline padding written as the middle of three values is placed after the gap.
    if (k === 'paddingInline' && ('paddingTop' in styles || 'paddingBottom' in styles)) return [60, 0];
    return [10, ['padding', 'paddingBlock', 'paddingInline', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'].indexOf(k)];
  }
  if (CORNERS.includes(k)) return [20, CORNERS.indexOf(k)];
  if (/^overflow[XY]?$/.test(k)) return [30, 0];
  if (k === 'gap' || k === 'columnGap' || k === 'rowGap') return [40, ['gap', 'columnGap', 'rowGap'].indexOf(k)];
  if (k === 'rotate' || k === 'translate') return [45, k === 'rotate' ? 0 : 1];
  if (k === 'position' && styles.position === 'relative' && !source.has('position')) return [50, 0];
  if (k === 'flexShrink' && !source.has('flexShrink')) return [70, 0];
  if (text && (TEXT_ALWAYS.has(k) || (TEXT_SEQUENCE.includes(k) && !source.has(k)))) {
    if (k === 'display' && styles.display === 'inline-block') return [5, 0];
    if (k === 'width' && styles.width !== 'max-content') return null;
    return [80, TEXT_SEQUENCE.indexOf(k)];
  }
  if (text && k === 'width' && styles.width === 'max-content') return [80, TEXT_SEQUENCE.indexOf('width')];
  if (k === 'boxShadow') return [90, 0];
  if (k === 'filter' || k === 'backdropFilter') return [100, k === 'filter' ? 0 : 1];
  if (FILLS.includes(k)) return [110, FILLS.indexOf(k)];
  if (/^border(Top|Right|Bottom|Left)?(Width|Style|Color)$/.test(k)) {
    const side = k.match(/^border(Top|Right|Bottom|Left)?/)[1] || '';
    return [120, (side ? 1 + (source.get('border' + side) ?? source.get(k) ?? 50) : 0) * 3 + ['Width', 'Style', 'Color'].findIndex(p => k.endsWith(p))];
  }
  if (/^outline/.test(k)) return [130, 0];
  if (k === 'transformOrigin') return [140, 0];
  return null;
}

// `sourceKeys`: the element's own style keys in written order (shorthands expanded).
export function orderStyles(styles, sourceKeys = [], { text = false } = {}) {
  const source = new Map();
  sourceKeys.forEach((k, i) => {
    if (!source.has(k)) source.set(k, i);
    // Shorthands stand for their parts: margin for its sides, border-top for its width/style/color.
    const family = k.match(/^(margin|border(?:Top|Right|Bottom|Left)?)(?:Top|Right|Bottom|Left|Block|Inline|Width|Style|Color)?$/)?.[1];
    if (family && !source.has(family)) source.set(family, i);
  });
  const SIDE = { Top: 0, Right: 1, Bottom: 2, Left: 3, Block: 0, Inline: 1 };
  const rank = (k, i) => {
    const m = managed(k, styles, text, source);
    if (m) return [m[0], m[1], i];
    // A written property keeps its place (a margin side at its margin's place, sides in order).
    const margin = k.match(/^margin(Top|Right|Bottom|Left|Block|Inline)?$/);
    const at = margin ? source.get(k) ?? source.get('margin') : source.get(k);
    if (at !== undefined) return [0, at + (margin ? (SIDE[margin[1]] ?? 0) / 10 : 0), i];
    return [1, 0, i]; // added by the import: after the written ones
  };
  const keys = Object.keys(styles).map((k, i) => [k, rank(k, i)]);
  keys.sort(([, a], [, b]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  return Object.fromEntries(keys.map(([k]) => [k, styles[k]]));
}

// Add one managed key (position: relative, say) to stored styles at its place in the sequence.
export function placeKey(styles, key, value, { text = false } = {}) {
  // A flex-shrink written in the HTML sits among the written styles (before any managed key).
  const keys = Object.keys(styles);
  const firstManaged = keys.findIndex(k => k !== 'flexShrink' && managed(k, styles, text, new Map([['flexShrink', 0]])));
  const shrinkAt = keys.indexOf('flexShrink');
  const source = new Map(shrinkAt >= 0 && (firstManaged < 0 || shrinkAt < firstManaged) ? [['flexShrink', 0]] : []);
  const stage = k => managed(k, { ...styles, [key]: value }, text, source)?.[0] ?? 0;
  const at = stage(key);
  const entries = Object.entries(styles).filter(([k]) => k !== key);
  const i = entries.findIndex(([k]) => stage(k) > at);
  entries.splice(i < 0 ? entries.length : i, 0, [key, value]);
  return Object.fromEntries(entries);
}

// Styles after an edit keep their places: an existing key where it was, a key re-folded by the
// edit (padding sides, margins, corners) where its family was, new keys at the end.
export function keepPlaces(before, after) {
  const was = new Map(Object.keys(before).map((k, i) => [k, i]));
  const family = k => k.match(/^(padding|margin|border\w*Radius)/)?.[1]?.replace(/^border\w*Radius$/, 'radius');
  const familyAt = new Map();
  for (const [k, i] of was) { const f = family(k); if (f && !familyAt.has(f)) familyAt.set(f, i); }
  const rank = (k, i) => was.has(k) ? was.get(k) : familyAt.has(family(k)) ? familyAt.get(family(k)) + 0.5 : 1e6 + i;
  return Object.fromEntries(Object.entries(after).map(([k, v], i) => [k, v, rank(k, i)]).sort((a, b) => a[2] - b[2]).map(([k, v]) => [k, v]));
}

// An artboard's styles: display, overflow, size and position first, then the rest in order.
export function orderBoard(styles) {
  const first = ['display', 'overflow', 'width', 'height', 'position'].filter(k => k in styles);
  const rest = Object.fromEntries(Object.entries(styles).filter(([k]) => !first.includes(k)));
  return { ...Object.fromEntries(first.map(k => [k, styles[k]])), ...orderStyles(rest, Object.keys(rest)) };
}
