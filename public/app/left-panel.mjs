// Left panel: file menu, pages, the layer tree and the Theme (design tokens) tab.
import { store, on, ui, select, page, nodeOf, emit } from './store.mjs';
import { icons, layerIcon } from './icons.mjs';
import { $, $$, h, esc, menu, dialog, toast, fail } from './ui-kit.mjs';
import { zoomToFit, elementFor } from './canvas.mjs';

const expanded = new Set(); // layers start collapsed; the selection's ancestors open automatically
let dragId = null, renaming = null, leftTab = 'design', pagesOpen = true;

// ---------- header & file menu ----------
$('#toggle-ui').innerHTML = icons.sidebar;
$('#add-page').innerHTML = icons.plus;
function fileMenu(e) { menu(e.currentTarget, [
  { heading: 'Files' },
  ...store.files.map(f => ({ label: f.name, checked: f.id === store.file.id, run: () => f.id !== store.file.id && ui('open_file', { fileId: f.id }).then(() => { store.selection = []; history.replaceState(null, '', `/?file=${f.id}`); }).catch(fail) })),
  'sep',
  { label: 'New file', shortcut: '⌘T', run: () => ui('create_file', { name: 'Untitled' }) },
  { label: 'Duplicate file', run: () => ui('create_file', { cloneFileId: store.file.id }) },
  { label: 'Rename…', run: () => renameFile() },
  'sep',
  { label: 'Delete file…', disabled: store.files.length < 2, run: () => dialog({ title: `Delete “${store.file.name}”?`, body: '<p>This removes the file from this computer. It can\'t be undone.</p>', actions: [{ label: 'Cancel' }, { label: 'Delete', danger: true, run: () => ui('delete_file', { fileId: store.file.id }) }] }) },
]); }
$('#file-menu-button').addEventListener('click', fileMenu);

export function renameFile(file = store.file) {
  dialog({ title: 'Rename file', body: `<label for="rename-input">Name</label><input id="rename-input" type="text" value="${esc(file.name)}">`, actions: [{ label: 'Cancel' }, { label: 'Rename', primary: true, run: d => ui('rename_file', { fileId: file.id, name: d.querySelector('#rename-input').value }) }] });
}
$('#file-name').addEventListener('dblclick', e => { e.stopPropagation(); renameFile(); });

$$('[data-left-tab]').forEach(b => b.addEventListener('click', () => {
  leftTab = b.dataset.leftTab;
  $$('[data-left-tab]').forEach(x => { x.classList.toggle('active', x === b); x.setAttribute('aria-selected', String(x === b)); });
  $('#design-tab').hidden = leftTab !== 'design';
  $('#theme-tab').hidden = leftTab !== 'theme';
  render();
}));

// ---------- pages ----------
$('#pages-toggle').addEventListener('click', () => { pagesOpen = !pagesOpen; $('#pages-toggle').setAttribute('aria-expanded', pagesOpen); renderPages(); });
$('#add-page').addEventListener('click', async () => {
  const r = await ui('create_page', { name: `Page ${store.file.pages.length + 1}` }).catch(fail);
  if (r) await ui('set_active_page', { pageId: r.pageId });
});
let lastPages = '';
function renderPages() {
  const el = $('#pages');
  el.hidden = !pagesOpen;
  const shown = JSON.stringify([store.file.id, store.file.activePageId, store.file.pages.map(p => [p.id, p.name]), store.file.pages.length < 2]);
  if (shown === lastPages && !(renaming && el.contains(renaming))) return;
  lastPages = shown;
  el.replaceChildren(...store.file.pages.map(p => {
    const row = h(`<div class="page-row ${p.id === store.file.activePageId ? 'active' : ''}" role="option" aria-selected="${p.id === store.file.activePageId}" tabindex="0"><span class="page-icon">${icons.page}</span><span class="page-name">${esc(p.name)}</span></div>`);
    row.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.click(); } });
    row.addEventListener('click', () => p.id !== store.file.activePageId && ui('set_active_page', { pageId: p.id }).then(() => { store.selection = []; emit('page'); }).catch(fail));
    row.addEventListener('dblclick', () => inlineRename(row.querySelector('.page-name'), p.name, name => ui('rename_pages', { updates: [{ pageId: p.id, name }] })));
    row.addEventListener('contextmenu', e => { e.preventDefault(); menu({ x: e.clientX, y: e.clientY }, [
      { label: 'Rename', run: () => inlineRename(row.querySelector('.page-name'), p.name, name => ui('rename_pages', { updates: [{ pageId: p.id, name }] })) },
      { label: 'Delete page', disabled: store.file.pages.length < 2, run: () => ui('delete_page', { pageId: p.id }).catch(fail) },
    ]); });
    return row;
  }));
}

function inlineRename(el, value, commit) {
  const input = h(`<input value="${esc(value)}" aria-label="Name" style="width:100%;height:22px;padding:0 5px;border:1px solid var(--accent);border-radius:4px;background:var(--panel);outline:none">`);
  el.replaceChildren(input);
  input.focus(); input.select();
  renaming = input;
  let done = false;
  const finish = ok => { if (done) return; done = true; renaming = null; lastPages = lastStructure = ''; if (ok && input.value.trim() && input.value !== value) commit(input.value.trim()).catch(fail); else render(); };
  input.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); });
  input.addEventListener('blur', () => finish(true));
}

// ---------- layers ----------
function renderLayers() {
  const tree = $('#layers');
  if (renaming && tree.contains(renaming)) return;
  const sel = new Set(store.selection);
  const ancestorsOfSelection = new Set();
  for (const id of store.selection) { let f = nodeOf(id); while (f && f.parent && !store.file.pages.includes(f.parent)) { ancestorsOfSelection.add(f.parent.id); f = nodeOf(f.parent.id); } }
  // Rows are built as DOM only when the tree's shape or labels changed; a selection change
  // just moves the highlight.
  const shown = [];
  const collect = (node, depth) => {
    const hasKids = node.children.length > 0;
    const isCollapsed = !expanded.has(node.id) && !ancestorsOfSelection.has(node.id);
    shown.push({ node, depth, hasKids, isCollapsed });
    if (hasKids && !isCollapsed) node.children.forEach(c => collect(c, depth + 1));
  };
  page().children.forEach(a => collect(a, 0));
  const working = new Set(store.file.working);
  const structure = shown.map(({ node, depth, hasKids, isCollapsed }) => [node.id, node.type, node.name, node.hidden, node.locked, depth, hasKids, isCollapsed, working.has(node.id), layerIcon(node)].join('\u0001')).join('\u0002');
  if (structure === lastStructure && tree.children.length === shown.length) {
    shown.forEach(({ node }, i) => {
      const cur = tree.children[i], on = sel.has(node.id);
      if (cur.classList.contains('selected') !== on) { cur.classList.toggle('selected', on); cur.setAttribute('aria-selected', on); }
    });
    scrollToSelection(tree);
    return;
  }
  lastStructure = structure;
  const rows = [];
  for (const { node, depth, hasKids, isCollapsed } of shown) {
    const row = h(`<div class="layer ${node.type === 'artboard' ? 'artboard' : ''} ${sel.has(node.id) ? 'selected' : ''} ${node.hidden ? 'hidden-layer' : ''} ${node.locked ? 'locked' : ''} ${isCollapsed ? 'collapsed' : ''}" role="treeitem" aria-level="${depth + 1}" aria-selected="${sel.has(node.id)}" ${hasKids ? `aria-expanded="${!isCollapsed}"` : ''} draggable="true" data-layer="${node.id}" style="padding-left:${6 + depth * 14}px;--indent:${22 + depth * 14}px">
      <span class="twisty">${hasKids ? '<span class="chev"></span>' : ''}</span>
      <span class="icon">${layerIcon(node)}</span>
      ${store.file.working.includes(node.id) ? '<span class="working" title="Agent working"></span>' : ''}
      <span class="name">${esc(node.name)}</span>
      <span class="actions"><button class="lock" aria-label="${node.locked ? 'Unlock' : 'Lock'}">${node.locked ? icons.lock : icons.unlock}</button><button class="eye" aria-label="${node.hidden ? 'Show' : 'Hide'}">${node.hidden ? icons.eyeOff : icons.eye}</button></span>
    </div>`);
    rows.push(row);
  }
  tree.replaceChildren(...rows);
  if (!rows.length) tree.append(h('<div class="theme-empty">No layers yet.</div>'));
  scrollToSelection(tree);
}
function scrollToSelection(tree) {
  const first = tree.querySelector('.layer.selected');
  if (first && lastScrolled !== store.selection[0]) { lastScrolled = store.selection[0]; first.scrollIntoView({ block: 'nearest' }); }
}
let lastScrolled = null, lastStructure = '';

const layerRow = e => e.target.closest('.layer');
$('#layers').addEventListener('click', e => {
  const row = layerRow(e); if (!row) return;
  const id = row.dataset.layer;
  const found = nodeOf(id); if (!found) return;
  if (e.target.closest('.twisty')) {
    const open = row.getAttribute('aria-expanded') === 'true';
    if (open) { expanded.delete(id); for (const sid of store.selection) { let f = nodeOf(sid); while (f && f.parent && f.parent.id !== id && !store.file.pages.includes(f.parent)) f = nodeOf(f.parent.id); if (f?.parent?.id === id) { select([id]); break; } } }
    else expanded.add(id);
    renderLayers(); return;
  }
  if (e.target.closest('.eye')) { ui('set_node_flags', { nodeIds: [id], hidden: !found.node.hidden }).catch(fail); return; }
  if (e.target.closest('.lock')) { ui('set_node_flags', { nodeIds: [id], locked: !found.node.locked }).catch(fail); return; }
  if (e.shiftKey || e.metaKey || e.ctrlKey) select(store.selection.includes(id) ? store.selection.filter(x => x !== id) : [...store.selection, id]);
  else select([id]);
});
$('#layers').addEventListener('dblclick', e => {
  const row = layerRow(e); if (!row || e.target.closest('.actions, .twisty')) return;
  const { node } = nodeOf(row.dataset.layer);
  if (e.target.closest('.icon')) { zoomToFit([node.id]); return; }
  inlineRename(row.querySelector('.name'), node.name, name => ui('rename_nodes', { updates: [{ nodeId: node.id, name }] }));
});
$('#layers').addEventListener('pointerover', e => { const row = layerRow(e); const el = row && elementFor(row.dataset.layer); const hb = $('#hover-box'); if (!el || store.selection.includes(row.dataset.layer)) { hb.style.display = 'none'; return; } const r = el.getBoundingClientRect(), c = $('#canvas').getBoundingClientRect(); Object.assign(hb.style, { display: 'block', left: `${r.left - c.left}px`, top: `${r.top - c.top}px`, width: `${r.width}px`, height: `${r.height}px` }); });
$('#layers').addEventListener('pointerleave', () => { $('#hover-box').style.display = 'none'; });
$('#layers').addEventListener('contextmenu', e => {
  const row = layerRow(e); if (!row) return;
  e.preventDefault();
  if (!store.selection.includes(row.dataset.layer)) select([row.dataset.layer]);
  document.dispatchEvent(new CustomEvent('sheet:context', { detail: { x: e.clientX, y: e.clientY } }));
});

// Drag to reorder: top quarter = before, bottom quarter = after, middle = inside a frame.
$('#layers').addEventListener('dragstart', e => { const row = layerRow(e); dragId = row?.dataset.layer; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', dragId); });
$('#layers').addEventListener('dragover', e => {
  const row = layerRow(e); if (!row || !dragId || row.dataset.layer === dragId) return;
  e.preventDefault();
  $$('.layer.drop-before, .layer.drop-after, .layer.drop-inside').forEach(r => r.classList.remove('drop-before', 'drop-after', 'drop-inside'));
  const r = row.getBoundingClientRect(), y = (e.clientY - r.top) / r.height;
  const target = nodeOf(row.dataset.layer)?.node;
  const canContain = target && !['text', 'svg', 'svg-element', 'rectangle'].includes(target.type);
  row.classList.add(y < 0.3 ? 'drop-before' : y > 0.7 || !canContain ? 'drop-after' : 'drop-inside');
});
$('#layers').addEventListener('dragleave', e => layerRow(e)?.classList.remove('drop-before', 'drop-after', 'drop-inside'));
$('#layers').addEventListener('drop', e => {
  const row = layerRow(e); if (!row || !dragId) return;
  e.preventDefault();
  const where = row.classList.contains('drop-before') ? 'before' : row.classList.contains('drop-inside') ? 'inside' : 'after';
  row.classList.remove('drop-before', 'drop-after', 'drop-inside');
  const id = dragId; dragId = null;
  const target = row.dataset.layer;
  const move = where === 'inside' ? { nodeId: id, parentId: target } : { nodeId: id, [where]: target };
  ui('move_nodes', { moves: [move] }).then(() => select([id])).catch(fail);
});
$('#layers').addEventListener('dragend', () => { dragId = null; $$('.layer').forEach(r => r.classList.remove('drop-before', 'drop-after', 'drop-inside')); });

// ---------- theme (design tokens) ----------
const TOKEN_TYPES = ['color', 'spacing', 'radius', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'opacity', 'breakpoint', 'container'];
function renderTheme() {
  const el = $('#theme-tab');
  const groups = TOKEN_TYPES.map(type => [type, store.file.tokens.filter(t => t.type === type)]).filter(([, list]) => list.length);
  el.innerHTML = `<div class="section-head"><span style="padding-left:10px;font-weight:500">Design tokens</span><button class="icon-button small" id="add-token" aria-label="Add token">${icons.plus}</button></div>
    <div class="theme-body">${groups.length ? groups.map(([type, list]) => `<div class="token-group"><div class="token-group-title">${esc(type.replace(/([A-Z])/g, ' $1'))}</div>${list.map(t => `<div class="token-row" title="${esc(t.description || t.name)}"><span class="swatch" style="background:${type === 'color' ? esc(t.value) : 'transparent'};${type === 'color' ? '' : 'box-shadow:none'}">${type === 'color' ? '' : ''}</span><span class="token-name">${esc(t.name.replace(/^--/, ''))}</span><div class="field"><input data-token="${esc(t.name)}" value="${esc(t.value)}" aria-label="${esc(t.name)}" style="padding-left:8px"></div></div>`).join('')}</div>`).join('') : '<div class="theme-empty">Tokens are CSS variables shared across the file — colors, spacing, type. Use them in any property as <code>var(--name)</code>. Agents read and reuse them automatically.</div>'}</div>`;
  el.querySelector('#add-token').addEventListener('click', () => dialog({
    title: 'New design token',
    body: `<label for="tk-type">Type</label><select id="tk-type">${TOKEN_TYPES.map(t => `<option>${t}</option>`).join('')}</select><label for="tk-name">Name</label><input id="tk-name" type="text" value="--color-"><label for="tk-value">Value</label><input id="tk-value" type="text" placeholder="#1A1A1A">`,
    onOpen: d => d.querySelector('#tk-type').addEventListener('change', ev => { const map = { color: '--color-', spacing: '--spacing-', radius: '--radius-', fontFamily: '--font-', fontSize: '--text-', fontWeight: '--font-weight-', lineHeight: '--leading-', letterSpacing: '--tracking-', opacity: '--opacity-', breakpoint: '--breakpoint-', container: '--container-' }; d.querySelector('#tk-name').value = map[ev.target.value]; }),
    actions: [{ label: 'Cancel' }, { label: 'Create', primary: true, run: d => ui('create_tokens', { tokens: [{ type: d.querySelector('#tk-type').value, name: d.querySelector('#tk-name').value.trim(), value: d.querySelector('#tk-value').value.trim() }] }) }],
  }));
  el.querySelectorAll('[data-token]').forEach(input => {
    input.addEventListener('change', () => ui('set_tokens', { tokens: [{ name: input.dataset.token, value: input.value }] }).catch(fail));
    input.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') input.blur(); });
    input.closest('.token-row').addEventListener('contextmenu', e => { e.preventDefault(); menu({ x: e.clientX, y: e.clientY }, [{ label: 'Delete token', run: () => ui('set_tokens', { tokens: [{ name: input.dataset.token, delete: true }] }).catch(fail) }]); });
  });
}

export function render() {
  $('#file-name').textContent = store.file.name;
  document.title = `${store.file.name} — Sheet`;
  renderPages();
  if (leftTab === 'design') renderLayers(); else renderTheme();
}
on(reason => { if (reason !== 'tool') render(); });
