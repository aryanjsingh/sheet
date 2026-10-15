// Node tree → HTML. The editor canvas, agent screenshots and exports all use this one function,
// so what the user sees is exactly what the agent sees.
import { kebab, fontStack, assertSafeValue } from './css.mjs';
import { svgInner, safeSvgAttributes } from './svg.mjs';

export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Every artboard renders with these defaults (they also appear in its JSX export).
export const BASE_CSS = `
.sheet-root,.sheet-root *{box-sizing:border-box}
.sheet-root{font-family:system-ui,sans-serif;font-size:12px;line-height:16px;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;font-synthesis:none;overflow-wrap:anywhere;text-underline-position:from-font}
.sheet-root svg{display:block}
.sheet-root [data-hidden]{display:none!important}`;

const PX_KEYS = /^(left|top|right|bottom|width|height|minWidth|maxWidth|minHeight|maxHeight|gap|rowGap|columnGap|padding\w*|margin\w*|border\w*(Width|Radius)|fontSize|letterSpacing|outlineWidth|outlineOffset)$/;

export function cssFor(node, { artboard = false } = {}) {
  const s = { ...node.styles };
  if (artboard) {
    // Canvas position lives on left/top; inside the document the artboard sits at the origin.
    delete s.left; delete s.top; s.position = 'relative';
    if (!s.overflow) s.overflow = 'clip';
    if (s.height === 'fit-content') s.height = 'auto';
  }
  if (s.fontFamily) s.fontFamily = fontStack(s.fontFamily);
  // Unitless numbers (some stored positions) are pixels.
  for (const [k, v] of Object.entries(s)) if (typeof v === 'number' && PX_KEYS.test(k)) s[k] = `${v}px`;
  if (node.type === 'text' && !s.whiteSpace) s.whiteSpace = 'pre-wrap';
  // Image fills are drawn once, not tiled, unless a repeat is set.
  if (/url\(/.test(s.backgroundImage || '') && !s.backgroundRepeat) s.backgroundRepeat = 'no-repeat';
  // max-content text never shrinks below its width (nowrap text is stored this way).
  if (node.type === 'text' && s.width === 'max-content' && !s.minWidth) s.minWidth = 'max-content';
  if (s.textDecoration && /line-through|underline/.test(s.textDecoration) && !/\d/.test(s.textDecoration)) s.textDecoration += ' 1px';
  return Object.entries(s).map(([k, v]) => `${kebab(k)}:${v}`).join(';');
}

// Text that sizes to its content ("hug"). These widths snap up to whole pixels.
export function isHugText(node, parent) {
  if (node.type !== 'text') return false;
  const s = node.styles;
  if (s.width === 'max-content') return true;
  if (s.width || s.flex || (s.flexGrow && s.flexGrow !== '0')) return false;
  if (s.position === 'absolute' || s.display === 'inline-block') return true;
  const p = parent?.styles || {};
  if (!/flex/.test(p.display || '')) return false;
  if (!/column/.test(p.flexDirection || '')) return true;
  return !['stretch', 'normal', undefined].includes(s.alignSelf || p.alignItems);
}

// Run in the page after fonts load. Two behaviors that plain CSS layout doesn't have:
// 1. Hug-width text is rounded up to whole pixels.
// 2. Baselines: text belongs at the exact fractional baseline (unrounded ascent/descent). Chromium
//    rounds ascent/descent before splitting the leading and snaps to whole pixels, which can put text
//    1px off (e.g. Geist 16/20). We move each line to the whole pixel nearest the exact baseline.
// Self-contained so it can be passed to page.evaluate() as well as called in the editor.
export function settleText(root = document) {
  const els = [...root.querySelectorAll('[data-hug]')];
  // Measure each at its own width (data-hug: max-content, or empty for auto), not a width rounded earlier.
  for (const el of els) el.style.width = el.dataset.hug;
  const widths = els.map(el => parseFloat(getComputedStyle(el).width));
  els.forEach((el, i) => { if (widths[i] > 0) el.style.width = `${Math.ceil(widths[i] - 0.01)}px`; });

  const doc = root.ownerDocument || root;
  const container = root.matches?.('.sheet-root') ? root : root.querySelector('.sheet-root') || root;
  const board = container.firstElementChild;
  if (!board) return;
  const cache = (doc.defaultView.__sheetFontSkew ||= new Map());
  // (ascent − descent) / 2 in em, measured at 1000px so rounding error is negligible.
  const skew = cs => {
    const key = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontStretch} ${cs.fontFamily}`;
    if (!cache.has(key)) {
      const probe = doc.createElement('div');
      probe.style.cssText = `position:absolute;left:-99999px;top:0;white-space:pre;font:${cs.fontStyle} ${cs.fontWeight} 1000px/1000px ${cs.fontFamily};font-stretch:${cs.fontStretch}`;
      const mark = doc.createElement('span');
      mark.style.cssText = 'display:inline-block;width:0;height:0';
      probe.append(mark, 'H');
      doc.body.append(probe);
      cache.set(key, (mark.getBoundingClientRect().top - probe.getBoundingClientRect().top - 500) / 1000);
      probe.remove();
    }
    return cache.get(key);
  };
  // Chromium's own in-line baseline offset, measured at a whole-pixel position (inline boxes at
  // fractional positions report snapped coordinates).
  const offsets = (doc.defaultView.__sheetBaselineOffset ||= new Map());
  const chromeOffset = cs => {
    const key = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontStretch} ${cs.fontSize}/${cs.lineHeight} ${cs.fontFamily}`;
    if (!offsets.has(key)) {
      const probe = doc.createElement('div');
      probe.style.cssText = `position:absolute;left:-99999px;top:0;white-space:pre;font:${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize}/${cs.lineHeight} ${cs.fontFamily};font-stretch:${cs.fontStretch}`;
      const mark = doc.createElement('span');
      mark.style.cssText = 'display:inline-block;width:0;height:0';
      probe.append(mark, 'H');
      doc.body.append(probe);
      offsets.set(key, mark.getBoundingClientRect().top - probe.getBoundingClientRect().top);
      probe.remove();
    }
    return offsets.get(key);
  };
  const boardRect = board.getBoundingClientRect();
  const scale = boardRect.width / (board.offsetWidth || boardRect.width) || 1;
  const rotated = el => { for (let n = el; n && n !== board.parentElement; n = n.parentElement) { const c = getComputedStyle(n); if (c.rotate !== 'none' || c.transform !== 'none') return true; } return false; };
  for (const el of board.querySelectorAll('[data-text]')) {
    el.style.translate = '';
    const cs = getComputedStyle(el);
    const lh = parseFloat(cs.lineHeight), size = parseFloat(cs.fontSize);
    if (!(lh > 0) || !(size > 0) || rotated(el)) continue;
    const r = el.getBoundingClientRect();
    const top = (r.top - boardRect.top) / scale + parseFloat(cs.paddingTop) + parseFloat(cs.borderTopWidth);
    // Chromium paints at round(top) + its (rounded-metric) offset. The exact baseline is fractional
    // baseline top + lh/2 + (ascent − descent)/2; the nearest whole pixel is the closest DOM text can get.
    const chromeBaseline = Math.round(top) + chromeOffset(cs);
    const exactBaseline = Math.round(top + lh / 2 + skew(cs) * size + 0.1); // +0.1: bias fitted to reference renders
    const d = exactBaseline - chromeBaseline;
    if (d !== 0 && Math.abs(d) <= 2) el.style.translate = `0px ${d}px`;
  }
}
export const snapTextWidths = settleText;

/**
 * @param node   Sheet node
 * @param opts   { ids: data-id attributes, names: layer-name attributes, artboard: node is the root artboard }
 */
export function renderNode(node, opts = {}, parent = null) {
  const idAttr = (opts.ids ? ` data-id="${esc(node.id)}"` : '') + (opts.names ? ` layer-name="${esc(node.name)}"` : '') + (isHugText(node, parent) ? ` data-hug="${node.styles.width === 'max-content' ? 'max-content' : ''}"` : '');
  const hidden = node.hidden ? ' data-hidden' : '';
  const style = esc(cssFor(node, { artboard: opts.artboard }));
  if (node.type === 'svg') {
    return `<svg xmlns="http://www.w3.org/2000/svg"${idAttr}${hidden} ${safeSvgAttributes(node.svg?.attrs)} style="${style}">${svgInner(node, { ids: opts.ids })}</svg>`;
  }
  const role = node.alt ? ` role="img" aria-label="${esc(node.alt)}"` : '';
  const textAttr = node.type === 'text' ? ' data-text' : '';
  const content = node.type === 'text' ? esc(node.text) : (node.children || []).map(c => renderNode(c, { ids: opts.ids, names: opts.names }, node)).join('');
  return `<div${idAttr}${textAttr}${hidden}${role} style="${style}">${content}</div>`;
}

// Raw synced token values must remain one declaration, not introduce selectors or
// close the <style> element used by standalone rendering.
const safeDeclaration = (name, value) => {
  value = String(value);
  try { assertSafeValue(name, value); } catch { return false; }
  let quote = '', depth = 0;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '\\') { i++; continue; }
    if (quote) { if (/[\n\r\f]/.test(char)) return false; if (char === quote) quote = ''; continue; }
    if (char === '/' && value[i + 1] === '*') {
      const end = value.indexOf('*/', i + 2);
      if (end === -1) return false;
      i = end + 1; continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '(') depth++;
    else if (char === ')') { if (--depth < 0) return false; }
    else if (/[{};]/.test(char) && depth === 0) return false;
  }
  return !quote && depth === 0;
};
export const tokenCSS = tokens => {
  const safe = (Array.isArray(tokens) ? tokens : []).filter(t => t && /^--[\w-]+$/.test(t.name) && safeDeclaration(t.name, t.value));
  return safe.length ? `:root{${safe.map(t => `${t.name}:${t.value}`).join(';')}}` : '';
};

// A standalone document for screenshots and HTML export.
// @font-face rules for the file's own web fonts (from copied pages).
export function fontFaceCSS(fonts = []) {
  const q = v => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\n\r\f<]/g, c => `\\${c.charCodeAt(0).toString(16)} `);
  return (Array.isArray(fonts) ? fonts : []).filter(f => f && typeof f.family === 'string' && typeof f.url === 'string' && ['weight', 'style', 'stretch', 'unicodeRange'].every(k => !f[k] || safeDeclaration(k, f[k])))
    .map(f => `@font-face{font-family:"${q(f.family)}";src:url("${q(f.url)}");font-weight:${f.weight || '400'};font-style:${f.style || 'normal'};font-display:block${f.stretch ? `;font-stretch:${f.stretch}` : ''}${f.unicodeRange ? `;unicode-range:${f.unicodeRange}` : ''}}`).join('\n');
}

export function renderDocument(file, artboard, { ids = false, fontCSS = '', background = 'transparent', title } = {}) {
  // CSS is an HTML raw-text element: HTML escaping does not protect its end tag.
  const css = `${fontCSS}\n${fontFaceCSS(file.fonts)}\n${tokenCSS(file.tokens)}\nhtml,body{margin:0;padding:0;background:${background}}${BASE_CSS}`.replace(/</g, '\\3c ');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title || artboard.name)}</title>`
    + `<style>${css}</style></head>`
    + `<body><div class="sheet-root" style="display:inline-block">${renderNode(artboard, { ids, artboard: true })}</div></body></html>`;
}

// Every font family referenced in a subtree (for font loading).
export function familiesIn(node, out = new Set()) {
  if (node.styles?.fontFamily) for (const f of node.styles.fontFamily.split(',')) out.add(f.trim().replace(/^["']|["']$/g, ''));
  for (const c of node.children || []) familiesIn(c, out);
  return out;
}
