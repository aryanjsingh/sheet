// File tabs share the workspace order; canvas views stay keyed by file and page.
import { store, on, ui } from './store.mjs';
import { $, h, esc, fail } from './ui-kit.mjs';
import { renameFile } from './left-panel.mjs';

const tabs = $('#strip-tabs');
let drag = null, suppressClick = false, lastActive = null;
const open = id => ui('open_file', { fileId: id }).catch(fail);
const close = id => ui('close_tab', { fileId: id }).catch(fail);
const newFile = () => ui('create_file', { name: 'Untitled' }).catch(fail);
$('#strip-new').addEventListener('click', newFile);
$('#files-new').addEventListener('click', newFile);
$('#strip-files').addEventListener('click', () => ui('show_files').catch(fail));
document.addEventListener('sheet:new-file', newFile);
document.addEventListener('sheet:close-tab', () => store.activeFileId && close(store.activeFileId));

function render() {
  if (!store.file || drag) return;
  $('#files-view').hidden = !!store.activeFileId;
  // Inert keeps canvas shortcuts and focus out of the home view.
  for (const id of ['left', 'right', 'rail', 'canvas']) $('#' + id).inert = !store.activeFileId;
  document.title = store.activeFileId ? `${store.file.name} — Sheet` : 'Files — Sheet';
  tabs.style.flexBasis = `${Math.max(0, store.openTabs.length * 244 - 4)}px`;
  $('#strip-files').classList.toggle('active', !store.activeFileId);
  const names = new Map(store.files.map(f => [f.id, f]));
  // Keep tab nodes through snapshots so double clicks and keyboard focus survive live updates.
  for (const el of [...tabs.children]) if (!store.openTabs.includes(el.dataset.fileId)) el.remove();
  for (const [index, id] of store.openTabs.entries()) {
    const file = names.get(id); if (!file) continue;
    let el = [...tabs.children].find(el => el.dataset.fileId === id);
    if (!el) {
      el = h(`<div class="file-tab" role="tab" tabindex="0"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/></svg><span class="tab-name"></span><button class="tab-close" aria-label="Close tab">×</button></div>`);
      el.dataset.fileId = id;
      el.addEventListener('click', e => { if (!e.target.closest('.tab-close') && !suppressClick) open(id); });
      el.addEventListener('keydown', e => { if (e.target === el && ['Enter', ' '].includes(e.key)) { e.preventDefault(); open(id); } });
      el.querySelector('.tab-close').addEventListener('click', e => { e.stopPropagation(); close(id); });
      el.addEventListener('auxclick', e => { if (e.button === 1) { e.preventDefault(); close(id); } });
      el.querySelector('.tab-name').addEventListener('dblclick', e => { e.stopPropagation(); renameFile(store.files.find(f => f.id === id)); });
      el.addEventListener('pointerdown', e => {
        if (e.button === 1) e.preventDefault();
        if (e.button !== 0 || e.target.closest('.tab-close')) return;
        suppressClick = false;
        drag = { el, start: e.clientX, grab: e.clientX - el.getBoundingClientRect().left, offset: 0, moved: false };
      });
      el.addEventListener('pointermove', e => {
        if (drag?.el !== el) return;
        if (!drag.moved && Math.abs(e.clientX - drag.start) < 5) return;
        if (!drag.moved) el.setPointerCapture(e.pointerId);
        drag.moved = true; el.classList.add('dragging');
        const area = tabs.getBoundingClientRect();
        if (e.clientX < area.left + 24) tabs.scrollLeft -= 16;
        if (e.clientX > area.right - 24) tabs.scrollLeft += 16;
        const others = [...tabs.children].filter(x => x !== el);
        const before = others.find(x => { const r = x.getBoundingClientRect(); return e.clientX < r.left + r.width / 2; });
        tabs.insertBefore(el, before || null);
        const r = el.getBoundingClientRect();
        drag.offset += e.clientX - r.left - drag.grab;
        el.style.transform = `translateX(${drag.offset}px)`;
      });
      const finish = cancelled => {
        if (drag?.el !== el) return;
        const moved = drag.moved, order = [...tabs.children].map(x => x.dataset.fileId);
        drag = null; el.classList.remove('dragging'); el.style.transform = '';
        suppressClick = moved;
        if (moved && !cancelled) ui('reorder_tabs', { openTabs: order }).catch(fail).finally(render);
        else render();
        setTimeout(() => { suppressClick = false; }, 0);
      };
      el.addEventListener('pointerup', () => finish(false));
      el.addEventListener('pointercancel', () => finish(true));
      el.addEventListener('lostpointercapture', () => finish(true));
    }
    el.querySelector('.tab-name').textContent = file.name;
    el.title = file.name;
    el.classList.toggle('active', id === store.activeFileId);
    el.setAttribute('aria-selected', String(id === store.activeFileId));
    if (tabs.children[index] !== el) tabs.insertBefore(el, tabs.children[index] || null);
  }
  if (lastActive !== store.activeFileId) {
    [...tabs.children].find(el => el.dataset.fileId === store.activeFileId)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    lastActive = store.activeFileId;
  }
  if (!store.activeFileId) $('#files-list').replaceChildren(...store.files.map(f => {
    const b = h(`<button class="files-row">${esc(f.name)}</button>`);
    b.addEventListener('click', () => open(f.id)); return b;
  }));
}
on(render);

addEventListener('keydown', e => {
  if (e.defaultPrevented || $('#dialog').open) return;
  const k = e.key.toLowerCase(), mod = e.metaKey || e.ctrlKey;
  let action;
  if (mod && !e.shiftKey && !e.altKey && k === 't') action = newFile;
  if (mod && !e.shiftKey && !e.altKey && k === 'w') action = () => store.activeFileId && close(store.activeFileId);
  if (e.ctrlKey && !e.metaKey && k === 'tab') action = () => {
    const n = store.openTabs.length; if (!n) return;
    const i = store.openTabs.indexOf(store.activeFileId);
    open(store.openTabs[(i + (e.shiftKey ? -1 : 1) + n) % n]);
  };
  if (mod && !e.shiftKey && !e.altKey && /^[1-9]$/.test(k)) action = () => {
    const id = store.openTabs[Number(k) - 1]; if (id) open(id);
  };
  if (action) { e.preventDefault(); action(); }
});
