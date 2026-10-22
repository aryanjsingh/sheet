// The canvas: renders artboards with the shared renderer, and handles selection,
// moving, reordering, resizing, drawing, inline text editing, zoom and pan.
import { renderNode, snapTextWidths, forgetFontMetrics, BASE_CSS, tokenCSS, familiesIn, fontFaceCSS } from '/core/render.mjs';
import { isGenericFamily } from '/core/css.mjs';
import { store, on, emit, ui, select, page, nodeOf, touchedSince } from './store.mjs';
import { $, h, esc, toast, fail } from './ui-kit.mjs';
import { shownMode } from './sizing.mjs';
import { fitView, recenterView, MIN_ZOOM } from './viewport.mjs';

const canvas = $('#canvas'), world = $('#world'), labels = $('#labels');
const hoverBox = $('#hover-box'), selectionLayer = $('#selection'), dropLine = $('#drop-line'), marquee = $('#marquee');
// Each design page keeps its rendered boards while its tab stays open, so switching tabs or pages
// shows them again instead of rebuilding and re-measuring every artboard.
const layers = new Map(); // view key → { el, boards, file, revision, stale }
const LAYER_LIMIT = 6;
let layer = null, boards = new Map(); // the shown layer's artboardId → { el, content, key }
let editing = null, gesture = null, spaceDown = false, hoverId = null;
export const isGestureActive = () => !!gesture;

document.head.append(h(`<style>${BASE_CSS}</style>`));
const tokenPanels = [$('#left'), $('#right')];
// One per open design: replacing a design's @font-face rules reloads its fonts and re-measures every board.
const fileFontStyles = new Map(); // fileId → <style>
// Design tokens apply only under elements marked with their design (its page layers and the panels
// that show token swatches). Tokens on :root made every tab switch restyle the whole document.
const fileTokenStyles = new Map(); // fileId → <style>
const tokensOf = file => fileTokenStyles.get(file.id)?.textContent || '';

// ---------- view ----------
export function view() {
  const key = JSON.stringify([store.file.id, store.file.activePageId]);
  return (store.views[key] ||= { zoom: 0.5, x: 80, y: 80, fitted: false, fitIds: null, viewport: visibleArea() });
}
function applyView() {
  const v = view();
  world.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.zoom})`;
  labels.style.transform = `translate(${v.x}px, ${v.y}px)`;
  sharpenAfterZoom(v.zoom);
  settleVisibleBaselines();
  const all = [...boards.values()];
  const widths = all.map(b => parseFloat(b.width) || b.content.offsetWidth || 0);
  all.forEach((b, i) => fitLabel(b, v.zoom, widths[i]));
  const label = `${Number((v.zoom * 100).toFixed(v.zoom < 0.1 ? 1 : 0))}%`;
  if (zoomButton.textContent !== label) zoomButton.textContent = label;
  drawOverlay();
  renderPins();
}
const zoomButton = $('#zoom-button');
// Text baselines are placed from screen rects, which are too coarse when the page is zoomed far out
// (a 1/64px step on screen is most of a pixel in the design). Boards settled then get their
// baselines once they are on screen at a closer zoom; until then the error is invisibly small.
const PRECISE_ZOOM = 0.25;
function settle(list) {
  const baselines = view().zoom >= PRECISE_ZOOM;
  snapTextWidths(list.map(b => b.content), { baselines });
  for (const b of list) b.baselines = baselines;
}
let baselineTimer = 0;
function settleVisibleBaselines() {
  clearTimeout(baselineTimer);
  if (view().zoom < PRECISE_ZOOM) return;
  baselineTimer = setTimeout(() => {
    if (gesture) return settleVisibleBaselines();
    if (!store.file || view().zoom < PRECISE_ZOOM) return;
    const v = view(), a = visibleArea();
    const left = -v.x / v.zoom, top = -v.y / v.zoom, right = (a.width - v.x) / v.zoom, bottom = (a.height - v.y) / v.zoom;
    const list = [...boards.values()].filter(b => {
      if (b.baselines !== false) return false;
      const x = parseFloat(b.el.style.left) || 0, y = parseFloat(b.el.style.top) || 0;
      return x < right && y < bottom && x + b.el.offsetWidth > left && y + b.el.offsetHeight > top;
    });
    if (list.length) settle(list);
  }, 150);
}
// #world is its own compositor layer (will-change: transform), so panning moves pixels instead of
// repainting every layer. Chromium keeps such a layer at the scale it was drawn (WebKit redraws it
// sharp by itself); once zooming stops, drop it for a frame so the artwork is redrawn at the new zoom.
const keepsRasterScale = /\bChrome\//.test(navigator.userAgent);
let drawnZoom = null, sharpenTimer = 0;
function sharpenAfterZoom(zoom) {
  if (!keepsRasterScale) return;
  if (drawnZoom === null) drawnZoom = zoom;
  clearTimeout(sharpenTimer);
  if (zoom === drawnZoom) return;
  sharpenTimer = setTimeout(() => {
    if (gesture) return sharpenAfterZoom(zoom);
    drawnZoom = zoom;
    world.style.willChange = 'auto';
    requestAnimationFrame(() => requestAnimationFrame(() => { world.style.willChange = ''; }));
  }, 250);
}
// Board names stay at screen size and never run past their board: truncated with "…", hidden when there's no room.
function fitLabel(b, zoom, boardWidth) {
  const width = boardWidth * zoom, x = (parseFloat(b.el.style.left) || 0) * zoom, y = (parseFloat(b.el.style.top) || 0) * zoom;
  const fit = `${x}|${y}|${width}|${b.unlabeled}`;
  if (b.fit === fit) return;
  b.fit = fit;
  b.label.style.transform = `translate(${x}px, ${y}px) translateY(-100%)`;
  b.label.style.maxWidth = `${Math.max(0, width)}px`;
  b.label.style.visibility = b.unlabeled || width < 16 ? 'hidden' : '';
}
// After a board moves or resizes on the canvas (before its edit is saved).
function syncLabels() {
  const zoom = view().zoom, all = [...boards.values()];
  const widths = all.map(b => parseFloat(b.content.firstElementChild?.style.width) || parseFloat(b.width) || b.content.offsetWidth || 0);
  all.forEach((b, i) => fitLabel(b, zoom, widths[i]));
}
// Unitless numbers are pixels (imported files may store left: 3290).
const px = v => typeof v === 'number' ? `${v}px` : v;

// The canvas area (panels are docked beside it, so all of it is visible).
export function visibleArea() {
  const c = canvas.getBoundingClientRect();
  return { left: 0, top: 0, right: c.width, bottom: c.height, width: c.width, height: c.height, cx: c.width / 2, cy: c.height / 2 };
}
export function setZoom(zoom, anchor = { x: visibleArea().cx, y: visibleArea().cy }) {
  const v = view();
  v.fitIds = null;
  const z = Math.min(64, Math.max(MIN_ZOOM, zoom));
  v.x = anchor.x - (anchor.x - v.x) * (z / v.zoom);
  v.y = anchor.y - (anchor.y - v.y) * (z / v.zoom);
  v.zoom = z;
  applyView();
}
export function centerOn(x, y) {
  const v = view(), a = visibleArea();
  v.fitIds = null;
  v.x = a.cx - x * v.zoom;
  v.y = a.cy - y * v.zoom;
  applyView();
}
export function zoomToFit(ids) {
  const v = view();
  const rects = [], c = canvas.getBoundingClientRect();
  for (const id of ids?.length ? ids : page().children.map(a => a.id)) {
    const el = elementFor(id);
    if (!el) continue;
    const r = el.getBoundingClientRect();
    rects.push({ x: (r.left - c.left - v.x) / v.zoom, y: (r.top - c.top - v.y) / v.zoom, w: r.width / v.zoom, h: r.height / v.zoom });
  }
  if (!rects.length) return;
  const x0 = Math.min(...rects.map(r => r.x)), y0 = Math.min(...rects.map(r => r.y));
  const x1 = Math.max(...rects.map(r => r.x + r.w)), y1 = Math.max(...rects.map(r => r.y + r.h));
  const a = visibleArea();
  Object.assign(v, fitView({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 }, a));
  v.fitted = true;
  v.fitIds = ids?.length ? [...ids] : []; // [] fits the page; null keeps a manual pan/zoom.
  v.viewport = a;
  applyView();
  return true;
}

// Watch the actual canvas, including panel toggles and responsive grid changes.
// Fit mode keeps the artwork visible; manual views keep the same world point at the center.
function resizeViewport() {
  if (!store.file) return false;
  const v = view(), area = visibleArea(), before = v.viewport;
  if (!area.width || !area.height) return false;
  v.viewport = area;
  if (!v.fitted || !before || (before.width === area.width && before.height === area.height)) return false;
  if (v.fitIds !== null && zoomToFit(v.fitIds)) return true;
  v.fitIds = null;
  Object.assign(v, recenterView(v, before, area));
  applyView();
  return true;
}
// ResizeObserver runs after layout and before paint. Updating only transforms here
// avoids a frame of stale artwork when the panels change the canvas dimensions.
new ResizeObserver(resizeViewport).observe(canvas);
const toWorld = (clientX, clientY) => { const c = canvas.getBoundingClientRect(), v = view(); return { x: (clientX - c.left - v.x) / v.zoom, y: (clientY - c.top - v.y) / v.zoom }; };

// ---------- fonts ----------
const loadedFamilies = new Set(['Inter']);
function ensureFonts() {
  const file = store.file;
  const touched = layer.fontsFile === file ? touchedSince(file, layer.fontsRevision) : null;
  layer.fontsFile = file; layer.fontsRevision = file.revision;
  if (touched?.size === 0) return;
  const families = new Set();
  for (const a of page().children) if (!touched || touched.has(a.id)) familiesIn(a, families);
  for (const f of families) {
    if (loadedFamilies.has(f) || isGenericFamily(f) || store.file.fonts?.some(x => x.family.toLowerCase() === f.toLowerCase())) continue;
    loadedFamilies.add(f);
    document.head.append(h(`<link rel="stylesheet" href="/api/fonts.css?family=${encodeURIComponent(f)}">`));
  }
}
// Fonts arrive one face at a time. Faces that land in the same frame are handled together, and
// only artboards that use a newly loaded family are measured again.
let arrivedFamilies = null;
// A family set through a design token (var(--font-body)) counts when the token CSS names it.
const usesFamily = (artboard, families) => [...familiesIn(artboard)].some(f => families.has(f.toLowerCase()) || (f.startsWith('var(') && [...families].some(x => tokensOf(store.file).toLowerCase().includes(x))));
document.fonts.addEventListener('loadingdone', event => {
  const families = event.fontfaces.map(face => face.family.replace(/^["']|["']$/g, '').toLowerCase());
  if (!families.length) return;
  if (!arrivedFamilies) { arrivedFamilies = new Set(); requestAnimationFrame(settleArrivedFonts); }
  for (const f of families) arrivedFamilies.add(f);
});
function settleArrivedFonts() {
  const families = arrivedFamilies;
  arrivedFamilies = null;
  forgetFontMetrics(document, families);
  for (const l of layers.values()) if (l !== layer) for (const f of families) (l.fontsArrived ||= new Set()).add(f);
  if (!store.file) return;
  const list = page().children.filter(a => boards.has(a.id) && usesFamily(a, families)).map(a => boards.get(a.id));
  if (list.length) { settle(list); drawOverlay(); }
}

// ---------- rendering ----------
function showLayer(file) {
  const key = JSON.stringify([file.id, file.activePageId]);
  let next = layers.get(key);
  if (!next) {
    next = { el: h(`<div class="world-layer" data-tokens="${esc(file.id)}"></div>`), labels: h('<div class="label-layer"></div>'), boards: new Map(), file: null, revision: null, fontsArrived: null };
    world.prepend(next.el);
    labels.append(next.labels);
  }
  layers.delete(key);
  layers.set(key, next);
  const switched = next !== layer;
  if (switched) {
    layer?.el.classList.add('away');
    layer?.labels.classList.add('away');
    next.el.classList.remove('away');
    next.labels.classList.remove('away');
    layer = next; boards = next.boards;
  }
  for (const [k, l] of layers) {
    if (l === layer) continue;
    if (layers.size > LAYER_LIMIT || !store.openTabs.includes(JSON.parse(k)[0])) { l.el.remove(); l.labels.remove(); layers.delete(k); }
  }
  return switched;
}

export function render() {
  const file = store.file, pg = page();
  // Set directly, not as a custom property: changing an inherited value restyles every layer on the page.
  canvas.style.background = pg.background || '#1E1E1E';
  const fileStyle = (styles, css) => {
    for (const [id, style] of styles) if (id !== file.id && !store.openTabs.includes(id)) { style.remove(); styles.delete(id); }
    if (!styles.has(file.id)) styles.set(file.id, document.head.appendChild(document.createElement('style')));
    const style = styles.get(file.id);
    if (style.textContent !== css) style.textContent = css;
  };
  fileStyle(fileTokenStyles, tokenCSS(file.tokens, `[data-tokens="${CSS.escape(file.id)}"]`));
  fileStyle(fileFontStyles, fontFaceCSS(file.fonts));
  for (const panel of tokenPanels) if (panel.dataset.tokens !== file.id) panel.dataset.tokens = file.id;
  showLayer(file);
  ensureFonts();
  // Serializing every artboard to spot changes costs real time on a big page; when the edits since
  // this page was last drawn are known, only the artboards they touched are compared.
  const dirty = layer.file === file ? touchedSince(file, layer.revision) : null;
  const host = layer.el, seen = new Set(), changed = [], before = new Map();
  let deferred = false;
  pg.children.forEach((a, index) => {
    seen.add(a.id);
    let b = boards.get(a.id);
    if (!b) {
      const el = h('<div class="board"><div class="board-content sheet-root"></div></div>');
      b = { el, label: h('<div class="board-label"><span class="label-text"></span></div>'), content: el.firstElementChild, key: '' };
      boards.set(a.id, b);
      host.append(el);
      layer.labels.append(b.label);
    }
    if (b.el.dataset.board !== a.id) { b.el.dataset.board = a.id; b.label.dataset.boardLabel = a.id; }
    b.el.style.left = px(a.styles.left) || '0px';
    b.el.style.top = px(a.styles.top) || '0px';
    // Only artboards get a name on the canvas; loose shapes and text on the page, and hidden layers, don't.
    b.unlabeled = a.type !== 'artboard' || a.styles.visibility === 'hidden' || a.styles.display === 'none';
    const name = b.label.firstElementChild;
    if (name.textContent !== a.name) name.textContent = a.name;
    b.width = a.styles.width;
    const working = file.working.includes(a.id);
    b.el.classList.toggle('working', working);
    const chip = b.label.querySelector('.agent-chip');
    if (working && !chip) b.label.append(h('<span class="agent-chip">Agent working</span>'));
    if (!working && chip) chip.remove();
    const key = b.key && dirty && !dirty.has(a.id) ? b.key : JSON.stringify(a);
    if (key !== b.key) {
      if (editing && b.content.contains(editing.el)) deferred = true;
      else {
        if (b.key && working) before.set(b, new Set([...b.content.querySelectorAll('[data-id]')].map(e => e.dataset.id)));
        b.key = key;
        b.content.innerHTML = renderNode(a, { ids: true, artboard: true });
        changed.push(b);
      }
    }
    if (host.children[index] !== b.el) host.insertBefore(b.el, host.children[index] || null); // DOM order = page order
  });
  for (const [id, b] of boards) if (!seen.has(id)) { b.el.remove(); b.label.remove(); boards.delete(id); }
  if (layer.fontsArrived) {
    const families = layer.fontsArrived;
    layer.fontsArrived = null;
    for (const a of pg.children) if (boards.has(a.id) && !changed.includes(boards.get(a.id)) && usesFamily(a, families)) changed.push(boards.get(a.id));
  }
  if (changed.length) {
    settle(changed);
    // The outline and the working glow follow the artboard's own corners (a rounded phone stays round).
    const radii = changed.map(b => b.content.firstElementChild ? getComputedStyle(b.content.firstElementChild).borderRadius : '');
    changed.forEach((b, i) => { b.content.style.borderRadius = radii[i]; if (before.has(b)) revealNew(b.content, before.get(b)); });
  }
  layer.file = file; layer.revision = deferred ? null : file.revision;
  $('#empty').hidden = pg.children.length > 0;
  if (!view().fitted && pg.children.length) { view().fitted = true; requestAnimationFrame(() => zoomToFit()); }
  applyView(); // Measurements must use this page's transform, including when returning to a resized page.
  resizeViewport();
}

// Layers an agent just added fade in with a brief outline, so the build is easy to follow.
function revealNew(content, before) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  for (const el of content.querySelectorAll('[data-id]')) {
    if (before.has(el.dataset.id) || !before.has(el.parentElement?.closest('[data-id]')?.dataset.id)) continue;
    el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 320, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
    el.animate([{ outline: '1.5px solid rgba(12, 140, 233, 0.9)', outlineOffset: '0px' }, { outline: '1.5px solid rgba(12, 140, 233, 0)', outlineOffset: '0px' }], { duration: 900, easing: 'ease-out' });
  }
}

function renderPins() {
  canvas.querySelectorAll('.comment-pin').forEach(p => p.remove());
  if (store.tool !== 'comment') return;
  const threads = store.file.comments.filter(c => c.pageId === store.file.activePageId);
  threads.forEach((t, i) => {
    const el = t.nodeId && elementFor(t.nodeId);
    if (!el) return;
    const r = el.getBoundingClientRect(), c = canvas.getBoundingClientRect();
    const pin = h(`<button class="comment-pin ${t.status === 'resolved' ? 'resolved' : ''}" style="left:${r.right - c.left - 6}px;top:${r.top - c.top + 6}px" aria-label="Comment ${i + 1}">${i + 1}</button>`);
    pin.addEventListener('click', () => { select([t.nodeId]); emit('comments'); });
    $('#overlay').append(pin);
  });
}

export const elementFor = id => layer?.el.querySelector(`[data-id="${CSS.escape(id)}"]`) ?? null;
// A layer's corner radii at the current zoom, for outlines drawn over it.
function screenRadius(el) {
  const cs = getComputedStyle(el), z = view().zoom;
  const corner = v => v.split(' ').map(p => /px$/.test(p) ? `${parseFloat(p) * z}px` : p).join(' ');
  return [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius].map(corner).join(' ');
}
function screenRect(el) { const r = el.getBoundingClientRect(), c = canvas.getBoundingClientRect(); return { x: r.left - c.left, y: r.top - c.top, w: r.width, h: r.height }; }

// ---------- overlay ----------
export function drawOverlay() {
  selectionLayer.replaceChildren();
  hoverBox.style.display = 'none';
  if (hoverId && !store.selection.includes(hoverId) && !gesture) {
    const el = elementFor(hoverId);
    if (el) { const r = screenRect(el); Object.assign(hoverBox.style, { display: 'block', left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px`, borderRadius: screenRadius(el) }); }
  }
  for (const b of boards.values()) { const on = store.selection.includes(b.el.dataset.board); b.el.classList.toggle('selected', on); b.label.classList.toggle('selected', on); }
  const rects = store.selection.map(id => ({ id, el: elementFor(id) })).filter(x => x.el);
  if (!rects.length || editing) return;
  for (const { el } of rects) {
    const r = screenRect(el);
    selectionLayer.append(h(`<div class="sel ${rects.length > 1 ? 'secondary' : ''}" style="left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px;border-radius:${screenRadius(el)}"></div>`));
  }
  const all = rects.map(x => screenRect(x.el));
  const x0 = Math.min(...all.map(r => r.x)), y0 = Math.min(...all.map(r => r.y)), x1 = Math.max(...all.map(r => r.x + r.w)), y1 = Math.max(...all.map(r => r.y + r.h));
  if (rects.length > 1) selectionLayer.append(h(`<div class="sel" style="left:${x0}px;top:${y0}px;width:${x1 - x0}px;height:${y1 - y0}px"></div>`));
  const z = view().zoom;
  const box = rects.length === 1 ? rects[0].el : null;
  // (An SVG element has no CSS box: its size is its drawn bounds.)
  const cssSize = k => box && !(box instanceof SVGElement && !(box instanceof SVGSVGElement)) ? parseFloat(getComputedStyle(box)[k]) : NaN;
  const w = Number.isFinite(cssSize('width')) ? cssSize('width') : (x1 - x0) / z, hh = Number.isFinite(cssSize('height')) ? cssSize('height') : (y1 - y0) / z;
  // The badge names hug/fill sizing: "358 × Fill 1006.5".
  const found = box && nodeOf(rects[0].id);
  const vector = found?.node.type === 'svg-element';
  const word = axis => { const m = found && !vector ? shownMode(found.node, found.parent, axis) : 'fixed'; return m === 'fixed' ? '' : `${m[0].toUpperCase()}${m.slice(1)} `; };
  selectionLayer.append(h(`<div class="size-badge" style="left:${(x0 + x1) / 2}px;top:${y1}px">${word('x')}${fmt(w)} × ${word('y')}${fmt(hh)}</div>`));
  if (found && /flex/.test(found.node.styles.display || '') && !gesture) spacingMarks(box, found.node);
  // Dashed outline on the parent layer.
  if (found && found.parent && found.parent.type && found.parent.type !== 'artboard') {
    const pe = elementFor(found.parent.id);
    if (pe) { const r = screenRect(pe); selectionLayer.prepend(h(`<div class="parent-outline" style="left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px"></div>`)); }
  }
  if (rects.length === 1 && !nodeOf(rects[0].id)?.node.locked && !vector) {
    for (const [name, x, y, cursor] of [['nw', x0, y0, 'nwse'], ['ne', x1, y0, 'nesw'], ['sw', x0, y1, 'nesw'], ['se', x1, y1, 'nwse']]) {
      selectionLayer.append(h(`<div class="handle" data-handle="${name}" style="left:${x}px;top:${y}px;cursor:${cursor}-resize"></div>`));
    }
    const edge = 6;
    selectionLayer.append(h(`<div class="edge" data-handle="n" style="left:${x0 + 6}px;top:${y0 - edge / 2}px;width:${Math.max(0, x1 - x0 - 12)}px;height:${edge}px;cursor:ns-resize"></div>`));
    selectionLayer.append(h(`<div class="edge" data-handle="s" style="left:${x0 + 6}px;top:${y1 - edge / 2}px;width:${Math.max(0, x1 - x0 - 12)}px;height:${edge}px;cursor:ns-resize"></div>`));
    selectionLayer.append(h(`<div class="edge" data-handle="w" style="left:${x0 - edge / 2}px;top:${y0 + 6}px;width:${edge}px;height:${Math.max(0, y1 - y0 - 12)}px;cursor:ew-resize"></div>`));
    selectionLayer.append(h(`<div class="edge" data-handle="e" style="left:${x1 - edge / 2}px;top:${y0 + 6}px;width:${edge}px;height:${Math.max(0, y1 - y0 - 12)}px;cursor:ew-resize"></div>`));
  }
}
// Marks in the gaps and paddings of a selected flex layout.
function spacingMarks(el, node) {
  const r = screenRect(el), cs = getComputedStyle(el), z = view().zoom;
  const column = /column/.test(cs.flexDirection);
  const mark = (x, y, vertical) => selectionLayer.append(h(`<div class="space-mark ${vertical ? 'v' : ''}" style="left:${x}px;top:${y}px"></div>`));
  const kids = [...el.children].filter(c => c.dataset.id && getComputedStyle(c).position !== 'absolute' && getComputedStyle(c).display !== 'none').map(screenRect);
  const pad = { t: parseFloat(cs.paddingTop) * z, r: parseFloat(cs.paddingRight) * z, b: parseFloat(cs.paddingBottom) * z, l: parseFloat(cs.paddingLeft) * z };
  const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
  if (pad.t >= 2) mark(cx, r.y + pad.t / 2, false);
  if (pad.b >= 2) mark(cx, r.y + r.h - pad.b / 2, false);
  if (pad.l >= 2) mark(r.x + pad.l / 2, cy, true);
  if (pad.r >= 2) mark(r.x + r.w - pad.r / 2, cy, true);
  if (/wrap/.test(cs.flexWrap) && cs.flexWrap !== 'nowrap') return;
  for (let i = 1; i < kids.length; i++) {
    const a = kids[i - 1], b = kids[i];
    if (column) { const g = b.y - (a.y + a.h); if (g >= 4) mark(cx, a.y + a.h + g / 2, false); }
    else { const g = b.x - (a.x + a.w); if (g >= 4) mark(a.x + a.w + g / 2, cy, true); }
  }
}
const fmt = n => Number.isInteger(Math.round(n * 10) / 10) ? String(Math.round(n)) : (Math.round(n * 10) / 10).toFixed(1);

// ---------- hit testing ----------
// Path of node ids from the artboard down to the deepest node under the pointer.
function pathAt(target) {
  const ids = [];
  for (let el = target.closest('[data-id]'); el && world.contains(el); el = el.parentElement?.closest('[data-id]')) ids.unshift(el.dataset.id);
  return ids;
}
// Design-tool style: click selects the top layer inside an artboard; double-click drills in;
// ⌘-click selects the deepest layer; clicks among siblings stay at the current depth.
function pickTarget(path, { deep = false, drill = false } = {}) {
  if (!path.length) return null;
  const visible = path.filter(id => !nodeOf(id)?.node.locked);
  if (!visible.length) return null;
  if (deep) return visible.at(-1);
  const current = store.selection[0];
  const idx = path.indexOf(current);
  if (idx >= 0) return drill ? path[Math.min(idx + 1, path.length - 1)] : current;
  const parentOfCurrent = current && nodeOf(current)?.parent.id;
  const siblingDepth = path.indexOf(parentOfCurrent);
  if (siblingDepth >= 0 && siblingDepth + 1 < path.length) return path[siblingDepth + 1];
  return path.length > 1 ? path[1] : path[0];
}

// ---------- pointer interactions ----------
canvas.addEventListener('pointermove', e => {
  if (gesture) return;
  const path = e.target.closest?.('.board-content') ? pathAt(e.target) : e.target.closest?.('[data-board-label]') ? [e.target.closest('[data-board-label]').dataset.boardLabel] : [];
  const next = store.tool === 'select' ? pickTarget(path, { deep: e.metaKey || e.ctrlKey }) : null;
  if (next !== hoverId) { hoverId = next; drawOverlay(); }
});
canvas.addEventListener('pointerleave', () => { if (hoverId) { hoverId = null; drawOverlay(); } });

canvas.addEventListener('pointerdown', e => {
  if (e.target.closest('.comment-pin') || editing?.el.contains(e.target)) return;
  if (editing) finishEditing();
  canvas.focus({ preventScroll: true });
  const v = view();
  if (e.button === 1 || spaceDown || store.tool === 'hand') return startPan(e);
  if (e.button !== 0) return;
  const handle = e.target.closest('[data-handle]');
  if (handle) return startResize(e, handle.dataset.handle);
  if (['frame', 'rectangle', 'text'].includes(store.tool)) return startDraw(e);
  if (store.tool === 'pen') return penDown(e);
  if (store.tool === 'comment') return startComment(e);
  const label = e.target.closest('[data-board-label]');
  const path = label ? [label.dataset.boardLabel] : e.target.closest('.board-content') ? pathAt(e.target) : [];
  const target = pickTarget(path, { deep: e.metaKey || e.ctrlKey });
  if (!target) {
    if (!e.shiftKey) select([]);
    return startMarquee(e);
  }
  if (e.shiftKey) { select(store.selection.includes(target) ? store.selection.filter(id => id !== target) : [...store.selection, target]); return; }
  if (!store.selection.includes(target)) select([target]);
  startMove(e, v);
});

canvas.addEventListener('dblclick', e => {
  if (store.tool !== 'select' || editing) return;
  // Pointer capture from the first click retargets dblclick to the canvas, so hit-test the point.
  const hit = document.elementFromPoint(e.clientX, e.clientY);
  const path = hit?.closest('.board-content') ? pathAt(hit) : [];
  const target = pickTarget(path, { drill: true });
  const found = target && nodeOf(target);
  if (found?.node.type === 'text' && store.selection[0] === target && !found.node.locked) return startEditing(target);
  if (target) select([target]);
  if (found?.node.type === 'text' && !found.node.locked) startEditing(target);
});

function capture(e, move, up) {
  canvas.setPointerCapture(e.pointerId);
  const onMove = ev => move(ev);
  const onUp = ev => { canvas.removeEventListener('pointermove', onMove); canvas.removeEventListener('pointerup', onUp); canvas.removeEventListener('pointercancel', onUp); gesture = null; canvas.classList.remove('panning'); up?.(ev); drawOverlay(); };
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerup', onUp);
  canvas.addEventListener('pointercancel', onUp);
}

function startPan(e) {
  const v = view(), x0 = e.clientX, y0 = e.clientY, vx = v.x, vy = v.y;
  gesture = 'pan'; canvas.classList.add('panning');
  capture(e, ev => { v.fitIds = null; v.x = vx + ev.clientX - x0; v.y = vy + ev.clientY - y0; applyView(); });
}

function startMarquee(e) {
  const c = canvas.getBoundingClientRect(), x0 = e.clientX - c.left, y0 = e.clientY - c.top;
  const base = e.shiftKey ? [...store.selection] : [];
  gesture = 'marquee';
  capture(e, ev => {
    const x1 = ev.clientX - c.left, y1 = ev.clientY - c.top;
    const r = { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
    Object.assign(marquee.style, { display: 'block', left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
    const hits = page().children.filter(a => { const el = elementFor(a.id); if (!el) return false; const b = screenRect(el); return b.x < r.x + r.w && b.x + b.w > r.x && b.y < r.y + r.h && b.y + b.h > r.y; }).map(a => a.id);
    select([...new Set([...base, ...hits])]);
  }, () => { marquee.style.display = 'none'; });
}

// Moving: artboards and absolutely positioned layers move freely; flex children reorder.
function startMove(e, v) {
  // SVG elements are placed by their own geometry; they're reordered in the layers panel.
  const items = store.selection.map(id => nodeOf(id)).filter(f => f && !f.node.locked && f.node.type !== 'svg-element');
  if (!items.length) return;
  const x0 = e.clientX, y0 = e.clientY;
  let moved = false;
  const free = items.filter(({ node }) => node.type === 'artboard' || node.styles.position === 'absolute');
  const flow = items.length === 1 && !free.length ? items[0] : null;
  const starts = free.map(({ node }) => {
    const el = node.type === 'artboard' ? boards.get(node.id)?.el : elementFor(node.id);
    return { node, el, left: parseFloat(node.styles.left) || 0, top: parseFloat(node.styles.top) || 0 };
  });
  let drop = null;
  gesture = 'move';
  capture(e, ev => {
    const dx = (ev.clientX - x0) / v.zoom, dy = (ev.clientY - y0) / v.zoom;
    if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 3) return;
    moved = true; hoverId = null;
    for (const s of starts) { s.el.style.left = `${Math.round(s.left + dx)}px`; s.el.style.top = `${Math.round(s.top + dy)}px`; }
    if (starts.some(s => s.node.type === 'artboard')) syncLabels();
    if (flow) drop = reorderTarget(flow, ev);
    drawOverlay();
  }, async () => {
    dropLine.style.display = 'none';
    if (!moved) return;
    try {
      if (starts.length) await ui('update_styles', { updates: starts.map(s => ({ nodeIds: [s.node.id], styles: { left: s.el.style.left, top: s.el.style.top } })) });
      else if (drop) await ui('move_nodes', { moves: [{ nodeId: flow.node.id, [drop.where]: drop.sibling }] });
    } catch (err) { fail(err); render(); }
  });
}

function reorderTarget({ node, parent }, ev) {
  const parentEl = elementFor(parent.id);
  if (!parentEl || !/flex|grid/.test(getComputedStyle(parentEl).display)) return null;
  const column = /column/.test(getComputedStyle(parentEl).flexDirection);
  const siblings = parent.children.filter(c => c.id !== node.id && !c.hidden && c.styles.position !== 'absolute');
  let best = null;
  for (const s of siblings) {
    const el = elementFor(s.id); if (!el) continue;
    const r = el.getBoundingClientRect();
    const mid = column ? r.top + r.height / 2 : r.left + r.width / 2;
    const pos = column ? ev.clientY : ev.clientX;
    const d = Math.abs(pos - mid);
    if (!best || d < best.d) best = { d, sibling: s.id, where: pos < mid ? 'before' : 'after', r };
  }
  if (!best) return null;
  const c = canvas.getBoundingClientRect(), r = best.r;
  const edge = best.where === 'before' ? (column ? r.top : r.left) : (column ? r.bottom : r.right);
  Object.assign(dropLine.style, column
    ? { display: 'block', left: `${r.left - c.left}px`, top: `${edge - c.top - 1}px`, width: `${r.width}px`, height: '2px' }
    : { display: 'block', left: `${edge - c.left - 1}px`, top: `${r.top - c.top}px`, width: '2px', height: `${r.height}px` });
  return best;
}

function startResize(e, handle) {
  const found = nodeOf(store.selection[0]);
  if (!found) return;
  const { node } = found;
  const el = node.type === 'artboard' ? boards.get(node.id).content.firstElementChild : elementFor(node.id);
  const v = view(), x0 = e.clientX, y0 = e.clientY;
  const w0 = parseFloat(getComputedStyle(el).width), h0 = parseFloat(getComputedStyle(el).height);
  const movable = node.type === 'artboard' || node.styles.position === 'absolute';
  const left0 = parseFloat(node.styles.left) || 0, top0 = parseFloat(node.styles.top) || 0;
  const outer = node.type === 'artboard' ? boards.get(node.id).el : el;
  const next = {};
  gesture = 'resize';
  capture(e, ev => {
    const dx = (ev.clientX - x0) / v.zoom, dy = (ev.clientY - y0) / v.zoom;
    if (/e/.test(handle)) next.width = Math.max(1, Math.round(w0 + dx));
    if (/w/.test(handle)) { next.width = Math.max(1, Math.round(w0 - dx)); if (movable) next.left = Math.round(left0 + w0 - next.width); }
    if (/s/.test(handle)) next.height = Math.max(1, Math.round(h0 + dy));
    if (/n/.test(handle)) { next.height = Math.max(1, Math.round(h0 - dy)); if (movable) next.top = Math.round(top0 + h0 - next.height); }
    if (ev.shiftKey && next.width && next.height) { const ratio = w0 / h0; if (/[ew]/.test(handle)) next.height = Math.round(next.width / ratio); else next.width = Math.round(next.height * ratio); }
    if (next.width) el.style.width = `${next.width}px`;
    if (next.height) el.style.height = `${next.height}px`;
    if (next.left !== undefined) outer.style.left = `${next.left}px`;
    if (next.top !== undefined) outer.style.top = `${next.top}px`;
    if (node.type === 'artboard') syncLabels();
    drawOverlay();
  }, async () => {
    const styles = Object.fromEntries(Object.entries(next).map(([k, v]) => [k, `${v}px`]));
    if (Object.keys(styles).length) await ui('update_styles', { updates: [{ nodeIds: [node.id], styles }] }).catch(fail);
  });
}

// Draw a frame/rectangle by dragging, or click to place text. Outside artboards the frame tool makes an artboard.
function startDraw(e) {
  const tool = store.tool;
  const start = toWorld(e.clientX, e.clientY);
  const boardEl = e.target.closest('.board');
  const board = boardEl && page().children.find(a => a.id === boardEl.dataset.board);
  const ghost = h('<div style="position:absolute;border:1px solid var(--accent);background:var(--accent-soft);pointer-events:none"></div>');
  world.append(ghost);
  let end = start;
  gesture = 'draw';
  capture(e, ev => {
    end = toWorld(ev.clientX, ev.clientY);
    Object.assign(ghost.style, { left: `${Math.min(start.x, end.x)}px`, top: `${Math.min(start.y, end.y)}px`, width: `${Math.abs(end.x - start.x)}px`, height: `${Math.abs(end.y - start.y)}px` });
  }, async () => {
    ghost.remove();
    const dragged = Math.abs(end.x - start.x) > 3 || Math.abs(end.y - start.y) > 3;
    const x = Math.round(Math.min(start.x, end.x)), y = Math.round(Math.min(start.y, end.y));
    const w = Math.round(Math.abs(end.x - start.x)), hgt = Math.round(Math.abs(end.y - start.y));
    try {
      if (!board) {
        if (tool === 'frame') {
          const r = await ui('create_artboard', { name: `Artboard ${page().children.length + 1}`, styles: { width: `${dragged ? w : 1440}px`, height: `${dragged ? hgt : 900}px`, left: `${x}px`, top: `${y}px`, backgroundColor: '#FFFFFF' } });
          select([r.id]);
        } else toast('Draw inside an artboard, or use the Frame tool (F) to make one');
        return setTool('select');
      }
      const bx = parseFloat(board.styles.left) || 0, by = parseFloat(board.styles.top) || 0;
      const pos = `position:absolute;left:${x - bx}px;top:${y - by}px`;
      const html = tool === 'text'
        ? `<div layer-name="Text" style="${pos};font-family:Inter;font-size:24px;line-height:30px;color:#111111">Text</div>`
        : tool === 'rectangle'
          ? `<div layer-name="Rectangle" style="${pos};width:${dragged ? w : 100}px;height:${dragged ? hgt : 100}px;background-color:#D9D9D9"></div>`
          : `<div layer-name="Frame" style="${pos};display:flex;width:${dragged ? w : 100}px;height:${dragged ? hgt : 100}px;background-color:#FFFFFF"></div>`;
      const r = await ui('write_html', { targetNodeId: board.id, mode: 'insert-children', html });
      const id = r.createdNodes[0].id;
      select([id]);
      setTool('select');
      if (tool === 'text') requestAnimationFrame(() => startEditing(id, true));
    } catch (err) { fail(err); }
  });
}

// ---------- pen: click for corners, drag for curves; click the first point, Enter or Esc to finish ----------
let pen = null;
const SVGNS = 'http://www.w3.org/2000/svg';
function penPath(points, closed) {
  if (!points.length) return '';
  const f = n => Math.round(n * 100) / 100;
  let d = `M${f(points[0].x)} ${f(points[0].y)}`;
  const seg = (a, b) => {
    const c1 = a.out || a, c2 = b.out ? { x: 2 * b.x - b.out.x, y: 2 * b.y - b.out.y } : b;
    d += a.out || b.out ? ` C${f(c1.x)} ${f(c1.y)} ${f(c2.x)} ${f(c2.y)} ${f(b.x)} ${f(b.y)}` : ` L${f(b.x)} ${f(b.y)}`;
  };
  for (let i = 1; i < points.length; i++) seg(points[i - 1], points[i]);
  if (closed && points.length > 2) { seg(points.at(-1), points[0]); d += ' Z'; }
  return d;
}
function penDown(e) {
  const pt = toWorld(e.clientX, e.clientY);
  if (!pen) {
    const boardEl = e.target.closest('.board');
    const board = boardEl && page().children.find(a => a.id === boardEl.dataset.board);
    if (!board) { toast('Draw paths inside an artboard'); return; }
    const svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('class', 'pen-preview');
    svg.innerHTML = '<path class="pen-line" /><g class="pen-dots"></g>';
    world.append(svg);
    pen = { board, points: [], svg };
  }
  const first = pen.points[0];
  if (first && pen.points.length > 2 && Math.hypot(first.x - pt.x, first.y - pt.y) * view().zoom < 8) return finishPen(true);
  const point = { x: pt.x, y: pt.y };
  pen.points.push(point);
  gesture = 'pen';
  capture(e, ev => {
    const q = toWorld(ev.clientX, ev.clientY);
    if (Math.hypot(q.x - point.x, q.y - point.y) * view().zoom > 3) point.out = q;
    drawPen();
  }, () => { gesture = null; drawPen(); });
  drawPen();
}
function drawPen() {
  if (!pen) return;
  const z = view().zoom;
  pen.svg.querySelector('.pen-line').setAttribute('d', penPath(pen.points));
  pen.svg.querySelector('.pen-line').setAttribute('stroke-width', String(1.5 / z));
  pen.svg.querySelector('.pen-dots').innerHTML = pen.points.map((p, i) => `${p.out ? `<line x1="${2 * p.x - p.out.x}" y1="${2 * p.y - p.out.y}" x2="${p.out.x}" y2="${p.out.y}" stroke-width="${1 / z}" />` : ''}<rect x="${p.x - 3 / z}" y="${p.y - 3 / z}" width="${6 / z}" height="${6 / z}" stroke-width="${1 / z}" class="${i ? '' : 'first'}" />`).join('');
}
export async function finishPen(closed = false, { strict = false } = {}) {
  if (!pen) return;
  const { points, board, svg } = pen;
  pen = null; svg.remove();
  if (points.length < 2) return;
  const all = points.flatMap(p => p.out ? [p, p.out, { x: 2 * p.x - p.out.x, y: 2 * p.y - p.out.y }] : [p]);
  const minX = Math.floor(Math.min(...all.map(p => p.x))) - 1, minY = Math.floor(Math.min(...all.map(p => p.y))) - 1;
  const w = Math.ceil(Math.max(...all.map(p => p.x))) + 1 - minX, hh = Math.ceil(Math.max(...all.map(p => p.y))) + 1 - minY;
  const local = points.map(p => ({ x: p.x - minX, y: p.y - minY, ...(p.out ? { out: { x: p.out.x - minX, y: p.out.y - minY } } : {}) }));
  const bx = parseFloat(board.styles.left) || 0, by = parseFloat(board.styles.top) || 0;
  const html = `<svg layer-name="Path" width="${w}" height="${hh}" viewBox="0 0 ${w} ${hh}" fill="none" xmlns="http://www.w3.org/2000/svg" style="position:absolute;left:${minX - bx}px;top:${minY - by}px"><path d="${penPath(local, closed)}" ${closed ? 'fill="#D9D9D9" ' : ''}stroke="#000000" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" /></svg>`;
  try {
    const r = await ui('write_html', { targetNodeId: board.id, mode: 'insert-children', html });
    select([r.createdNodes[0].id]);
  } catch (err) {
    if (strict) { pen = { points, board, svg }; world.append(svg); drawPen(); throw err; }
    fail(err);
  }
  setTool('select');
}
addEventListener('keydown', e => { if (!document.documentElement.classList.contains('sheet-reloading') && pen && (e.key === 'Enter' || e.key === 'Escape')) { e.preventDefault(); e.stopImmediatePropagation(); finishPen(); } }, true);

function startComment(e) {
  const path = e.target.closest('.board-content') ? pathAt(e.target) : [];
  const target = path.at(-1);
  if (!target) { toast('Click a layer to comment on it'); return; }
  select([target]);
  emit('comment-new');
}

// ---------- inline text editing ----------
export function startEditing(id, selectAll = true) {
  const found = nodeOf(id);
  const el = elementFor(id);
  if (!found || !el || found.node.type !== 'text') return;
  editing = { id, el, original: found.node.text };
  el.contentEditable = 'plaintext-only';
  el.style.width = '';
  el.focus();
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = getSelection(); sel.removeAllRanges();
  if (selectAll) sel.addRange(range); else { range.collapse(false); sel.addRange(range); }
  el.addEventListener('keydown', onEditKey);
  el.addEventListener('blur', finishEditing, { once: true });
  drawOverlay();
}
function onEditKey(e) {
  e.stopPropagation();
  if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) { e.preventDefault(); editing?.el.blur(); }
}
export async function finishEditing({ strict = false } = {}) {
  if (!editing) return;
  const { id, el, original } = editing;
  editing = null;
  el.removeEventListener('keydown', onEditKey);
  el.contentEditable = 'false';
  const text = el.innerText.replace(/\n$/, '');
  if (text !== original) {
    try { await ui('set_text_content', { updates: [{ nodeId: id, textContent: text }] }); }
    catch (error) {
      if (strict) {
        editing = { id, el, original };
        el.contentEditable = 'plaintext-only';
        el.addEventListener('keydown', onEditKey);
        el.focus();
        drawOverlay();
        throw error;
      }
      fail(error);
    }
  }
  else { const b = [...boards.values()].find(b => b.content.contains(el)); if (b) b.key = ''; render(); }
  drawOverlay();
}
export const isEditing = () => !!editing;

// ---------- wheel zoom & pan ----------
canvas.addEventListener('wheel', e => {
  e.preventDefault();
  const c = canvas.getBoundingClientRect();
  if (e.ctrlKey || e.metaKey) setZoom(view().zoom * Math.exp(-e.deltaY * (e.ctrlKey && !e.metaKey && Math.abs(e.deltaY) < 50 ? 0.01 : 0.002)), { x: e.clientX - c.left, y: e.clientY - c.top });
  else { const v = view(); v.fitIds = null; v.x -= e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX; v.y -= e.shiftKey && !e.deltaX ? 0 : e.deltaY; applyView(); }
}, { passive: false });

addEventListener('keydown', e => { if (e.code === 'Space' && !e.repeat && !isTyping(e)) { spaceDown = true; canvas.classList.add('space'); if (document.activeElement === document.body || canvas.contains(document.activeElement)) e.preventDefault(); } });
addEventListener('keyup', e => { if (e.code === 'Space') { spaceDown = false; canvas.classList.remove('space'); } });
addEventListener('blur', () => { spaceDown = false; canvas.classList.remove('space'); });
export const isTyping = e => e.target.closest?.('input, textarea, select, [contenteditable="plaintext-only"], [contenteditable="true"]');

export function setTool(tool) {
  if (pen && tool !== 'pen') finishPen();
  store.tool = tool;
  canvas.className = `tool-${tool}`;
  emit('tool');
  renderPins();
}

on(reason => { if (['remote', 'state', 'page'].includes(reason)) render(); else if (reason === 'selection') drawOverlay(); });
