// Right panel, the Design panel: Layout, Flex, Radius, Blending, Fill, Text,
// Underline/Outline, Border/Stroke, Shadow, Inner shadow, Filters, Selection colors, Export.
import { store, on, ui, tool, selectedNodes, page, nodeOf, touchedSince } from './store.mjs';
import { icons } from './icons.mjs';
import { $, esc, menu, dialog, toast, fail, copy, scrubbable } from './ui-kit.mjs';
import { elementFor, drawOverlay } from './canvas.mjs';
import { kebab, camel, parseDeclarations, splitTopLevel, displayFamily } from '/core/css.mjs';
import { svgColors } from '/core/svg.mjs';
import { sizeMode, shownMode, modeLabel } from './sizing.mjs';
import { presentationShareMarkup, bindPresentationShare } from './presentation-share.mjs';

const panel = $('#inspector');
let mode = 'design';
let codeFormat = 'inline-styles';
const expanded = { padding: false, radius: false };

// ---------- style helpers ----------
const LENGTH = /^(width|height|minWidth|maxWidth|minHeight|maxHeight|gap|rowGap|columnGap|padding\w*|margin\w*|top|left|right|bottom|border\w*Radius|borderRadius|border\w*Width|outlineWidth|outlineOffset|fontSize|lineHeight|textUnderlineOffset|textDecorationThickness|WebkitTextStrokeWidth)$/;
const px = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const fmt = n => String(Math.round(n * 100) / 100);
function toValue(key, raw) {
  const v = String(raw).trim();
  if (v === '') return 'unset';
  if (/^-?\d+(\.\d+)?$/.test(v) && LENGTH.test(key)) return `${v}px`;
  return v;
}
const same = (nodes, key) => { const vals = [...new Set(nodes.map(n => n.styles[key] ?? ''))]; return vals.length > 1 ? null : vals[0]; };
async function set(styles, nodes = selectedNodes().map(f => f.node)) {
  if (!nodes.length) return;
  await ui('update_styles', { updates: [{ nodeIds: nodes.map(n => n.id), styles }] }).catch(fail);
}
function preview(nodes, key, value) {
  for (const n of nodes) { const el = elementFor(n.id); if (el) el.style.setProperty(kebab(key), value); }
  drawOverlay();
}

function parseColor(v) {
  if (!v) return null;
  const token = v.match(/^var\((--[\w-]+)\)$/);
  if (token) return { token: token[1] };
  let m = v.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/i);
  if (m) return { hex: m[1].toUpperCase(), alpha: m[2] ? Math.round(parseInt(m[2], 16) / 2.55) : 100 };
  m = v.match(/^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+%?))?\s*\)$/i);
  if (m) return { hex: [m[1], m[2], m[3]].map(x => (+x).toString(16).padStart(2, '0')).join('').toUpperCase(), alpha: m[4] ? (m[4].endsWith('%') ? parseFloat(m[4]) : Math.round(parseFloat(m[4]) * 100)) : 100 };
  if (v === 'transparent') return { hex: '000000', alpha: 0 };
  return { raw: v };
}
const colorString = (hex, alpha) => alpha >= 100 ? `#${hex.toUpperCase()}` : `#${hex.toUpperCase()}${Math.round(Math.max(0, alpha) * 2.55).toString(16).padStart(2, '0').toUpperCase()}`;

function splitCommas(value) {
  const parts = []; let depth = 0, cur = '';
  for (const c of value) { if (c === '(') depth++; if (c === ')') depth--; if (c === ',' && !depth) { parts.push(cur.trim()); cur = ''; } else cur += c; }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}
function parseShadows(value = '') {
  if (!value || value === 'none') return [];
  return splitCommas(value).map(p => {
    const tokens = splitTopLevel(p);
    const inset = tokens.includes('inset');
    const nums = tokens.filter(t => /^-?[\d.]+(px)?$/.test(t)).map(px);
    const color = tokens.find(t => t !== 'inset' && !/^-?[\d.]+(px)?$/.test(t)) || '#00000040';
    return { inset, x: nums[0] || 0, y: nums[1] || 0, blur: nums[2] || 0, spread: nums[3] || 0, color };
  });
}
const shadowString = (list, text = false) => list.length ? list.map(s => `${s.inset ? 'inset ' : ''}${s.x}px ${s.y}px ${s.blur}px${text ? '' : ` ${s.spread}px`} ${s.color}`).join(', ') : 'unset';
const parseFilters = (value = '') => [...String(value).matchAll(/([a-z-]+)\(([^)]*)\)/g)].map(([, fn, arg]) => ({ fn, arg }));
const filterString = list => list.length ? list.map(f => `${f.fn}(${f.arg})`).join(' ') : 'unset';
function splitStops(list) {
  return splitCommas(list).map((p, i, all) => { const t = splitTopLevel(p); return { color: t[0], pos: t[1] || `${Math.round(i / Math.max(1, all.length - 1) * 100)}%` }; });
}

// ---------- sizing (Fixed / Fit / Fill) ----------
function sizeStyles(node, parent, axis, m) {
  const key = axis === 'x' ? 'width' : 'height';
  const el = elementFor(node.id);
  const current = el ? Math.round(parseFloat(getComputedStyle(el)[key])) : 100;
  if (node.type === 'artboard') return { [key]: m === 'fit' ? 'fit-content' : `${current}px` };
  const p = parent?.styles || {};
  const flex = /flex/.test(p.display || '');
  const mainAxis = flex && (axis === 'x') === !/column/.test(p.flexDirection || '');
  if (m === 'fixed') return { [key]: `${current}px`, ...(mainAxis ? { flexGrow: 'unset', flexShrink: '0' } : {}) };
  if (m === 'fit') return { [key]: 'unset', ...(mainAxis ? { flexGrow: 'unset', flexBasis: 'unset' } : flex ? { alignSelf: 'start' } : {}) };
  if (mainAxis) return { [key]: 'unset', flexGrow: '1', flexBasis: '0px' };
  return flex ? { [key]: 'unset', alignSelf: 'stretch' } : { [key]: '100%' };
}

// ---------- markup builders ----------
const section = (title, body, actions = '', { open = true, name = '' } = {}) =>
  `<section class="p-section ${open ? '' : 'collapsed'}" data-section="${name}"><div class="p-head"><span class="p-title">${title}</span><span class="p-actions">${actions}</span></div>${open ? `<div class="p-body">${body}</div>` : ''}</section>`;
const iconBtn = (icon, attr, title, on = false) => `<button class="p-icon ${on ? 'on' : ''}" ${attr} title="${esc(title)}" aria-label="${esc(title)}">${icon}</button>`;
const numField = (key, label, value, { title = key, suffix = '', placeholder = '', disabled = false, caret = '' } = {}) =>
  `<label class="p-field ${disabled ? 'disabled' : ''}" title="${esc(title)}"><span class="p-label" data-scrub="${key}">${label}</span><input data-key="${key}" value="${esc(value)}" placeholder="${esc(placeholder)}" aria-label="${esc(title)}" spellcheck="false" ${disabled ? 'disabled' : ''}>${suffix ? `<span class="p-suffix">${suffix}</span>` : ''}${caret}</label>`;
function colorRow(key, value) {
  const c = parseColor(value) || { hex: '000000', alpha: 100 };
  const swatch = c.token ? `var(${c.token})` : c.raw || colorString(c.hex, c.alpha);
  return `<div class="p-color" data-color="${key}"><span class="p-swatch"><i style="background:${esc(swatch)}"></i>${c.hex ? `<input type="color" value="#${c.hex.toLowerCase()}" aria-label="Pick color">` : ''}</span>${c.token ? `<button class="p-token">${esc(c.token.replace(/^--/, ''))}</button>` : `<input class="p-hex" value="${esc(c.hex || c.raw)}" aria-label="Color" spellcheck="false">`}${c.hex ? `<input class="p-alpha" value="${c.alpha}%" aria-label="Opacity">` : '<span></span>'}${iconBtn(icons.tokens, 'data-tokens', 'Design tokens')}${iconBtn(icons.eyedropper, 'data-eyedropper', 'Pick from screen')}</div>`;
}

// ---------- sections ----------
// Position within the parent, in design pixels (SVG elements have no offsetLeft/Top).
function offsetOf(el) {
  if (el.offsetParent !== undefined) return { x: el.offsetLeft, y: el.offsetTop };
  const r = el.getBoundingClientRect(), p = el.parentElement.getBoundingClientRect();
  const scale = r.width / (parseFloat(getComputedStyle(el).width) || r.width) || 1;
  return { x: (r.left - p.left) / scale, y: (r.top - p.top) / scale };
}

function layoutSection(nodes, found) {
  const n = nodes[0], { parent } = found;
  const free = nodes.every(x => x.type === 'artboard' || x.styles.position === 'absolute');
  const el = elementFor(n.id);
  const box = el ? { w: parseFloat(getComputedStyle(el).width), h: parseFloat(getComputedStyle(el).height), ...offsetOf(el) } : { w: 0, h: 0, x: 0, y: 0 };
  const x = free ? px(n.styles.left) : box.x, y = free ? px(n.styles.top) : box.y;
  const mx = shownMode(n, parent, 'x'), my = shownMode(n, parent, 'y');
  const caret = axis => `<button class="p-caret" data-size-menu="${axis}" aria-label="Sizing">${icons.chevronDown}</button>`;
  const sizeField = (axis, m, v) => numField(axis === 'x' ? 'width' : 'height', axis === 'x' ? 'W' : 'H', m === 'fixed' ? fmt(v) : modeLabel[m], { title: axis === 'x' ? 'Width' : 'Height', caret: caret(axis) });
  const leaf = !['artboard', 'frame'].includes(n.type);
  return section('Layout', `
    <div class="p-row three">${numField('left', 'X', fmt(x), { disabled: !free, title: 'X' })}${numField('top', 'Y', fmt(y), { disabled: !free, title: 'Y' })}${numField('rotate', '∠', `${fmt(px(n.styles.rotate))}°`, { title: 'Rotation' })}</div>
    <div class="p-row size">${sizeField('x', mx, box.w)}${sizeField('y', my, box.h)}<div class="p-iconset">${iconBtn(icons.rotate90, 'data-rotate90', 'Rotate 90°')}${iconBtn(icons.flipH, 'data-flip="x"', 'Flip horizontal')}${iconBtn(icons.flipV, 'data-flip="y"', 'Flip vertical')}</div></div>
    ${leaf ? `<button class="p-wide" data-wrap-flex>Wrap in flex <span class="p-kbd">⇧A</span></button>` : ''}
    ${n.type !== 'artboard' && (leaf || !/flex/.test(n.styles.display || '')) ? `<label class="p-check"><input type="checkbox" data-absolute ${free ? 'checked' : ''}> Absolute position</label>` : ''}`,
    `${iconBtn(icons.fitContent, 'data-fit-all', 'Fit content')}${iconBtn(icons.fillContainer, 'data-fill-all', 'Fill container')}`, { name: 'layout' });
}

function paddingSides(s) {
  const side = k => s[`padding${k}`] || ((k === 'Top' || k === 'Bottom') && s.paddingBlock) || ((k === 'Left' || k === 'Right') && s.paddingInline) || s.padding || '0px';
  return { Left: px(side('Left')), Top: px(side('Top')), Right: px(side('Right')), Bottom: px(side('Bottom')) };
}

function flexSection(nodes, found) {
  const n = nodes[0];
  if (!/flex/.test(n.styles.display || '')) return section('Flex', `<button class="p-wide" data-add-flex>Add flex layout</button>`, iconBtn(icons.plus, 'data-add-flex', 'Add flex'), { name: 'flex' });
  const inFlex = found.parent && /flex/.test(found.parent.styles?.display || '');
  const column = /column/.test(n.styles.flexDirection || '');
  const wrap = n.styles.flexWrap === 'wrap';
  const just = n.styles.justifyContent || 'start', align = n.styles.alignItems || 'stretch';
  let cells = '';
  for (const y of ['start', 'center', 'end']) for (const x of ['start', 'center', 'end']) {
    const main = column ? y : x, cross = column ? x : y;
    const on = align !== 'stretch' && (just === main || (just === 'space-between' && main === 'start')) && align === cross; // nothing is marked while children stretch
    cells += `<button data-align="${main}|${cross}" class="${on ? 'on' : ''}" aria-label="Align ${y} ${x}"></button>`;
  }
  const pad = paddingSides(n.styles);
  const between = just === 'space-between';
  const padFields = expanded.padding || !(pad.Left === pad.Right && pad.Top === pad.Bottom)
    ? `<div class="p-row pad">${numField('paddingLeft', icons.padL, fmt(pad.Left), { title: 'Left padding' })}${numField('paddingTop', icons.padT, fmt(pad.Top), { title: 'Top padding' })}${iconBtn(icons.padAll, 'data-pad-toggle', 'Individual padding', true)}</div><div class="p-row pad">${numField('paddingRight', icons.padR, fmt(pad.Right), { title: 'Right padding' })}${numField('paddingBottom', icons.padB, fmt(pad.Bottom), { title: 'Bottom padding' })}<span></span></div>`
    : `<div class="p-row pad">${numField('paddingInline', icons.padL, fmt(pad.Left), { title: 'Horizontal padding' })}${numField('paddingBlock', icons.padT, fmt(pad.Top), { title: 'Vertical padding' })}${iconBtn(icons.padAll, 'data-pad-toggle', 'Individual padding')}</div>`;
  return section('Flex', `
    <div class="p-flex"><div class="p-align ${column ? 'column' : ''}">${cells}</div>
      <div class="p-flex-side">
        <div class="p-row dir"><div class="p-seg">${iconBtn(icons.dirDown, 'data-dir="column"', 'Vertical', column)}${iconBtn(icons.dirRight, 'data-dir="row"', 'Horizontal', !column)}</div>${iconBtn(icons.wrapToggle, 'data-wrap', 'Wrap', wrap)}</div>
        <div class="p-row gap">${numField('gap', column ? icons.gapV : icons.gapH, between ? 'Auto' : fmt(px(n.styles.gap)), { title: 'Gap' })}${iconBtn(icons.tune, 'data-between', 'Space between', between)}</div>
      </div></div>
    ${padFields}
    ${inFlex && n.type !== 'artboard' ? `<label class="p-check"><input type="checkbox" data-absolute ${n.styles.position === 'absolute' ? 'checked' : ''}> Absolute position</label>` : ''}
    <label class="p-check"><input type="checkbox" data-clip ${/hidden|clip/.test(n.styles.overflow || (n.type === 'artboard' ? 'clip' : '')) ? 'checked' : ''}> Clip content <span class="p-kbd">⌥C</span></label>`,
    iconBtn(icons.minus, 'data-remove-flex', 'Remove flex'), { name: 'flex' });
}

function radiusSection(nodes) {
  const n = nodes[0];
  const corners = ['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft'].map(c => px(n.styles[`border${c}Radius`] ?? n.styles.borderRadius));
  const uniform = corners.every(c => c === corners[0]);
  const body = expanded.radius || !uniform
    ? `<div class="p-row">${numField('borderTopLeftRadius', '⌜', fmt(corners[0]))}${numField('borderTopRightRadius', '⌝', fmt(corners[1]))}</div><div class="p-row">${numField('borderBottomLeftRadius', '⌞', fmt(corners[3]))}${numField('borderBottomRightRadius', '⌟', fmt(corners[2]))}</div>`
    : `<div class="p-row slider"><input type="range" min="0" max="100" value="${Math.min(100, corners[0])}" data-radius-slider aria-label="Radius">${numField('borderRadius', '', fmt(corners[0]), { title: 'Radius' })}</div>`;
  return section('Radius', body, iconBtn(icons.corners, 'data-radius-toggle', 'Independent corners', expanded.radius || !uniform), { name: 'radius' });
}

const BLEND = ['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge', 'color-burn', 'hard-light', 'soft-light', 'difference', 'exclusion', 'hue', 'saturation', 'color', 'luminosity'];
function svgPaintSection(nodes) {
  const attr = (n, k) => n.attrs.find(([a]) => a === k)?.[1];
  return ['fill', 'stroke'].map(k => {
    const v = attr(nodes[0], k);
    return v && v !== 'none' && nodes.every(x => attr(x, k) === v) ? section(k === 'fill' ? 'Fill' : 'Stroke', colorRow(k, v), '', { name: `svg-${k}` }) : '';
  }).join('');
}

function blendingSection(nodes) {
  const op = same(nodes, 'opacity');
  const blend = same(nodes, 'mixBlendMode') || 'normal';
  const hidden = nodes.every(n => n.hidden);
  return section('Blending', `<div class="p-row">${numField('opacity', icons.checker, op === null ? '' : `${Math.round((op === '' ? 1 : parseFloat(op)) * 100)}%`, { title: 'Opacity', placeholder: 'Mixed' })}<label class="p-field select">${icons.drop}<select data-select="mixBlendMode" aria-label="Blend mode">${BLEND.map(b => `<option value="${b}" ${b === blend ? 'selected' : ''}>${b.replace(/-/g, ' ').replace(/^./, c => c.toUpperCase())}</option>`).join('')}</select></label></div>`,
    iconBtn(hidden ? icons.eyeOff : icons.eye, 'data-visibility', hidden ? 'Show' : 'Hide'), { name: 'blending' });
}

function fillSection(nodes) {
  const n = nodes[0];
  const text = n.type === 'text';
  const colorKey = text ? 'color' : 'backgroundColor';
  const bg = text ? '' : n.styles.backgroundImage || '';
  const kind = bg ? (/url\(/.test(bg) ? 'image' : 'gradient') : n.styles[colorKey] ? 'solid' : null;
  if (!kind) return section('Fill', '', iconBtn(icons.plus, 'data-add-fill', 'Add fill'), { name: 'fill', open: false });
  const types = `<div class="p-row fill-types"><div class="p-seg">${iconBtn(icons.fillSolid, 'data-fill-type="solid"', 'Solid', kind === 'solid')}${iconBtn(icons.fillGradient, `data-fill-type="gradient" ${text ? 'disabled' : ''}`, text ? 'Gradient (frames only)' : 'Gradient', kind === 'gradient')}${iconBtn(icons.fillImage, `data-fill-type="image" ${text ? 'disabled' : ''}`, text ? 'Image (frames only)' : 'Image', kind === 'image')}</div><span class="p-grow"></span>${text ? '' : iconBtn(icons.minus, 'data-remove-fill', 'Remove fill')}</div>`;
  let body = '';
  if (kind === 'solid') body = colorRow(colorKey, n.styles[colorKey]);
  if (kind === 'gradient') {
    const m = bg.match(/gradient\((?:in \w+ )?(?:(-?[\d.]+deg),\s*)?(.*)\)$/);
    body = `<div class="p-row">${numField('gradientAngle', '∠', `${m?.[1] ? parseFloat(m[1]) : 180}°`, { title: 'Angle' })}<span></span></div>${(m ? splitStops(m[2]) : []).map((s, i) => `<div class="p-stop">${colorRow(`stop-${i}`, s.color)}</div>`).join('')}`;
  }
  if (kind === 'image') body = `<div class="p-row one"><label class="p-field"><span class="p-label">URL</span><input data-image-url value="${esc(bg.match(/url\(([^)]+)\)/)?.[1] || '')}" spellcheck="false" aria-label="Image URL"></label></div><div class="p-row one"><label class="p-field select"><span class="p-label">Fit</span><select data-select="backgroundSize">${[['cover', 'Fill'], ['contain', 'Fit'], ['100% 100%', 'Stretch'], ['auto', 'Original']].map(([v, l]) => `<option value="${v}" ${n.styles.backgroundSize === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label></div>`;
  return section('Fill', types + body, iconBtn(icons.plus, 'data-add-fill', 'Add fill'), { name: 'fill' });
}

const WEIGHTS = { 100: 'Thin', 200: 'ExtraLight', 300: 'Light', 400: 'Regular', 500: 'Medium', 600: 'SemiBold', 700: 'Bold', 800: 'ExtraBold', 900: 'Black' };
function textSection(nodes) {
  const v = k => same(nodes, k);
  const family = v('fontFamily') == null ? 'Mixed' : displayFamily(v('fontFamily') || 'system-ui');
  const weight = v('fontWeight') || '400';
  const ls = v('letterSpacing');
  const lsPct = ls == null ? '' : /em$/.test(ls) ? `${fmt(parseFloat(ls) * 100)}%` : ls === '' ? '0%' : ls;
  const align = v('textAlign') || 'left';
  const va = v('display') === 'flex' ? (v('justifyContent') || 'start') : 'start';
  const italic = v('fontStyle') === 'italic';
  return section('Text', `
    <button class="p-dropdown" data-font-family>${icons.fontIcon}<span>${esc(family)}</span>${icons.chevronDown}</button>
    <button class="p-dropdown" data-font-weight>${icons.weightIcon}<span>${esc(WEIGHTS[weight] || weight)}${italic ? ' Italic' : ''}</span>${icons.chevronDown}</button>
    <div class="p-row three">${numField('fontSize', icons.sizeIcon, v('fontSize') == null ? '' : fmt(px(v('fontSize'))), { title: 'Font size', placeholder: 'Mixed' })}${numField('lineHeight', icons.lineHeight, v('lineHeight') == null ? '' : /px$/.test(v('lineHeight')) ? fmt(px(v('lineHeight'))) : v('lineHeight'), { title: 'Line height', placeholder: 'Mixed' })}${numField('letterSpacing', icons.letterSpacing, lsPct, { title: 'Letter spacing', placeholder: 'Mixed' })}</div>
    <div class="p-row align"><div class="p-seg">${[['left', icons.alignLeft], ['center', icons.alignCenter], ['right', icons.alignRight]].map(([a, ic]) => iconBtn(ic, `data-text-align="${a}"`, `Align ${a}`, align === a || (a === 'left' && align === 'start'))).join('')}</div><div class="p-seg">${[['start', icons.vTop, 'top'], ['center', icons.vMid, 'middle'], ['end', icons.vBottom, 'bottom']].map(([a, ic, l]) => iconBtn(ic, `data-valign="${a}"`, `Align ${l}`, va === a)).join('')}</div></div>`,
    `${iconBtn(icons.italic, 'data-italic', 'Italic', italic)}${iconBtn(icons.tune, 'data-text-options', 'Text options')}`, { name: 'text' });
}

function underlineSection(nodes) {
  const n = nodes[0];
  if (!/underline/.test(n.styles.textDecoration || '')) return section('Underline', '', iconBtn(icons.plus, 'data-underline="on"', 'Add underline'), { name: 'underline', open: false });
  return section('Underline', `<div class="p-row">${numField('textDecorationThickness', icons.strokeWidth, fmt(px(n.styles.textDecorationThickness || '1px')), { title: 'Thickness' })}${numField('textUnderlineOffset', '↧', fmt(px(n.styles.textUnderlineOffset || '0px')), { title: 'Offset' })}</div>`, iconBtn(icons.minus, 'data-underline="off"', 'Remove underline'), { name: 'underline' });
}

function outlineSection(nodes) {
  const n = nodes[0];
  if (!n.styles.outlineWidth) return section('Outline', '', iconBtn(icons.plus, 'data-add-outline', 'Add outline'), { name: 'outline', open: false });
  return section('Outline', `<div class="p-row">${numField('outlineWidth', icons.strokeWidth, fmt(px(n.styles.outlineWidth)), { title: 'Outline width' })}${numField('outlineOffset', '⇲', fmt(px(n.styles.outlineOffset)), { title: 'Outline offset' })}</div>${colorRow('outlineColor', n.styles.outlineColor || '#000000')}`, iconBtn(icons.minus, 'data-remove-outline', 'Remove outline'), { name: 'outline' });
}

const SIDES = ['Top', 'Right', 'Bottom', 'Left'];
function borderState(s) {
  if (s.borderWidth) return { side: 'all', width: s.borderWidth, color: s.borderColor, style: s.borderStyle };
  const present = SIDES.filter(k => s[`border${k}Width`]);
  if (!present.length) return null;
  const k = present[0];
  return { side: present.length === 1 ? k.toLowerCase() : 'custom', width: s[`border${k}Width`], color: s[`border${k}Color`], style: s[`border${k}Style`] };
}
function borderSection(nodes) {
  const n = nodes[0];
  if (n.type === 'text') {
    const w = n.styles.WebkitTextStrokeWidth;
    if (!w) return section('Stroke', '', iconBtn(icons.plus, 'data-add-text-stroke', 'Add stroke'), { name: 'stroke', open: false });
    return section('Stroke', `<div class="p-row">${numField('WebkitTextStrokeWidth', icons.strokeWidth, fmt(px(w)), { title: 'Stroke width' })}<span></span></div>${colorRow('WebkitTextStrokeColor', n.styles.WebkitTextStrokeColor || '#000000')}`, iconBtn(icons.minus, 'data-remove-text-stroke', 'Remove stroke'), { name: 'stroke' });
  }
  const b = borderState(n.styles);
  if (!b) return section('Border', '', iconBtn(icons.plus, 'data-add-border', 'Add border'), { name: 'border', open: false });
  const sides = [['all', 'All'], ['top', 'Top'], ['right', 'Right'], ['bottom', 'Bottom'], ['left', 'Left'], ...(b.side === 'custom' ? [['custom', 'Custom']] : [])];
  return section('Border', `<div class="p-row border"><label class="p-field"><span class="p-label">${icons.strokeWidth}</span><input data-border-width value="${fmt(px(b.width))}" aria-label="Border width"></label><label class="p-field select">${icons.borderSide}<select data-border-side aria-label="Border side">${sides.map(([v, l]) => `<option value="${v}" ${b.side === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>${iconBtn(icons.minus, 'data-remove-border', 'Remove border')}</div>${colorRow('borderColorAny', b.color || '#000000')}`, iconBtn(icons.tune, 'data-border-options', 'Border style'), { name: 'border' });
}

function shadowSection(nodes, inset) {
  const n = nodes[0];
  const text = n.type === 'text';
  const all = parseShadows(n.styles[text ? 'textShadow' : 'boxShadow']);
  const list = all.map((s, i) => ({ s, i })).filter(x => x.s.inset === inset);
  const title = inset ? 'Inner shadow' : 'Shadow';
  const rows = list.map(({ s, i }) => `<div class="p-shadow"><div class="p-row four">${numField(`sx-${i}`, 'X', fmt(s.x))}${numField(`sy-${i}`, 'Y', fmt(s.y))}${numField(`sb-${i}`, 'B', fmt(s.blur), { title: 'Blur' })}${text ? '<span></span>' : numField(`ss-${i}`, 'S', fmt(s.spread), { title: 'Spread' })}</div><div class="p-row with-remove">${colorRow(`shadow-${i}`, s.color)}${iconBtn(icons.minus, `data-remove-shadow="${i}"`, 'Remove')}</div></div>`).join('');
  return section(title, rows, iconBtn(icons.plus, `data-add-shadow="${inset ? 'inset' : 'drop'}"`, `Add ${title.toLowerCase()}`), { name: inset ? 'innershadow' : 'shadow', open: list.length > 0 });
}

const FILTERS = { blur: '4px', brightness: '120%', contrast: '120%', saturate: '150%', grayscale: '100%', 'hue-rotate': '90deg', invert: '100%', sepia: '100%' };
const filterList = n => parseFilters(n.styles.filter).map(f => ({ ...f, backdrop: false })).concat(parseFilters(n.styles.backdropFilter).map(f => ({ ...f, backdrop: true })));
function filtersSection(nodes) {
  const n = nodes[0];
  const list = filterList(n);
  const options = [...Object.keys(FILTERS).map(k => [k, k === 'blur' ? 'Layer blur' : k.replace('-', ' ').replace(/^./, c => c.toUpperCase())]), ['backdrop-blur', 'Background blur']];
  const rows = list.map((f, i) => `<div class="p-row filter"><label class="p-field select"><select data-filter-fn="${i}" aria-label="Filter">${options.map(([v, l]) => `<option value="${v}" ${(f.backdrop ? 'backdrop-' + f.fn : f.fn) === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>${numField(`filter-${i}`, '', f.arg, { title: 'Amount' })}${iconBtn(icons.minus, `data-remove-filter="${i}"`, 'Remove filter')}</div>`).join('');
  return section('Filters', rows, iconBtn(icons.plus, 'data-add-filter', 'Add filter'), { name: 'filters', open: list.length > 0 });
}

function collectColors(node, out = new Map()) {
  for (const v of Object.values(node.styles || {})) for (const m of String(v).matchAll(/#[0-9A-F]{6}\b/gi)) out.set(m[0].toUpperCase(), (out.get(m[0].toUpperCase()) || 0) + 1);
  for (const m of svgColors(node)) out.set(m[0].toUpperCase(), (out.get(m[0].toUpperCase()) || 0) + 1);
  for (const c of node.children || []) collectColors(c, out);
  return out;
}
function selectionColorsSection(nodes) {
  const colors = new Map();
  for (const n of nodes) collectColors(n, colors);
  const list = [...colors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
  if (list.length < 2) return '';
  return section('Selection colors', list.map(([c]) => colorRow(`sel:${c}`, c)).join(''), '', { name: 'selcolors' });
}

function exportSection(nodes) {
  const n = nodes[0];
  const presets = n.exports || [];
  const rows = presets.map((e, i) => `<div class="p-row export"><label class="p-field select"><select data-export-scale="${i}" aria-label="Scale">${['0.5x', '1x', '2x', '3x', '4x'].map(s => `<option ${e.scale === s ? 'selected' : ''}>${s}</option>`).join('')}</select></label><label class="p-field select"><select data-export-format="${i}" aria-label="Format">${['png', 'jpg', 'webp', 'avif', 'pdf', ...(n.type === 'svg' ? ['svg'] : [])].map(f => `<option value="${f}" ${e.format === f ? 'selected' : ''}>${f.toUpperCase()}</option>`).join('')}</select></label>${iconBtn(icons.minus, `data-remove-export="${i}"`, 'Remove')}</div>`).join('');
  return section('Export', `${rows}${presets.length ? `<button class="p-wide" data-run-export>Export ${esc(n.name)}</button>` : ''}`, `${iconBtn(icons.exportPreset, 'data-export-now', 'Quick export PNG @2x')}${iconBtn(icons.plus, 'data-add-export', 'Add export')}`, { name: 'export', open: presets.length > 0 });
}

function cssSection(nodes) {
  const n = nodes[0];
  const text = Object.entries(n.styles).map(([k, v]) => `${kebab(k)}: ${v};`).join('\n');
  return `<details class="p-section p-css" ${sessionStorage.getItem('sheet-css-open') ? 'open' : ''} id="css-details"><summary class="p-head"><span class="p-title">CSS</span></summary><div class="p-body"><textarea class="css-editor" id="css-editor" spellcheck="false" aria-label="CSS properties">${esc(text)}</textarea><div class="p-row" style="margin-top:8px"><button class="button" id="css-apply">Apply</button><button class="button" id="css-copy">Copy</button></div></div></details>`;
}

function commentsSection(nodes) {
  const n = nodes[0];
  const threads = store.file.comments.filter(c => c.nodeId === n.id);
  if (!threads.length && store.tool !== 'comment') return '';
  return section('Comments', `${threads.map(t => `<div class="thread ${t.status}">${t.messages.map(m => `<div><span class="msg-author">${esc(m.author)}</span><span class="msg-time">${new Date(m.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span><p class="msg-text">${esc(m.text)}</p></div>`).join('')}<div class="thread-actions"><button class="button" data-resolve="${t.id}">${t.status === 'open' ? 'Resolve' : 'Reopen'}</button><button class="button" data-reply="${t.id}">Reply</button></div></div>`).join('')}<textarea class="comment-input" id="comment-input" placeholder="Leave a comment for the team or your agent…" aria-label="New comment"></textarea><div class="p-row one" style="margin-top:8px"><button class="button" id="comment-post">Comment</button></div>`, '', { name: 'comments' });
}

// ---------- Page + MCP footer ----------
function mcpSection() {
  const calls = [];
  for (const a of store.activity.filter(a => a.source === 'agent')) {
    const last = calls.at(-1);
    if (last && last.name === a.name && !a.error && !last.error) last.count++; else calls.push({ ...a, count: 1 });
  }
  return section('MCP', `<div class="mcp-actions">
      <button class="mcp-action" id="connect-agent"><span class="mcp-action-icon">${icons.agent}</span><span class="mcp-action-copy"><strong>Connect your agent</strong><small>Use Sheet from Claude, Codex, Cursor, or another MCP client.</small></span><span class="mcp-action-arrow">${icons.arrowRight}</span></button>
      ${presentationShareMarkup()}
    </div>${calls.length ? `<div class="activity mcp-activity">${calls.slice(0, 8).map(a => `<div class="activity-row ${a.error ? 'err' : ''}" title="${esc(a.error || '')}"><span>${esc(a.name)}${a.count > 1 ? ` <span class="when">×${a.count}</span>` : ''}</span><span class="when">${timeAgo(a.time)}</span></div>`).join('')}</div>` : ''}`, '', { name: 'mcp' });
}
function pagePanel() {
  const pg = page();
  return section('Page', colorRow('pageBackground', pg.background || '#1E1E1E'), '', { name: 'page' }) + mcpSection();
}
function timeAgo(t) { const s = (Date.now() - new Date(t)) / 1000; return s < 60 ? 'now' : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`; }

export function connectDialog() {
  const url = `${store.origin}/mcp`;
  const claude = `claude mcp add --transport http sheet ${url}`;
  const codex = `codex mcp add sheet -- node ${store.root}/mcp.mjs`;
  const json = JSON.stringify({ mcpServers: { sheet: { type: 'http', url } } }, null, 2);
  dialog({
    title: 'Connect your agent', wide: true,
    body: `<p>Sheet runs an MCP server on this computer with 35 design tools. Your agent edits this canvas and you see every change live.</p>
      <label>Claude Code</label><div class="copy-box"><pre>${esc(claude)}</pre><button class="button" data-copy="${esc(claude)}">Copy</button></div>
      <label>Codex (stdio)</label><div class="copy-box"><pre>${esc(codex)}</pre><button class="button" data-copy="${esc(codex)}">Copy</button></div>
      <label>Cursor, Windsurf, other clients</label><div class="copy-box"><pre>${esc(json)}</pre><button class="button" data-copy="${esc(json)}">Copy</button></div>
      <p class="hint">Then ask: “Read the Sheet guide, then design a pricing page for a note-taking app.”</p>`,
    onOpen: d => d.querySelectorAll('[data-copy]').forEach(b => b.addEventListener('click', () => copy(b.dataset.copy))),
  });
}

// ---------- render ----------
export function render() {
  const active = document.activeElement;
  if (panel.contains(active) && active.matches('input:not([type=checkbox]):not([type=color]):not([type=range]), textarea, select')) return;
  const found = selectedNodes();
  const nodes = found.map(f => f.node);
  const scroll = panel.scrollTop;
  if (!nodes.length) { panel.innerHTML = pagePanel(); bind([]); panel.scrollTop = scroll; return; }
  if (mode === 'code') {
    panel.innerHTML = section('Code', `<div class="p-seg wide" style="margin-bottom:10px">${[['inline-styles', 'JSX'], ['tailwind', 'Tailwind'], ['html', 'HTML']].map(([f, l]) => `<button class="p-text-btn ${codeFormat === f ? 'on' : ''}" data-code-format="${f}">${l}</button>`).join('')}</div><pre class="code-block" id="code-out">Generating…</pre><div class="p-row one" style="margin-top:8px"><button class="button" id="code-copy">Copy</button></div>`, iconBtn(icons.close, 'data-close-code', 'Back to design'), { name: 'code' }) + mcpSection();
    bind(nodes); loadCode(nodes[0]); return;
  }
  const n = nodes[0];
  const text = nodes.every(x => x.type === 'text');
  const container = nodes.length === 1 && ['artboard', 'frame'].includes(n.type);
  if (nodes.every(x => x.type === 'svg-element')) {
    // An SVG element: its blending and its paint (fill and stroke attributes).
    panel.innerHTML = blendingSection(nodes) + svgPaintSection(nodes) + (nodes.length === 1 ? exportSection(nodes) + cssSection(nodes) : '') + mcpSection();
    bind(nodes); panel.scrollTop = scroll; return;
  }
  panel.innerHTML = layoutSection(nodes, found[0])
    + (container ? flexSection(nodes, found[0]) : '')
    + (!text && n.type !== 'svg' ? radiusSection(nodes) : '')
    + blendingSection(nodes)
    + (n.type !== 'svg' ? fillSection(nodes) : '')
    + (text ? textSection(nodes) + underlineSection(nodes) : outlineSection(nodes))
    + (n.type !== 'svg' ? borderSection(nodes) : '')
    + shadowSection(nodes, false)
    + (!text ? shadowSection(nodes, true) : '')
    + filtersSection(nodes)
    + (!text ? selectionColorsSection(nodes) : '')
    + (nodes.length === 1 ? exportSection(nodes) + cssSection(nodes) + commentsSection(nodes) : '')
    + mcpSection();
  bind(nodes);
  panel.scrollTop = scroll;
}
export function toggleCode() { mode = mode === 'code' ? 'design' : 'code'; render(); }

async function loadCode(n) {
  const out = $('#code-out');
  try {
    let text;
    if (codeFormat === 'html') { const { renderNode } = await import('/core/render.mjs'); text = renderNode(n, { artboard: n.type === 'artboard', names: true }); }
    else text = await tool('get_jsx', { nodeId: n.id, format: codeFormat });
    if (out.isConnected) out.textContent = text;
  } catch (e) { out.textContent = e.message; }
}

// ---------- behavior ----------
function bind(nodes) {
  const q = s => panel.querySelector(s), qa = s => panel.querySelectorAll(s);
  const n = nodes[0];
  q('#connect-agent')?.addEventListener('click', connectDialog);
  bindPresentationShare(panel, render);
  q('[data-close-code]')?.addEventListener('click', () => { mode = 'design'; render(); });
  qa('[data-code-format]').forEach(b => b.addEventListener('click', () => { codeFormat = b.dataset.codeFormat; render(); }));
  q('#code-copy')?.addEventListener('click', () => copy($('#code-out').textContent));
  bindColors(nodes);
  if (!n) return;

  qa('input[data-key]').forEach(input => {
    const key = input.dataset.key;
    const commit = (raw, live) => {
      let styles;
      if (key === 'left' || key === 'top') styles = { [key]: `${px(raw)}px` };
      else if (key === 'rotate') styles = px(raw) ? { rotate: `${px(raw)}deg` } : { rotate: 'unset', transformOrigin: 'unset' };
      else if (key === 'opacity') styles = { opacity: String(Math.max(0, Math.min(100, px(raw))) / 100) };
      else if (key === 'letterSpacing') styles = { letterSpacing: /px$/.test(raw.trim()) ? raw.trim() : `${px(raw) / 100}em` };
      else if (key === 'width' || key === 'height') {
        if (!/^-?[\d.]+/.test(raw.trim())) return;
        styles = { [key]: `${px(raw)}px` };
        const { parent } = nodeOf(n.id);
        const flex = /flex/.test(parent?.styles?.display || '');
        if (flex && (key === 'width') === !/column/.test(parent.styles.flexDirection || '')) Object.assign(styles, { flexGrow: 'unset', flexShrink: '0' });
      } else if (key === 'gradientAngle') { if (!live) setGradientAngle(n, px(raw)); return; }
      else if (/^filter-\d+$/.test(key)) { if (!live) setFilter(n, +key.split('-')[1], { arg: raw.trim() }); return; }
      else if (/^s[xybs]-\d+$/.test(key)) { if (!live) setShadow(n, key, raw); return; }
      else if (key === 'gap' && /auto/i.test(raw)) return;
      else styles = { [key]: toValue(key, raw) };
      if (live) { for (const [k, v] of Object.entries(styles)) preview(nodes, k, v === 'unset' ? '' : v); return; }
      set(styles, nodes);
    };
    input.addEventListener('change', () => commit(input.value, false));
    input.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter') input.blur();
      if (e.key === 'Escape') { input.blur(); render(); }
      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && /^-?[\d.]+/.test(input.value)) {
        e.preventDefault();
        input.value = `${fmt(px(input.value) + (e.shiftKey ? 10 : 1) * (e.key === 'ArrowUp' ? 1 : -1))}${input.value.replace(/^-?[\d.]+/, '')}`;
        commit(input.value, false);
      }
    });
    const label = input.parentElement.querySelector('[data-scrub]');
    if (label) scrubbable(label, input, commit);
  });
  qa('select[data-select]').forEach(sel => sel.addEventListener('change', () => set({ [sel.dataset.select]: sel.value }, nodes)));

  // layout
  qa('[data-size-menu]').forEach(b => b.addEventListener('click', e => {
    e.preventDefault();
    const axis = b.dataset.sizeMenu, { node, parent } = nodeOf(n.id);
    const current = sizeMode(node, parent, axis);
    menu(b, (node.type === 'artboard' ? ['fixed', 'fit'] : ['fixed', 'fit', 'fill']).map(m => ({ label: m === 'fit' ? 'Fit content' : m === 'fill' ? 'Fill container' : 'Fixed', checked: m === current, run: () => set(sizeStyles(node, parent, axis, m), [node]) })), { align: 'end' });
  }));
  q('[data-fit-all]')?.addEventListener('click', () => { const { node, parent } = nodeOf(n.id); set({ ...sizeStyles(node, parent, 'x', 'fit'), ...sizeStyles(node, parent, 'y', 'fit') }, [node]); });
  q('[data-fill-all]')?.addEventListener('click', () => { const { node, parent } = nodeOf(n.id); if (node.type !== 'artboard') set({ ...sizeStyles(node, parent, 'x', 'fill'), ...sizeStyles(node, parent, 'y', 'fill') }, [node]); });
  q('[data-rotate90]')?.addEventListener('click', () => set({ rotate: `${(px(n.styles.rotate) + 90) % 360}deg` }, nodes));
  qa('[data-flip]').forEach(b => b.addEventListener('click', () => {
    const [sx = 1, sy = sx] = String(n.styles.scale || '1 1').split(/\s+/).map(Number);
    const next = b.dataset.flip === 'x' ? [-sx, sy] : [sx, -sy];
    set({ scale: next[0] === 1 && next[1] === 1 ? 'unset' : `${next[0]} ${next[1]}` }, nodes);
  }));
  q('[data-wrap-flex]')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('sheet:wrap-flex')));
  q('[data-absolute]')?.addEventListener('change', e => {
    ui('update_styles', { updates: nodes.map(x => {
      if (!e.target.checked) return { nodeIds: [x.id], styles: { position: 'unset', left: 'unset', top: 'unset' } };
      const el = elementFor(x.id);
      return { nodeIds: [x.id], styles: { position: 'absolute', left: `${Math.round(el?.offsetLeft || 0)}px`, top: `${Math.round(el?.offsetTop || 0)}px` } };
    }) }).catch(fail);
  });

  // flex
  qa('[data-add-flex]').forEach(b => b.addEventListener('click', () => set({ display: 'flex', flexDirection: 'column', gap: n.styles.gap || '8px' }, [n])));
  q('[data-remove-flex]')?.addEventListener('click', () => set({ display: 'unset', flexDirection: 'unset', flexWrap: 'unset', gap: 'unset', alignItems: 'unset', justifyContent: 'unset' }, [n]));
  qa('[data-dir]').forEach(b => b.addEventListener('click', () => set({ flexDirection: b.dataset.dir }, [n])));
  q('[data-wrap]')?.addEventListener('click', () => set({ flexWrap: n.styles.flexWrap === 'wrap' ? 'unset' : 'wrap' }, [n]));
  q('[data-between]')?.addEventListener('click', () => set({ justifyContent: n.styles.justifyContent === 'space-between' ? 'start' : 'space-between' }, [n]));
  qa('[data-align]').forEach(b => b.addEventListener('click', () => {
    const [main, cross] = b.dataset.align.split('|');
    set({ ...(n.styles.justifyContent === 'space-between' ? {} : { justifyContent: main }), alignItems: cross }, [n]);
  }));
  q('[data-pad-toggle]')?.addEventListener('click', () => { expanded.padding = !expanded.padding; render(); });
  q('[data-clip]')?.addEventListener('change', e => set({ overflow: e.target.checked ? 'clip' : 'visible' }, [n]));

  // radius
  q('[data-radius-toggle]')?.addEventListener('click', () => { expanded.radius = !expanded.radius; render(); });
  const slider = q('[data-radius-slider]');
  slider?.addEventListener('input', () => { preview(nodes, 'borderRadius', `${slider.value}px`); const f = q('input[data-key="borderRadius"]'); if (f) f.value = slider.value; });
  slider?.addEventListener('change', () => set({ borderRadius: `${slider.value}px` }, nodes));

  // blending
  q('[data-visibility]')?.addEventListener('click', () => ui('set_node_flags', { nodeIds: nodes.map(x => x.id), hidden: !nodes.every(x => x.hidden) }).catch(fail));

  // fill
  qa('[data-add-fill]').forEach(b => b.addEventListener('click', () => set(n.type === 'text' ? { color: '#000000' } : { backgroundColor: '#FFFFFF' }, [n])));
  q('[data-remove-fill]')?.addEventListener('click', () => set({ backgroundColor: 'unset', backgroundImage: 'unset', backgroundSize: 'unset', backgroundPosition: 'unset', backgroundRepeat: 'unset' }, [n]));
  qa('[data-fill-type]').forEach(b => b.addEventListener('click', () => {
    const t = b.dataset.fillType;
    const c = parseColor(n.styles.backgroundColor);
    const base = c?.hex ? `#${c.hex}` : '#FFFFFF';
    if (t === 'solid') set({ backgroundImage: 'unset', backgroundSize: 'unset', backgroundPosition: 'unset', backgroundRepeat: 'unset', backgroundColor: base }, [n]);
    if (t === 'gradient') set({ backgroundColor: 'unset', backgroundImage: `linear-gradient(180deg, ${base} 0%, #000000 100%)` }, [n]);
    if (t === 'image') imageFill(n);
  }));
  q('[data-image-url]')?.addEventListener('change', e => { const url = e.target.value.trim(); if (!/^https:\/\//.test(url)) { toast('Use an https:// image URL', { error: true }); return; } set({ backgroundImage: `url(${url})` }, [n]); });

  // text
  q('[data-font-family]')?.addEventListener('click', e => fontPicker(e.currentTarget, nodes));
  q('[data-font-weight]')?.addEventListener('click', e => weightPicker(e.currentTarget, nodes));
  qa('[data-text-align]').forEach(b => b.addEventListener('click', () => set({ textAlign: b.dataset.textAlign === 'left' ? 'unset' : b.dataset.textAlign }, nodes)));
  qa('[data-valign]').forEach(b => b.addEventListener('click', () => set(b.dataset.valign === 'start' ? { display: 'unset', flexDirection: 'unset', justifyContent: 'unset' } : { display: 'flex', flexDirection: 'column', justifyContent: b.dataset.valign }, nodes)));
  q('[data-italic]')?.addEventListener('click', () => set({ fontStyle: nodes.every(x => x.styles.fontStyle === 'italic') ? 'unset' : 'italic' }, nodes));
  q('[data-text-options]')?.addEventListener('click', e => menu(e.currentTarget, [
    { heading: 'Case' },
    ...[['none', 'As typed'], ['uppercase', 'UPPERCASE'], ['lowercase', 'lowercase'], ['capitalize', 'Title Case']].map(([v, l]) => ({ label: l, checked: (n.styles.textTransform || 'none') === v, run: () => set({ textTransform: v === 'none' ? 'unset' : v }, nodes) })),
    'sep', { heading: 'Decoration' },
    { label: 'Strikethrough', checked: /line-through/.test(n.styles.textDecoration || ''), run: () => set({ textDecoration: /line-through/.test(n.styles.textDecoration || '') ? 'unset' : 'line-through' }, nodes) },
    'sep', { heading: 'Wrapping' },
    { label: 'Keep on one line', checked: /^(pre|nowrap)$/.test(n.styles.whiteSpace || ''), run: () => set({ whiteSpace: /^(pre|nowrap)$/.test(n.styles.whiteSpace || '') ? 'pre-wrap' : 'nowrap' }, nodes) },
    { label: 'Truncate with …', checked: n.styles.textOverflow === 'ellipsis', run: () => set(n.styles.textOverflow === 'ellipsis' ? { textOverflow: 'unset', overflow: 'unset', whiteSpace: 'pre-wrap' } : { textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap' }, nodes) },
  ], { align: 'end' }));
  qa('[data-underline]').forEach(b => b.addEventListener('click', () => set({ textDecoration: b.dataset.underline === 'on' ? 'underline' : 'unset', textDecorationThickness: 'unset', textUnderlineOffset: 'unset' }, nodes)));

  // outline, border, text stroke
  q('[data-add-outline]')?.addEventListener('click', () => set({ outlineWidth: '1px', outlineStyle: 'solid', outlineColor: '#000000', outlineOffset: '0px' }, [n]));
  q('[data-remove-outline]')?.addEventListener('click', () => set({ outlineWidth: 'unset', outlineStyle: 'unset', outlineColor: 'unset', outlineOffset: 'unset' }, [n]));
  qa('[data-add-border]').forEach(b => b.addEventListener('click', () => { if (!borderState(n.styles)) set({ borderWidth: '1px', borderStyle: 'solid', borderColor: '#000000' }, [n]); }));
  q('[data-remove-border]')?.addEventListener('click', () => set(clearBorders(), [n]));
  const bw = q('[data-border-width]');
  bw?.addEventListener('change', () => { const b = borderState(n.styles); set(borderSideStyles(b.side, { ...b, width: `${px(bw.value)}px` }), [n]); });
  bw?.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') bw.blur(); });
  q('[data-border-side]')?.addEventListener('change', e => set(borderSideStyles(e.target.value, borderState(n.styles)), [n]));
  q('[data-border-options]')?.addEventListener('click', e => { const b = borderState(n.styles); menu(e.currentTarget, ['solid', 'dashed', 'dotted'].map(st => ({ label: st[0].toUpperCase() + st.slice(1), checked: (b.style || 'solid') === st, run: () => set(borderSideStyles(b.side, { ...b, style: st }), [n]) })), { align: 'end' }); });
  q('[data-add-text-stroke]')?.addEventListener('click', () => set({ WebkitTextStrokeWidth: '1px', WebkitTextStrokeColor: '#000000' }, [n]));
  q('[data-remove-text-stroke]')?.addEventListener('click', () => set({ WebkitTextStrokeWidth: 'unset', WebkitTextStrokeColor: 'unset' }, [n]));

  // shadows & filters
  const shadowKey = n.type === 'text' ? 'textShadow' : 'boxShadow';
  qa('[data-add-shadow]').forEach(b => b.addEventListener('click', () => {
    const list = parseShadows(n.styles[shadowKey]);
    list.push({ inset: b.dataset.addShadow === 'inset', x: 0, y: 4, blur: 12, spread: 0, color: '#00000026' });
    set({ [shadowKey]: shadowString(list, n.type === 'text') }, [n]);
  }));
  qa('[data-remove-shadow]').forEach(b => b.addEventListener('click', () => {
    const list = parseShadows(n.styles[shadowKey]); list.splice(+b.dataset.removeShadow, 1);
    set({ [shadowKey]: shadowString(list, n.type === 'text') }, [n]);
  }));
  q('[data-add-filter]')?.addEventListener('click', () => set({ filter: `${n.styles.filter ? n.styles.filter + ' ' : ''}blur(4px)` }, [n]));
  qa('[data-filter-fn]').forEach(sel => sel.addEventListener('change', () => { const fn = sel.value.replace(/^backdrop-/, ''); setFilter(n, +sel.dataset.filterFn, { fn, backdrop: sel.value.startsWith('backdrop-'), arg: FILTERS[fn] || '12px' }); }));
  qa('[data-remove-filter]').forEach(b => b.addEventListener('click', () => setFilter(n, +b.dataset.removeFilter, null)));

  // export presets (saved on the layer; used by export "nodes-with-exports-only")
  q('[data-add-export]')?.addEventListener('click', () => ui('set_exports', { nodeId: n.id, exports: [...(n.exports || []), { format: 'png', scale: '2x' }] }).catch(fail));
  qa('[data-remove-export]').forEach(b => b.addEventListener('click', () => ui('set_exports', { nodeId: n.id, exports: (n.exports || []).filter((_, i) => i !== +b.dataset.removeExport) }).catch(fail)));
  qa('[data-export-scale],[data-export-format]').forEach(sel => sel.addEventListener('change', () => {
    const scale = sel.dataset.exportScale !== undefined;
    const i = +(scale ? sel.dataset.exportScale : sel.dataset.exportFormat);
    ui('set_exports', { nodeId: n.id, exports: (n.exports || []).map((e, j) => j !== i ? e : { ...e, [scale ? 'scale' : 'format']: sel.value }) }).catch(fail);
  }));
  q('[data-run-export]')?.addEventListener('click', () => (n.exports || []).forEach(e => download(n, e.format, e.scale)));
  q('[data-export-now]')?.addEventListener('click', () => download(n, 'png', '2x'));

  // CSS + comments
  const details = q('#css-details');
  details?.addEventListener('toggle', () => details.open ? sessionStorage.setItem('sheet-css-open', '1') : sessionStorage.removeItem('sheet-css-open'));
  let cssApplyVersion = 0, cssSavedVersion = 0;
  q('#css-editor')?.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) q('#css-apply').click(); });
  q('#css-apply')?.addEventListener('click', () => {
    const editor = q('#css-editor'), submitted = editor.value, version = ++cssApplyVersion;
    const next = Object.fromEntries(parseDeclarations(submitted).map(([k, v]) => [camel(k), v]));
    const removed = Object.keys(n.styles).filter(k => !(k in next));
    ui('update_styles', { updates: [{ nodeIds: [n.id], styles: { ...Object.fromEntries(removed.map(k => [k, 'unset'])), ...next } }] }).then(() => {
      if (!editor.isConnected || version < cssSavedVersion) return;
      cssSavedVersion = version;
      // Keyboard Apply keeps the textarea focused, so render may leave this DOM in place.
      // Advance its saved baseline without replacing edits typed while the save was pending.
      const draft = editor.value;
      editor.defaultValue = submitted;
      editor.value = draft;
    }).catch(fail);
  });
  q('#css-copy')?.addEventListener('click', () => copy(q('#css-editor').value));
  q('#comment-post')?.addEventListener('click', () => { const t = q('#comment-input').value; if (t.trim()) ui('add_comment', { nodeId: n.id, text: t }).catch(fail); });
  qa('[data-resolve]').forEach(b => b.addEventListener('click', () => { const t = store.file.comments.find(c => c.id === b.dataset.resolve); ui('set_comment_thread_status', { commentThreadId: t.id, status: t.status === 'open' ? 'resolved' : 'open' }).catch(fail); }));
  qa('[data-reply]').forEach(b => b.addEventListener('click', () => dialog({ title: 'Reply', body: '<textarea id="reply-text" style="height:100px;font-family:var(--ui)"></textarea>', actions: [{ label: 'Cancel' }, { label: 'Reply', primary: true, run: d => ui('reply_comment', { commentThreadId: b.dataset.reply, text: d.querySelector('#reply-text').value }) }] })));
}

const clearBorders = () => Object.fromEntries(['', ...SIDES].flatMap(k => ['Width', 'Style', 'Color'].map(p => [`border${k}${p}`, 'unset'])));
function borderSideStyles(side, b) {
  const width = b.width || '1px', style = b.style || 'solid', color = b.color || '#000000';
  if (side === 'all' || side === 'custom') return { ...clearBorders(), borderWidth: width, borderStyle: style, borderColor: color };
  const k = side[0].toUpperCase() + side.slice(1);
  return { ...clearBorders(), [`border${k}Width`]: width, [`border${k}Style`]: style, [`border${k}Color`]: color };
}
function setShadow(n, key, raw) {
  const prop = n.type === 'text' ? 'textShadow' : 'boxShadow';
  const all = parseShadows(n.styles[prop]);
  const [field, idx] = key.split('-');
  if (!all[+idx]) return;
  all[+idx][{ sx: 'x', sy: 'y', sb: 'blur', ss: 'spread' }[field]] = px(raw);
  set({ [prop]: shadowString(all, n.type === 'text') }, [n]);
}
function setFilter(n, index, patch) {
  const list = filterList(n);
  if (patch === null) list.splice(index, 1); else Object.assign(list[index], patch);
  set({ filter: filterString(list.filter(f => !f.backdrop)), backdropFilter: filterString(list.filter(f => f.backdrop)) }, [n]);
}
function setGradientAngle(n, angle) {
  const m = (n.styles.backgroundImage || '').match(/^linear-gradient\((?:in \w+ )?(?:-?[\d.]+deg,\s*)?(.*)\)$/);
  if (m) set({ backgroundImage: `linear-gradient(${angle}deg, ${m[1]})` }, [n]);
}

function bindColors(nodes) {
  const n = nodes[0];
  panel.querySelectorAll('.p-color[data-color]').forEach(row => {
    const key = row.dataset.color;
    const hex = row.querySelector('.p-hex'), alpha = row.querySelector('.p-alpha'), picker = row.querySelector('input[type=color]');
    const commit = (value, live) => {
      if (key === 'pageBackground') { if (live) $('#canvas').style.background = value; else ui('set_page_background', { pageId: page().id, background: value }).catch(fail); return; }
      if (live && (key.startsWith('sel:') || key.startsWith('shadow-') || key.startsWith('stop-') || key === 'borderColorAny')) return;
      if (key.startsWith('sel:')) return replaceColor(nodes, key.slice(4), value);
      if (key.startsWith('shadow-')) { const prop = n.type === 'text' ? 'textShadow' : 'boxShadow'; const list = parseShadows(n.styles[prop]); list[+key.split('-')[1]].color = value; return set({ [prop]: shadowString(list, n.type === 'text') }, [n]); }
      if (key.startsWith('stop-')) {
        const m = (n.styles.backgroundImage || '').match(/^linear-gradient\((?:in \w+ )?((?:-?[\d.]+deg),\s*)?(.*)\)$/);
        if (!m) return;
        const stops = splitStops(m[2]); stops[+key.split('-')[1]].color = value;
        return set({ backgroundImage: `linear-gradient(${m[1] || ''}${stops.map(s => `${s.color} ${s.pos}`).join(', ')})` }, [n]);
      }
      if (key === 'borderColorAny') { const b = borderState(n.styles); return set(borderSideStyles(b.side, { ...b, color: value }), [n]); }
      if (live) preview(nodes, key, value); else set({ [key]: value }, nodes);
    };
    const currentHex = () => hex && /^[0-9a-f]{6}$/i.test(hex.value) ? hex.value : null;
    picker?.addEventListener('input', () => { row.querySelector('.p-swatch i').style.background = picker.value; if (hex) hex.value = picker.value.slice(1).toUpperCase(); commit(colorString(picker.value.slice(1), px(alpha?.value ?? 100)), true); });
    picker?.addEventListener('change', () => commit(colorString(picker.value.slice(1), px(alpha?.value ?? 100)), false));
    hex?.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') hex.blur(); });
    hex?.addEventListener('change', () => {
      const v = hex.value.trim().replace(/^#/, '');
      if (/^[0-9a-f]{3}$/i.test(v)) commit(colorString([...v].map(c => c + c).join(''), px(alpha?.value ?? 100)), false);
      else if (/^[0-9a-f]{6}$/i.test(v)) commit(colorString(v, px(alpha?.value ?? 100)), false);
      else commit(hex.value.trim(), false);
    });
    alpha?.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') alpha.blur(); });
    alpha?.addEventListener('change', () => { const c = currentHex(); if (c) commit(colorString(c, Math.max(0, Math.min(100, px(alpha.value)))), false); });
    const pickToken = e => tokenMenu(e.currentTarget, value => commit(value, false));
    row.querySelector('[data-tokens]')?.addEventListener('click', pickToken);
    row.querySelector('.p-token')?.addEventListener('click', pickToken);
    row.querySelector('[data-eyedropper]')?.addEventListener('click', async () => {
      if (!window.EyeDropper) { toast('Your browser has no eyedropper; use Chrome or Edge'); return; }
      try { const { sRGBHex } = await new window.EyeDropper().open(); commit(colorString(sRGBHex.slice(1), 100), false); } catch {}
    });
  });
}
function tokenMenu(anchor, apply) {
  const colors = store.file.tokens.filter(t => t.type === 'color');
  if (!colors.length) { toast('No color tokens yet — add them in the Theme tab'); return; }
  menu(anchor, colors.map(t => ({ label: t.name.replace(/^--/, ''), run: () => apply(`var(${t.name})`) })), { align: 'end' });
}
// Replace one color everywhere inside the selection (styles and SVG paint), as one undo step each.
async function replaceColor(nodes, from, to) {
  await ui('replace_color', { nodeIds: nodes.map(n => n.id), from, to }).catch(fail);
}

function imageFill(n) {
  dialog({ title: 'Image fill', body: '<label for="img-url">Image URL</label><input id="img-url" type="url" placeholder="https://…"><label for="img-fit">Fit</label><select id="img-fit"><option value="cover">Fill</option><option value="contain">Fit</option><option value="100% 100%">Stretch</option></select>', actions: [{ label: 'Cancel' }, { label: 'Apply', primary: true, run: d => {
    const url = d.querySelector('#img-url').value.trim();
    if (!/^https:\/\//.test(url)) throw Error('Use an https:// image URL');
    return set({ backgroundColor: 'unset', backgroundImage: `url(${url})`, backgroundSize: d.querySelector('#img-fit').value, backgroundPosition: '50%', backgroundRepeat: 'no-repeat' }, [n]);
  } }] });
}

async function download(n, format, scale) {
  try {
    const r = await fetch(`/api/export?fileId=${store.file.id}&nodeId=${encodeURIComponent(n.id)}&format=${format}&scale=${scale}`, { headers: { Authorization: `Bearer ${store.token}` } });
    if (!r.ok) throw Error((await r.json()).error);
    const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = `${n.name}${scale !== '1x' ? `@${scale}` : ''}.${format}`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  } catch (e) { fail(e); }
}

async function fontPicker(anchor, nodes) {
  const initial = await ui('fonts', { query: '', limit: 60 }).catch(() => []);
  const toItems = names => names.map(name => ({ label: name, run: async () => {
    const info = await ui('font_info', { familyNames: [name] }).catch(() => null);
    const weights = info?.fontsPerFamily?.[name]?.filter(f => !f.isItalic).map(f => f.weight) || [];
    const current = parseInt(nodes[0].styles.fontWeight || '400');
    const weight = !weights.length || weights.includes(current) ? undefined : String(weights.reduce((a, b) => Math.abs(b - current) < Math.abs(a - current) ? b : a));
    set({ fontFamily: name, ...(weight ? { fontWeight: weight } : {}) }, nodes);
  } }));
  let timer;
  menu(anchor, toItems(initial), { className: 'fonts', search: { onInput: (q, update) => { clearTimeout(timer); timer = setTimeout(async () => update(toItems(await ui('fonts', { query: q, limit: 60 }).catch(() => []))), 120); } } });
}
async function weightPicker(anchor, nodes) {
  const family = displayFamily(nodes[0].styles.fontFamily || 'system-ui').replace(/^System Sans-Serif$/, 'system-ui');
  const info = await ui('font_info', { familyNames: [family] }).catch(() => null);
  const styles = info?.fontsPerFamily?.[family]?.length ? info.fontsPerFamily[family] : Object.keys(WEIGHTS).map(w => ({ weight: +w, isItalic: false, style: WEIGHTS[w] }));
  const cur = `${nodes[0].styles.fontWeight || 400}${nodes[0].styles.fontStyle === 'italic' ? 'i' : ''}`;
  menu(anchor, styles.map(s => ({ label: s.style, checked: `${s.weight}${s.isItalic ? 'i' : ''}` === cur, run: () => set({ fontWeight: String(s.weight), fontStyle: s.isItalic ? 'italic' : 'unset' }, nodes) })));
}

let lastKey = '', lastFile = null, lastRevision = null;
on(reason => {
  if (reason === 'tool') return;
  const file = store.file, found = selectedNodes();
  const key = JSON.stringify([store.selection, mode, file.activePageId, page().background, file.comments.length, store.activity[0]?.time]);
  // Serializing a selected artboard on every change is slow on big designs; the edit log says
  // whether anything under the selection changed.
  const touched = lastFile === file ? touchedSince(file, lastRevision) : null;
  const edited = !touched || found.some(f => touched.has(f.artboard.id));
  lastFile = file; lastRevision = file.revision;
  if (key === lastKey && !edited && reason !== 'selection') return;
  lastKey = key;
  render();
});
