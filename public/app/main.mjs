import './team.mjs';
import { setupSpectrum } from './spectrum.mjs';
// Sheet editor entry: tool rail, keyboard shortcuts, clipboard, context menu, header controls.
import { store, on, emit, bootstrap, ui, tool, select, page, nodeOf, selectedNodes, pendingWriteCheckpoint, flushPendingWrites } from './store.mjs';
import { icons } from './icons.mjs';
import { $, h, esc, menu, dialog, toast, fail, copy, tooltip } from './ui-kit.mjs';
import { render as renderCanvas, setTool, setZoom, zoomToFit, view, elementFor, finishEditing, finishPen, isTyping, startEditing } from './canvas.mjs';
import { render as renderLeft } from './left-panel.mjs';
import { render as renderInspector, connectDialog, toggleCode } from './inspector.mjs';
import './tabs.mjs';
import './updates.mjs';
import { restoreReloadView } from './reload.mjs';
import './cursors.mjs';
import { renderNode } from '/core/render.mjs';
import { selectionLink } from '/core/links.mjs';
import { openPresentation, isPresenting } from './presentation.mjs';
import { openPresentationShare } from './presentation-share.mjs';

// ---------- tool rail ----------
const TOOLS = [
  ['select', 'Move', 'V', icons.select], ['hand', 'Hand', 'H', icons.hand], 'rule',
  ['frame', 'Frame', 'F', icons.frameTool], ['rectangle', 'Rectangle', 'R', icons.rectangle], ['pen', 'Pen', 'P', icons.pen], ['text', 'Text', 'T', icons.textTool], ['insert', 'Insert', '', icons.insert], 'rule',
  ['comment', 'Comment', 'C', icons.comment],
];
const rail = $('#rail');
for (const t of TOOLS) {
  if (t === 'rule') { rail.append(h('<div class="rail-rule"></div>')); continue; }
  const [id, label, key, icon] = t;
  const b = h(`<button class="tool" data-tool="${id}">${icon}</button>`);
  tooltip(b, label, key);
  b.addEventListener('click', () => id === 'insert' ? menu(b, [
    { label: 'Image…', shortcut: '⇧⌘K', run: addImage },
    { label: 'HTML or SVG…', shortcut: '⌘V', run: htmlDialog },
    { label: 'Web page…', run: webPageDialog },
    { label: 'Artboard…', run: newArtboardDialog },
  ]) : setTool(id));
  rail.append(b);
}
on(reason => { if (reason === 'tool' || reason === 'state') rail.querySelectorAll('[data-tool]').forEach(b => { b.classList.toggle('active', b.dataset.tool === store.tool); b.setAttribute('aria-pressed', String(b.dataset.tool === store.tool)); }); });

// ---------- window strip (desktop app) ----------
window.sheetToast = toast;


// ---------- header ----------
$('#toggle-ui').addEventListener('click', () => { $('#app').classList.toggle('ui-hidden'); });
$('#zoom-button').addEventListener('click', e => menu(e.currentTarget, [
  { label: 'Zoom in', shortcut: '⌘+', run: () => setZoom(view().zoom * 1.25) },
  { label: 'Zoom out', shortcut: '⌘−', run: () => setZoom(view().zoom / 1.25) },
  'sep',
  { label: 'Zoom to fit', shortcut: '⇧1', run: () => zoomToFit() },
  { label: 'Zoom to selection', shortcut: '⇧2', disabled: !store.selection.length, run: () => zoomToFit(store.selection) },
  { label: 'Zoom to 50%', run: () => setZoom(0.5) },
  { label: 'Zoom to 100%', shortcut: '⌘0', run: () => setZoom(1) },
  { label: 'Zoom to 200%', run: () => setZoom(2) },
], { align: 'end' }));
$('#export-button').addEventListener('click', exportDialog);
$('#export-button').innerHTML = icons.arrowDown;
$('#code-button').innerHTML = icons.code;
$('#code-button').addEventListener('click', () => { toggleCode(); $('#code-button').classList.toggle('on'); });
const presentButton = $('#present-button');
presentButton.innerHTML = icons.play;
presentButton.title = `Present boards  ${/Mac/.test(navigator.platform) ? '⌘' : 'Ctrl+'}Enter`;
// Keep any inline text focused until its save has completed before previewing it.
presentButton.addEventListener('pointerdown', e => e.preventDefault());
presentButton.addEventListener('click', present);
document.addEventListener('sheet:present', present);
const shareButton = $('#share-button');
shareButton.addEventListener('pointerdown', e => e.preventDefault());
shareButton.addEventListener('click', sharePresentation);
on(() => {
  presentButton.disabled = !store.activeFileId;
  shareButton.disabled = !store.activeFileId || openingShare;
});
let openingShare = false;
async function sharePresentation() {
  if (!store.activeFileId || openingShare || document.querySelector('dialog[open], .menu')) return;
  const fileId = store.activeFileId, checkpoint = pendingWriteCheckpoint();
  openingShare = true;
  shareButton.disabled = true;
  try {
    await finishEditing({ strict: true });
    await finishPen(false, { strict: true });
    document.activeElement?.blur?.();
    await flushPendingWrites({ since: checkpoint });
    if (store.activeFileId !== fileId) return;
    setTool('select');
    shareButton.focus({ preventScroll: true });
    openPresentationShare();
  } catch (error) { fail(error); }
  finally { openingShare = false; shareButton.disabled = !store.activeFileId; }
}
let openingPresentation = false;
async function present() {
  if (!store.activeFileId || openingPresentation || isPresenting() || $('#dialog').open || document.querySelector('.menu')) return;
  openingPresentation = true;
  try {
    await finishEditing();
    await finishPen();
    setTool('select');
    presentButton.focus({ preventScroll: true });
    await openPresentation();
  } catch (error) { fail(error); }
  finally { openingPresentation = false; }
}
document.addEventListener('sheet:wrap-flex', () => cmd.wrapFlex());
$('#empty-artboard').addEventListener('click', newArtboardDialog);
$('#empty-connect').addEventListener('click', connectDialog);
$('#shortcuts-button').addEventListener('click', shortcutsDialog);

// The agent avatar looks busy while it's marked as working, or for a short while after its last call;
// a timer re-checks when that window closes (nothing else would redraw it once the agent goes quiet).
let presenceTimer;
function renderPresence() {
  const recent = store.activity.find(a => a.source === 'agent');
  // An agent that has said it's done (finish_working_on_nodes) is idle right away.
  const since = recent && recent.name !== 'finish_working_on_nodes' ? Date.now() - new Date(recent.time) : Infinity;
  const active = store.file.working.length > 0 || since < 8000;
  clearTimeout(presenceTimer);
  if (!store.file.working.length && since < 8000) presenceTimer = setTimeout(renderPresence, 8000 - since + 50);
  $('#local-presence').innerHTML = `<span class="avatar you" title="You">Y</span>${store.activity.some(a => a.source === 'agent') || store.file.working.length ? `<span class="avatar agent ${active ? 'active' : ''}" title="${active ? 'Agent is working' : 'Agent connected'}">${icons.agent}</span>` : ''}`;
}
on(() => renderPresence());

// ---------- dialogs ----------
const PRESETS = [['Desktop', 1440, 900], ['Laptop', 1280, 800], ['Tablet', 768, 1024], ['Mobile', 390, 844], ['Social', 1200, 630], ['Square', 1080, 1080]];
function newArtboardDialog() {
  let chosen = PRESETS[0];
  dialog({
    title: 'New artboard',
    body: `<div class="size-presets">${PRESETS.map(([n, w, hh], i) => `<button data-preset="${i}" class="${i ? '' : 'on'}"><span class="preset-name">${n}</span><span class="preset-size">${w} × ${hh}</span></button>`).join('')}</div><label for="ab-name">Name</label><input id="ab-name" type="text" value="Desktop">`,
    onOpen: d => d.querySelectorAll('[data-preset]').forEach(b => b.addEventListener('click', () => { chosen = PRESETS[b.dataset.preset]; d.querySelectorAll('[data-preset]').forEach(x => x.classList.toggle('on', x === b)); d.querySelector('#ab-name').value = chosen[0]; })),
    actions: [{ label: 'Cancel' }, { label: 'Create', primary: true, run: async d => { const r = await ui('create_artboard', { name: d.querySelector('#ab-name').value || chosen[0], styles: { width: `${chosen[1]}px`, height: `${chosen[2]}px`, backgroundColor: '#FFFFFF' } }); select([r.id]); requestAnimationFrame(() => zoomToFit([r.id])); } }],
  });
}

// How to copy live web pages in: the "Copy to Sheet" browser extension that ships with Sheet.
function webPageDialog() {
  const folder = `${store.root}/extension`;
  dialog({
    title: 'Copy a web page', wide: true,
    body: `<p>The <b>Copy to Sheet</b> browser extension copies any page, or one part of it, with its layout, images, icons and fonts. Paste it here with <kbd>⌘V</kbd> and it becomes editable layers.</p>
      <ol class="steps">
        <li>In Chrome, Edge, Arc or Brave, open <b>chrome://extensions</b> and turn on <b>Developer mode</b>.</li>
        <li>Click <b>Load unpacked</b> and choose this folder:<div class="copy-box"><pre>${esc(folder)}</pre><button class="button" data-copy="${esc(folder)}">Copy</button></div></li>
        <li>On any page, click the extension's button: <b>Copy full page</b>, <b>Copy visible area</b> or <b>Pick an element</b> (<kbd>⌥⇧S</kbd>).</li>
        <li>Come back here and press <kbd>⌘V</kbd>. With nothing selected, the page becomes a new artboard; with a frame selected, it goes inside.</li>
      </ol>`,
    onOpen: d => d.querySelectorAll('[data-copy]').forEach(b => b.addEventListener('click', () => copy(b.dataset.copy))),
    actions: [{ label: 'Done', primary: true }],
  });
}

function insertionTarget() {
  const found = selectedNodes()[0];
  if (!found) return null;
  if (['artboard', 'frame'].includes(found.node.type)) return { parent: found.node.id };
  return { parent: found.parent.id, after: found.node.id };
}
async function insertHTML(html, { select: doSelect = true } = {}) {
  let target = insertionTarget();
  if (!target) {
    const r = await ui('create_artboard', { name: `Artboard ${page().children.length + 1}`, styles: { width: '1440px', height: 'fit-content', backgroundColor: '#FFFFFF' } });
    target = { parent: r.id };
  }
  const r = await ui('write_html', { targetNodeId: target.parent, mode: 'insert-children', html });
  const roots = rootIds(r.createdNodes);
  if (target.after) await ui('move_nodes', { moves: roots.slice().reverse().map(id => ({ nodeId: id, after: target.after })) });
  if (r.warnings?.length) toast(r.warnings[0]);
  if (doSelect) select(roots);
  return roots;
}
// write_html returns every created node; the roots are those whose parent is the target.
function rootIds(created) {
  const ids = new Set(created.map(n => n.id));
  return created.filter(n => { const f = nodeOf(n.id); return f && !ids.has(f.parent.id); }).map(n => n.id);
}

function htmlDialog() {
  dialog({
    title: 'Paste HTML', wide: true,
    body: `<p>Inline HTML and CSS become editable layers — the same way agents write to the canvas. ${insertionTarget() ? 'It goes into the selected layer.' : 'A new artboard is created for it.'}</p><textarea id="html-in" spellcheck="false" placeholder='&lt;div style="display:flex;gap:16px;padding:32px"&gt;…&lt;/div&gt;'></textarea>`,
    actions: [{ label: 'Cancel' }, { label: 'Insert', primary: true, run: d => insertHTML(d.querySelector('#html-in').value) }],
  });
}

function addImage() {
  dialog({
    title: 'Add image',
    body: '<label for="img-url">Image URL</label><input id="img-url" type="url" placeholder="https://images.example.com/photo.jpg"><p class="hint">Or paste an image from your clipboard (⌘V), or choose a file.</p><button class="button" id="img-file">Choose file…</button>',
    onOpen: d => d.querySelector('#img-file').addEventListener('click', () => { $('#file-input').onchange = async e => { d.close(); const f = e.target.files[0]; if (f) await insertImageFile(f); e.target.value = ''; }; $('#file-input').click(); }),
    actions: [{ label: 'Cancel' }, { label: 'Add', primary: true, run: d => {
      const url = d.querySelector('#img-url').value.trim();
      if (!/^https:\/\//.test(url)) throw Error('Use an https:// image URL');
      return new Promise((resolve, reject) => { const img = new Image(); img.onload = () => resolve(insertHTML(imageHTML(url, img.naturalWidth, img.naturalHeight))); img.onerror = () => reject(Error('That image could not be loaded')); img.src = url; });
    } }],
  });
}
const imageHTML = (src, w, hh) => { const scale = Math.min(1, 640 / w); return `<img layer-name="Image" src="${esc(src)}" style="width:${Math.round(w * scale)}px;height:${Math.round(hh * scale)}px;object-fit:cover">`; };
async function insertImageFile(file) {
  if (file.size > 8_000_000) { toast('Images up to 8 MB can be added', { error: true }); return; }
  const url = await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(file); });
  const img = new Image(); img.src = url; await img.decode();
  await insertHTML(imageHTML(url, img.naturalWidth, img.naturalHeight)).catch(fail);
}

function exportDialog() {
  const nodes = selectedNodes().map(f => f.node);
  const targets = nodes.length ? nodes : page().children;
  if (!targets.length) { toast('Nothing to export yet'); return; }
  dialog({
    title: nodes.length ? `Export ${nodes.length === 1 ? nodes[0].name : `${nodes.length} layers`}` : 'Export page',
    body: `<label for="ex-format">Format</label><select id="ex-format"><option value="png">PNG</option><option value="jpg">JPG</option><option value="webp">WebP</option><option value="avif">AVIF</option><option value="pdf">PDF</option><option value="mp4">MP4 video (10s)</option><option value="webm">WebM video, transparent (10s)</option><option value="html">HTML</option><option value="jsx-inline">JSX, inline styles</option><option value="jsx">React (Tailwind)</option></select><label for="ex-scale">Scale</label><select id="ex-scale"><option>1x</option><option selected>2x</option><option>3x</option></select><p class="hint">${targets.length} item${targets.length > 1 ? 's' : ''}. Images render in the same Chromium engine agents use for screenshots.</p>`,
    actions: [{ label: 'Cancel' }, { label: 'Export', primary: true, run: async d => {
      const format = d.querySelector('#ex-format').value, scale = d.querySelector('#ex-scale').value;
      for (const n of targets) {
        let blob;
        if (format === 'html') { const { renderDocument } = await import('/core/render.mjs'); blob = new Blob([renderDocument(store.file, { ...n, type: 'artboard' }, { title: n.name })], { type: 'text/html' }); }
        else if (format === 'jsx-inline') blob = new Blob([`${await tool('get_jsx', { nodeId: n.id, format: 'inline-styles' })}\n`], { type: 'text/javascript' });
        else if (format === 'jsx') blob = new Blob([`export default function ${n.name.replace(/[^A-Za-z0-9]+(.)?/g, (_, c) => (c || '').toUpperCase()).replace(/^[^A-Za-z]+/, '') || 'Design'}() {\n  return ${await tool('get_jsx', { nodeId: n.id, format: 'tailwind' })};\n}\n`], { type: 'text/javascript' });
        else { const r = await fetch(`/api/export?fileId=${store.file.id}&nodeId=${encodeURIComponent(n.id)}&format=${format}&scale=${scale}`, { headers: { Authorization: `Bearer ${store.token}` } }); if (!r.ok) throw Error((await r.json()).error); blob = await r.blob(); }
        const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `${n.name}.${format.startsWith('jsx') ? 'jsx' : format}`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      }
      toast(`Exported ${targets.length} file${targets.length > 1 ? 's' : ''}`);
    } }],
  });
}

const SHORTCUTS = [['Move / Hand', 'V / H'], ['Frame / Rectangle / Text', 'F / R / T'], ['Comment', 'C'], ['Pan', 'Space + drag, or scroll'], ['Zoom', '⌘ + scroll, pinch, ⌘+ / ⌘−'], ['Zoom to fit / selection / 100%', '⇧1 / ⇧2 / ⌘0'], ['Select inside / parent', 'Double-click or Enter / Esc'], ['Select deepest layer', '⌘ + click'], ['Next / previous sibling', 'Tab / ⇧Tab'], ['Edit text', 'Double-click, Esc to finish'], ['Undo / Redo', '⌘Z / ⇧⌘Z'], ['Copy / Cut / Paste', '⌘C / ⌘X / ⌘V'], ['Duplicate / Delete', '⌘D / ⌫'], ['Group / Ungroup', '⌘G / ⇧⌘G'], ['Bring forward / Send backward', '⌘] / ⌘['], ['Nudge / reorder in auto layout', 'Arrows (⇧ ×10)'], ['Hide / Lock', '⇧⌘H / ⇧⌘L'], ['Select all', '⌘A'], ['Toggle panels', '⌘\\'], ['Paste HTML / Add image', '⌘V / ⇧⌘K']];
function shortcutsDialog() {
  dialog({ title: 'Keyboard shortcuts', body: `<div class="shortcut-grid">${[...SHORTCUTS, ['Present boards', '⌘Enter / Ctrl+Enter'], ['Previous / next presented board', '← / →'], ['Exit presentation', 'Esc']].map(([a, b]) => `<span>${a}</span><span>${b}</span>`).join('')}</div>` });
}

// ---------- editing commands ----------
const cmd = {
  async undo() { await ui('undo').catch(e => toast(e.message)); },
  async redo() { await ui('redo').catch(e => toast(e.message)); },
  async remove() { const ids = [...store.selection]; if (!ids.length) return; const parent = nodeOf(ids[0])?.parent; select([]); await ui('delete_nodes', { nodeIds: ids }).catch(fail); if (parent && !store.file.pages.includes(parent)) select([parent.id]); },
  async duplicate() { if (!store.selection.length) return; const r = await ui('duplicate_nodes', { nodes: store.selection.map(id => ({ id })) }).catch(fail); if (r) select(r.duplicatedNodes.map(d => d.newId)); },
  async group() {
    if (!store.selection.length) return;
    const els = store.selection.map(elementFor).filter(Boolean);
    const z = view().zoom, rs = els.map(e => e.getBoundingClientRect());
    const w = Math.round((Math.max(...rs.map(r => r.right)) - Math.min(...rs.map(r => r.left))) / z), hh = Math.round((Math.max(...rs.map(r => r.bottom)) - Math.min(...rs.map(r => r.top))) / z);
    const r = await ui('group_nodes', { nodeIds: store.selection, width: w, height: hh }).catch(fail); if (r) select([r.id]);
  },
  // "Wrap in flex" (⇧A): put the selection inside a new auto-layout frame.
  async wrapFlex() {
    if (!store.selection.length || selectedNodes().some(f => f.node.type === 'artboard')) return;
    const r = await ui('group_nodes', { nodeIds: store.selection, name: 'Frame', flex: true }).catch(fail); if (r) select([r.id]);
  },
  async toggleClip() {
    const nodes = selectedNodes().map(f => f.node).filter(n => ['frame', 'artboard'].includes(n.type)); if (!nodes.length) return;
    const clipped = nodes.every(n => /hidden|clip/.test(n.styles.overflow || (n.type === 'artboard' ? 'clip' : '')));
    await ui('update_styles', { updates: [{ nodeIds: nodes.map(n => n.id), styles: { overflow: clipped ? 'visible' : 'clip' } }] }).catch(fail);
  },
  async ungroup() { const r = await ui('ungroup_nodes', { nodeIds: store.selection }).catch(fail); if (r?.nodeIds.length) select(r.nodeIds); },
  async reorder(delta) {
    const f = selectedNodes()[0]; if (!f) return;
    const siblings = f.parent.children, i = siblings.indexOf(f.node), j = i + delta;
    if (j < 0 || j >= siblings.length) return;
    await ui('move_nodes', { moves: [{ nodeId: f.node.id, [delta > 0 ? 'after' : 'before']: siblings[j].id }] }).catch(fail);
  },
  async toggle(flag) { const nodes = selectedNodes().map(f => f.node); if (!nodes.length) return; await ui('set_node_flags', { nodeIds: nodes.map(n => n.id), [flag]: !nodes[0][flag] }).catch(fail); },
  selectAll() { const f = selectedNodes()[0]; select(f && f.node.type !== 'artboard' ? f.parent.children.map(c => c.id) : page().children.map(a => a.id)); },
};

// ---------- clipboard ----------
let internalClipboard = null; // { html, fileId, ids }
function selectionHTML() {
  return selectedNodes().map(({ node }) => renderNode(node.type === 'artboard' ? { ...node, type: 'frame', styles: Object.fromEntries(Object.entries(node.styles).filter(([k]) => k !== 'left' && k !== 'top')) } : node, { names: true })).join('\n');
}
async function copySelection(cut = false) {
  if (!store.selection.length) return;
  const html = selectionHTML();
  internalClipboard = { html, fileId: store.file.id, ids: [...store.selection] };
  try { await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([html], { type: 'text/plain' }) })]); }
  catch { try { await navigator.clipboard.writeText(html); } catch {} }
  if (cut) await cmd.remove(); else toast(`Copied ${store.selection.length} layer${store.selection.length > 1 ? 's' : ''}`);
}
addEventListener('paste', async e => {
  if (!store.activeFileId || e.defaultPrevented || isTyping(e) || document.querySelector('dialog[open]')) return;
  e.preventDefault();
  const file = [...e.clipboardData.files].find(f => f.type.startsWith('image/'));
  if (file) return insertImageFile(file);
  const html = e.clipboardData.getData('text/html') || e.clipboardData.getData('text/plain');
  if (!html.trim()) return;
  // Pasting our own copy inside the same file duplicates the layers (keeps SVGs, images and names exact).
  if (internalClipboard && internalClipboard.fileId === store.file.id && html.includes(internalClipboard.html.slice(0, 200)) && internalClipboard.ids.every(id => nodeOf(id))) {
    const target = insertionTarget();
    const sources = internalClipboard.ids.map(id => nodeOf(id).node);
    if (!target && sources.every(n => n.type === 'artboard')) { const r = await ui('duplicate_nodes', { nodes: sources.map(n => ({ id: n.id })) }).catch(fail); if (r) select(r.duplicatedNodes.map(d => d.newId)); return; }
    if (target && !target.after) { const r = await ui('duplicate_nodes', { nodes: sources.map(n => ({ id: n.id, parentId: target.parent })) }).catch(fail); if (r) select(r.duplicatedNodes.map(d => d.newId)); return; }
  }
  // A web page copied with the browser extension becomes its own artboard at the page's size.
  if (/data-sheet-page=/.test(html) && !insertionTarget()) return pastePage(html).catch(fail);
  if (/data-sheet-fonts=/.test(html)) await addPageFonts(new DOMParser().parseFromString(html, 'text/html').querySelector('[data-sheet-fonts]')).catch(() => {});
  if (/<[a-z][\s\S]*>/i.test(html)) await insertHTML(html.replace(/<!--StartFragment-->|<!--EndFragment-->/g, '').replace(/^[\s\S]*<body[^>]*>|<\/body>[\s\S]*$/gi, '')).catch(fail);
  else {
    const found = selectedNodes()[0];
    if (found?.node.type === 'text') await ui('set_text_content', { updates: [{ nodeId: found.node.id, textContent: html }] }).catch(fail);
    else await insertHTML(`<div style="font-family:Inter;font-size:16px;color:#111111">${esc(html)}</div>`).catch(fail);
  }
});

// Web fonts that came with a copied page: hosted with the file so its text renders in the page's typefaces.
async function addPageFonts(root) {
  let fonts = [];
  try { fonts = JSON.parse(root.getAttribute('data-sheet-fonts') || '[]'); } catch {}
  if (fonts.length) await ui('add_fonts', { fonts }).catch(() => {});
}
async function pastePage(html) {
  const root = new DOMParser().parseFromString(html, 'text/html').querySelector('[data-sheet-page]');
  const name = root.getAttribute('data-sheet-page') || 'Web page';
  const size = key => `${Math.max(1, Math.round(parseFloat(root.style[key]) || 0))}px`;
  toast(`Pasting ${name}…`);
  await addPageFonts(root);
  const board = await ui('create_artboard', { name, styles: { width: size('width'), height: size('height'), backgroundColor: root.style.backgroundColor || '#FFFFFF' } });
  const r = await ui('write_html', { targetNodeId: board.id, mode: 'insert-children', html: root.innerHTML });
  select([board.id]);
  zoomToFit([board.id]);
  toast(r.warnings?.length ? `Pasted ${name} (${r.warnings.length} part${r.warnings.length > 1 ? 's' : ''} skipped)` : `Pasted ${name}`);
}

// ---------- context menu ----------
function contextMenu(x, y) {
  const has = store.selection.length > 0;
  const one = selectedNodes()[0]?.node;
  menu({ x, y }, [
    { label: 'Copy', shortcut: '⌘C', disabled: !has, run: () => copySelection() },
    { label: 'Copy link', disabled: !has, run: () => copy(selectionLink(store.origin, store.file.id, store.selection)) },
    { label: 'Cut', shortcut: '⌘X', disabled: !has, run: () => copySelection(true) },
    { label: 'Paste HTML…', shortcut: '⌘V', run: htmlDialog },
    { label: 'Duplicate', shortcut: '⌘D', disabled: !has, run: cmd.duplicate },
    { label: 'Delete', shortcut: '⌫', disabled: !has, run: cmd.remove },
    'sep',
    { label: 'Group', shortcut: '⌘G', disabled: !has || one?.type === 'artboard', run: cmd.group },
    { label: 'Ungroup', shortcut: '⇧⌘G', disabled: one?.type !== 'frame', run: cmd.ungroup },
    { label: 'Bring forward', shortcut: '⌘]', disabled: !has, run: () => cmd.reorder(1) },
    { label: 'Send backward', shortcut: '⌘[', disabled: !has, run: () => cmd.reorder(-1) },
    'sep',
    { label: one?.hidden ? 'Show' : 'Hide', shortcut: '⇧⌘H', disabled: !has, run: () => cmd.toggle('hidden') },
    { label: one?.locked ? 'Unlock' : 'Lock', shortcut: '⇧⌘L', disabled: !has, run: () => cmd.toggle('locked') },
    'sep',
    { label: 'Copy as HTML', disabled: !has, run: () => copy(selectionHTML()) },
    { label: 'Copy as JSX (inline styles)', disabled: !one, run: async () => copy(await tool('get_jsx', { nodeId: one.id, format: 'inline-styles' })) },
    { label: 'Copy as React (Tailwind)', disabled: !one, run: async () => copy(await tool('get_jsx', { nodeId: one.id, format: 'tailwind' })) },
    { label: 'Zoom to selection', shortcut: '⇧2', disabled: !has, run: () => zoomToFit(store.selection) },
  ]);
}
$('#canvas').addEventListener('contextmenu', e => {
  e.preventDefault();
  const el = e.target.closest('[data-id]');
  if (el && !store.selection.some(id => elementFor(id)?.contains(el))) {
    const path = []; for (let x = el; x && $('#world').contains(x); x = x.parentElement?.closest('[data-id]')) path.unshift(x.dataset.id);
    select([path[1] || path[0]]);
  }
  contextMenu(e.clientX, e.clientY);
});
document.addEventListener('sheet:context', e => contextMenu(e.detail.x, e.detail.y));

// ---------- keyboard ----------
addEventListener('keydown', e => {
  if (!store.activeFileId || e.defaultPrevented || isPresenting() || isTyping(e) || document.querySelector('dialog[open]') || document.querySelector('.menu')) return;
  const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
  const act = fn => { e.preventDefault(); fn(); };
  if (mod && k === 'enter') return act(present);
  if (mod && k === 'z') return act(e.shiftKey ? cmd.redo : cmd.undo);
  if (mod && k === 'y') return act(cmd.redo);
  if (mod && k === 'c') return act(() => copySelection());
  if (mod && k === 'x') return act(() => copySelection(true));
  if (mod && k === 'd') return act(cmd.duplicate);
  if (mod && k === 'a') return act(cmd.selectAll);
  if (mod && k === 'g') return act(e.shiftKey ? cmd.ungroup : cmd.group);
  if (mod && e.altKey && e.code === 'KeyC') return act(() => $('#code-button').click());
  if (mod && k === ']') return act(() => cmd.reorder(1));
  if (mod && k === '[') return act(() => cmd.reorder(-1));
  if (mod && e.shiftKey && k === 'h') return act(() => cmd.toggle('hidden'));
  if (mod && e.shiftKey && k === 'l') return act(() => cmd.toggle('locked'));
  if (mod && e.shiftKey && k === 'k') return act(addImage);
  if (mod && k === '\\') return act(() => $('#toggle-ui').click());
  if (mod && (k === '=' || k === '+')) return act(() => setZoom(view().zoom * 1.25));
  if (mod && k === '-') return act(() => setZoom(view().zoom / 1.25));
  if (mod && k === '0') return act(() => setZoom(1));
  if (mod) return;
  if (e.shiftKey && e.code === 'KeyA') return act(cmd.wrapFlex);
  if (e.altKey && e.code === 'KeyC') return act(cmd.toggleClip);
  if (e.shiftKey && (e.code === 'Digit1')) return act(() => zoomToFit());
  if (e.shiftKey && (e.code === 'Digit2')) return act(() => zoomToFit(store.selection));
  if (e.shiftKey && (e.code === 'Digit0')) return act(() => setZoom(1));
  if (k === 'backspace' || k === 'delete') return act(cmd.remove);
  if (k === 'escape') return act(() => {
    if (store.tool !== 'select') return setTool('select');
    const f = selectedNodes()[0];
    select(f && !store.file.pages.includes(f.parent) ? [f.parent.id] : []);
  });
  if (k === 'enter') return act(() => {
    const f = selectedNodes()[0]; if (!f) return;
    if (f.node.type === 'text') return startEditing(f.node.id);
    if (f.node.children?.length) select(f.node.children.map(c => c.id));
  });
  if (k === 'tab') return act(() => {
    const f = selectedNodes()[0]; if (!f) return;
    const sib = f.parent.children, i = sib.indexOf(f.node);
    select([sib[(i + (e.shiftKey ? -1 : 1) + sib.length) % sib.length].id]);
  });
  if (k.startsWith('arrow') && store.selection.length) return act(async () => {
    const nodes = selectedNodes().map(f => f.node);
    const step = e.shiftKey ? 10 : 1;
    const dx = k === 'arrowleft' ? -step : k === 'arrowright' ? step : 0, dy = k === 'arrowup' ? -step : k === 'arrowdown' ? step : 0;
    const free = nodes.filter(n => n.type === 'artboard' || n.styles.position === 'absolute');
    if (free.length) return ui('update_styles', { updates: free.map(n => ({ nodeIds: [n.id], styles: { left: `${(parseFloat(n.styles.left) || 0) + dx}px`, top: `${(parseFloat(n.styles.top) || 0) + dy}px` } })) }).catch(fail);
    const f = selectedNodes()[0];
    const row = !/column/.test(f.parent.styles?.flexDirection || '');
    const delta = row ? Math.sign(dx) : Math.sign(dy);
    if (delta) cmd.reorder(delta);
  });
  const tools = { v: 'select', h: 'hand', f: 'frame', a: 'frame', r: 'rectangle', p: 'pen', t: 'text', c: 'comment' };
  if (tools[k] && !e.shiftKey && !e.altKey) return act(() => setTool(tools[k]));
  if (k === '?' || (e.shiftKey && k === '/')) return act(shortcutsDialog);
});

// ---------- Spectrum shell ----------
setupSpectrum({ shortcuts: shortcutsDialog, connect: connectDialog, artboard: newArtboardDialog,
  image: addImage, html: htmlDialog, present, export: exportDialog, undo: cmd.undo, redo: cmd.redo });

// ---------- boot ----------
try {
  const { target, linkError } = await bootstrap();
  restoreReloadView({ keepSelection: !target });
  setTool('select');
  emit('state');
  if (target?.nodeIds.length) requestAnimationFrame(() => zoomToFit(target.nodeIds));
  if (linkError) toast(linkError, { error: true });
} catch (e) {
  document.body.innerHTML = `<div style="padding:40px;font:14px Inter,system-ui;color:#eee">Sheet couldn't start: ${esc(e.message)}</div>`;
}
