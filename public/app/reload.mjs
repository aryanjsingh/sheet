// A full desktop restart, after every editor save has finished. The main process
// owns restarting and cache clearing; this module never falls back to refresh.
import { store, on, select, pendingWriteCheckpoint, flushPendingWrites } from './store.mjs';
import { finishEditing, finishPen, isGestureActive } from './canvas.mjs';
import { isUpdateInstalling } from './updates.mjs';
import { icons } from './icons.mjs';
import { $, fail } from './ui-kit.mjs';

const button = $('#strip-reload');
const contextKey = 'sheet:reload-view:v1';
let busy = false, phase = '';

function render() {
  button.querySelector('.reload-icon').innerHTML = icons.rotate;
  button.querySelector('.reload-label').textContent = phase || 'Reload';
  button.disabled = busy || !store.token;
  button.setAttribute('aria-label', phase || 'Reload Sheet');
  button.setAttribute('aria-busy', String(busy));
}

function setBusy(value, label = '') {
  busy = value;
  phase = label;
  document.documentElement.classList.toggle('sheet-reloading', value);
  document.dispatchEvent(new CustomEvent('sheet:reload-state', { detail: { busy: value } }));
  render();
}

function rememberView() {
  try {
    localStorage.setItem(contextKey, JSON.stringify({ at: Date.now(), fileId: store.file?.id, views: store.views, selection: store.selection }));
  } catch { /* Canvas position is optional; saved design data is not in storage. */ }
}

export function restoreReloadView({ keepSelection = true } = {}) {
  try {
    const saved = JSON.parse(localStorage.getItem(contextKey) || 'null');
    localStorage.removeItem(contextKey);
    if (!saved || saved.fileId !== store.file?.id || Date.now() - saved.at > 120000 || Date.now() < saved.at) return;
    // Accept only canvas coordinates, never arbitrary stored application state.
    for (const [key, value] of Object.entries(saved.views || {})) {
      if (!Array.isArray(JSON.parse(key)) || !value || ![value.zoom, value.x, value.y].every(Number.isFinite) || value.zoom <= 0 || value.zoom > 64) continue;
      store.views[key] = { zoom: value.zoom, x: value.x, y: value.y, fitted: true, fitIds: null };
    }
    if (keepSelection && Array.isArray(saved.selection)) select(saved.selection.filter(id => typeof id === 'string'), { silent: true });
  } catch { /* A stale or malformed view must not prevent Sheet from opening. */ }
}

async function reload() {
  if (busy) return;
  if (typeof window.sheetDesktop?.reload !== 'function') {
    fail(Error('Full reload is available in the Sheet desktop app. Reopen Sheet to load the desktop controls.'));
    return;
  }
  if (!store.token) { fail(Error('Wait for Sheet to connect before reloading.')); return; }
  if (isUpdateInstalling()) { fail(Error('An update is being installed. Let it finish before reloading.')); return; }
  if (isGestureActive()) { fail(Error('Finish dragging or drawing before reloading.')); return; }
  if (document.querySelector('dialog[open]')) { fail(Error('Finish or close the open dialog before reloading.')); return; }
  if ($('#comment-input')?.value.trim()) { fail(Error('Post or clear your comment draft before reloading.')); return; }
  const cssDraft = $('#css-editor');
  if (cssDraft && cssDraft.value !== cssDraft.defaultValue) { fail(Error('Apply or undo your CSS edits before reloading.')); return; }
  if (document.querySelector('.presentation-share-progress')) { fail(Error('Wait for your presentation link to finish before reloading.')); return; }

  const checkpoint = pendingWriteCheckpoint();
  const app = $('#app');
  let previousInert;
  setBusy(true, 'Saving…');
  try {
    await finishEditing({ strict: true });
    await finishPen(false, { strict: true });
    // Inspector fields commit on change/blur; preserve their focus until the
    // inline canvas text has been saved, then include these writes in the drain.
    const active = document.activeElement;
    if (active?.matches('input, textarea, select, [contenteditable]')) active.blur();
    previousInert = app.inert;
    app.inert = true;
    await flushPendingWrites({ since: checkpoint });
    rememberView();
    setBusy(true, 'Reloading…');
    const result = await window.sheetDesktop.reload();
    if (result?.status !== 'restarting') throw Error('Sheet could not start its full reload. Your work is still open.');
  } catch (error) {
    try { localStorage.removeItem(contextKey); } catch {}
    if (previousInert !== undefined) app.inert = previousInert;
    setBusy(false);
    fail(Error(`Reload stopped. ${error?.message || 'Your changes could not be saved. Sheet is still open.'}`));
  }
}

// pointerdown normally blurs text before click, losing strict save handling.
button.addEventListener('pointerdown', event => event.preventDefault());
button.addEventListener('click', reload);
document.addEventListener('sheet:reload', reload);
document.addEventListener('keydown', event => {
  if (!busy) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}, true);
on(render);
render();
