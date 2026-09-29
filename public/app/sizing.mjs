// How a layer is sized on each axis: Fixed, Fit (hug) or Fill.
export function sizeMode(node, parent, axis) {
  const s = node.styles, p = parent?.styles || {};
  const key = axis === 'x' ? 'width' : 'height';
  if (node.type === 'artboard') return s[key] === 'fit-content' ? 'fit' : 'fixed';
  if (/px$/.test(s[key] || '')) return 'fixed';
  const flex = /flex/.test(p.display || '');
  const mainAxis = flex && (axis === 'x') === !/column/.test(p.flexDirection || '');
  if (s[key] === '100%' || (mainAxis && s.flexGrow === '1')) return 'fill';
  if (flex && !mainAxis && !s[key] && s.position !== 'absolute' && (s.alignSelf === 'stretch' || (!s.alignSelf && (!p.alignItems || p.alignItems === 'stretch')))) return 'fill';
  if (!flex && axis === 'x' && !s[key] && !node.type.startsWith('svg') && s.position !== 'absolute' && s.display !== 'inline-block') return 'fill';
  return 'fit';
}
// What the W/H field and the canvas badge show: auto-sized text shows its number.
export const shownMode = (node, parent, axis) => { const m = sizeMode(node, parent, axis); return m === 'fit' && node.type === 'text' ? 'fixed' : m; };
export const modeLabel = { fixed: 'Fixed', fit: 'Fit', fill: 'Fill' };
