import { store, on } from './store.mjs';
import { icons } from './icons.mjs';
import { esc, copy, toast } from './ui-kit.mjs';
import { initialPresentation, presentationSequence } from './presentation-model.mjs';

const shareId = /^[A-Za-z0-9_-]{43}$/;
const drafts = new Map();
const states = new Map();
let activeFileId = null;
let renderInspector = null;
let pollTimer = null;
let shareDialog = null;
const requests = new Map();

export const isSharingPresentation = () => !!shareDialog?.element.open;

const blankState = () => ({
  loaded: false, loading: false, configured: false, available: false, needsUpdate: false,
  error: '', presentations: [], creating: false, progress: null, revokeBusy: '', generation: 0,
});

function stateFor(fileId) {
  if (!states.has(fileId)) states.set(fileId, blankState());
  return states.get(fileId);
}

function draftFor(file) {
  if (!drafts.has(file.id)) {
    const initial = initialPresentation(file, store.selection);
    drafts.set(file.id, { open: false, title: String(file.name || 'Untitled presentation').slice(0, 160), scope: initial.scope, expiresInDays: 7, revokeId: '' });
  }
  return drafts.get(file.id);
}

function cancelFile(fileId) {
  for (const controller of requests.get(fileId) || []) controller.abort();
  requests.delete(fileId);
  clearTimeout(pollTimer); pollTimer = null;
  const state = states.get(fileId);
  if (state) Object.assign(state, { generation: state.generation + 1, loaded: false, loading: false, creating: false, progress: null, revokeBusy: '' });
}

function activate(fileId) {
  if (activeFileId === fileId) return;
  if (activeFileId) cancelFile(activeFileId);
  activeFileId = fileId;
}

// Dashboard keeps store.file and may not invalidate the inspector's render cache.
on(() => {
  const fileId = store.activeFileId === store.file?.id ? store.activeFileId : null;
  if (shareDialog && shareDialog.fileId !== fileId) closePresentationShare();
  if (shareDialog) renderShareDialog();
  if (activeFileId === fileId) return;
  activate(fileId);
  if (fileId) { scheduleRefresh(fileId); notify(fileId); }
});

function notify(fileId) {
  if (activeFileId === fileId && store.file?.id === fileId) {
    renderInspector?.();
    renderShareDialog();
  }
}

async function api(fileId, path, { method = 'GET', body } = {}) {
  const controller = new AbortController();
  if (!requests.has(fileId)) requests.set(fileId, new Set());
  requests.get(fileId).add(controller);
  try {
    const response = await fetch(path, {
      method,
      signal: controller.signal,
      cache: 'no-store',
      redirect: 'error',
      headers: { Authorization: `Bearer ${store.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(result.error || 'Presentation sharing could not complete this request.');
    return result;
  } finally {
    requests.get(fileId)?.delete(controller);
  }
}

export function safePresentationURL(value) {
  try {
    const url = new URL(String(value || ''));
    const local = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname);
    if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))) return '';
    return url.href;
  } catch { return ''; }
}

function normalizedPresentation(item) {
  if (!item || !shareId.test(item.id || '')) return null;
  return {
    id: item.id,
    title: String(item.title || 'Untitled presentation').slice(0, 160),
    createdAt: item.createdAt,
    expiresAt: item.expiresAt,
    screenCount: Number.isFinite(Number(item.screenCount)) ? Math.max(0, Math.floor(Number(item.screenCount))) : 0,
    sourceRevision: item.sourceRevision,
    url: safePresentationURL(item.url),
  };
}

function applyList(fileId, data) {
  const state = stateFor(fileId);
  state.loaded = true;
  state.loading = false;
  state.configured = data.configured === true;
  state.available = data.available === true;
  state.needsUpdate = data.needsUpdate === true;
  state.error = typeof data.error === 'string' ? data.error : '';
  state.presentations = Array.isArray(data.presentations) ? data.presentations.map(normalizedPresentation).filter(Boolean) : [];
  if (data.publishing) state.progress = { done: Number(data.publishing.done) || 0, total: Number(data.publishing.total) || 0 };
  else if (!state.creating) state.progress = null;
  if (data.publishing) startPolling(fileId);
}

async function refresh(fileId, { quiet = false } = {}) {
  const state = stateFor(fileId);
  if (state.loading) return;
  const generation = state.generation;
  state.loading = true;
  if (!quiet) notify(fileId);
  try {
    const data = await api(fileId, `/api/presentations?fileId=${encodeURIComponent(fileId)}`);
    if (store.file?.id !== fileId || activeFileId !== fileId || state.generation !== generation) return;
    applyList(fileId, data);
  } catch (error) {
    if (error.name === 'AbortError' || activeFileId !== fileId || state.generation !== generation) return;
    Object.assign(state, { loaded: true, loading: false, available: false, error: error.message });
  }
  notify(fileId);
}

function scheduleRefresh(fileId) {
  const state = stateFor(fileId);
  if (state.loaded || state.loading) return;
  queueMicrotask(() => { if (activeFileId === fileId && store.file?.id === fileId) void refresh(fileId); });
}

function startPolling(fileId) {
  clearTimeout(pollTimer);
  const generation = stateFor(fileId).generation;
  const tick = async () => {
    if (activeFileId !== fileId || store.file?.id !== fileId || stateFor(fileId).generation !== generation) return;
    const state = stateFor(fileId);
    try {
      const data = await api(fileId, `/api/presentations/progress?fileId=${encodeURIComponent(fileId)}`);
      if (activeFileId !== fileId || store.file?.id !== fileId || state.generation !== generation) return;
      const next = data.publishing ? { done: Number(data.publishing.done) || 0, total: Number(data.publishing.total) || 0 } : null;
      const changed = JSON.stringify(next) !== JSON.stringify(state.progress);
      state.progress = next;
      if (changed) notify(fileId);
      if (next || state.creating) pollTimer = setTimeout(tick, 700);
      else void refresh(fileId, { quiet: true });
    } catch (error) {
      if (error.name !== 'AbortError' && activeFileId === fileId && state.generation === generation) pollTimer = setTimeout(tick, 1600);
    }
  };
  pollTimer = setTimeout(tick, 350);
}

function selectionFor(file, scope) {
  const initial = initialPresentation(file, store.selection);
  const context = shareDialog?.fileId === file.id ? shareDialog.selection : {};
  const input = { scope, pageId: file.activePageId, boardIds: initial.boardIds, frameBoardId: initial.frameBoardId, ...context };
  return { ...input, sequence: presentationSequence(file, input) };
}

export function closePresentationShare() {
  if (!shareDialog) return;
  const { element, opener } = shareDialog;
  shareDialog = null;
  if (element.open) element.close();
  element.remove();
  if (opener?.isConnected) opener.focus?.({ preventScroll: true });
}

function renderShareDialog() {
  const current = shareDialog, file = store.file;
  if (!current || file?.id !== current.fileId) return;
  const state = stateFor(file.id), draft = draftFor(file);
  const markup = !state.loaded
    ? '<div class="presentation-share-checking"><span></span><p>Checking presentation sharing…</p></div>'
    : state.available ? availableMarkup(file, draft, state) : unavailableMarkup(state);
  current.element.querySelector('[data-share-file]').textContent = file.name || 'Untitled';
  if (current.markup === markup) return;
  current.markup = markup;
  const focused = document.activeElement;
  const editingTitle = !!focused && current.body.contains(focused) && focused.hasAttribute('data-share-title');
  const selection = editingTitle ? [focused.selectionStart, focused.selectionEnd] : null;
  current.body.innerHTML = markup;
  bindPresentationShare(current.body, renderShareDialog, { inspector: false });
  if (editingTitle) {
    const title = current.body.querySelector('[data-share-title]');
    title?.focus({ preventScroll: true });
    if (selection && title && selection.every(Number.isInteger)) title.setSelectionRange(...selection);
  }
}

export function openPresentationShare(options = {}) {
  const file = store.file;
  if (!file || store.activeFileId !== file.id) return;
  if (shareDialog?.fileId === file.id) { shareDialog.element.focus(); return; }
  closePresentationShare();
  activate(file.id);
  const initial = initialPresentation(file, store.selection), draft = draftFor(file), state = stateFor(file.id);
  if (!state.creating && !state.progress) draft.scope = options.scope || initial.scope;
  const element = document.createElement('dialog');
  element.className = 'presentation-share-dialog';
  element.setAttribute('aria-labelledby', 'presentation-share-title');
  element.innerHTML = `<header class="presentation-share-dialog-head"><div><h2 id="presentation-share-title">Share presentation</h2><p data-share-file></p></div><button class="icon-button" data-share-close aria-label="Close sharing">${icons.close}</button></header><div class="presentation-share-dialog-body"></div>`;
  shareDialog = {
    fileId: file.id, element, body: element.querySelector('.presentation-share-dialog-body'), opener: document.activeElement,
    selection: { pageId: options.pageId || file.activePageId, boardIds: options.boardIds || initial.boardIds, frameBoardId: options.frameBoardId || initial.frameBoardId },
  };
  element.querySelector('[data-share-close]').addEventListener('click', closePresentationShare);
  element.addEventListener('cancel', event => { event.preventDefault(); closePresentationShare(); });
  element.addEventListener('close', () => { if (shareDialog?.element === element) closePresentationShare(); });
  element.addEventListener('click', event => { if (event.target === element) closePresentationShare(); });
  element.addEventListener('keydown', event => event.stopPropagation());
  document.body.append(element);
  renderShareDialog();
  element.showModal();
  (element.querySelector('[data-share-title]') || element.querySelector('[data-share-close]')).focus();
  void refresh(file.id, { quiet: state.loaded });
  return element;
}

function titleForScope(scope) {
  return ({ page: 'Current page', all: 'All pages', selected: 'Selected screens', frames: 'Frames in board' })[scope] || 'Current page';
}

function formatDate(value) {
  if (!value) return 'Does not expire';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? `Expires ${date.toLocaleDateString([], { month: 'short', day: 'numeric', year: date.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined })}` : 'Expiry unavailable';
}

function progressMarkup(state) {
  if (!state.creating && !state.progress) return '';
  const done = Math.max(0, state.progress?.done || 0), total = Math.max(0, state.progress?.total || 0);
  const percent = total ? Math.min(100, Math.round(done / total * 100)) : 4;
  return `<div class="presentation-share-progress" role="status" aria-live="polite"><div><strong>Creating presentation</strong><span>${total ? `${done} of ${total} screens` : 'Preparing screens'}</span></div><span class="presentation-share-progress-track"><i style="width:${percent}%"></i></span><small>Keep Sheet open until the link is ready.</small></div>`;
}

function linkMarkup(item, draft, state) {
  const validURL = !!item.url;
  const confirming = draft.revokeId === item.id;
  return `<article class="presentation-share-link">
    <div class="presentation-share-link-head"><div><strong title="${esc(item.title)}">${esc(item.title)}</strong><span>${item.screenCount} screen${item.screenCount === 1 ? '' : 's'} · ${esc(formatDate(item.expiresAt))}</span></div><span class="presentation-share-live">Shared</span></div>
    ${validURL ? `<input class="presentation-share-url" aria-label="Presentation link for ${esc(item.title)}" value="${esc(item.url)}" readonly spellcheck="false">` : '<span class="presentation-share-link-error">The server returned an invalid link.</span>'}
    ${confirming ? `<div class="presentation-share-confirm"><span>Stop sharing this link?</span><div><button data-share-cancel-revoke>Cancel</button><button class="danger" data-share-confirm-revoke="${item.id}" ${state.revokeBusy ? 'disabled' : ''}>${state.revokeBusy === item.id ? 'Stopping…' : 'Stop sharing'}</button></div></div>` : `<div class="presentation-share-link-actions"><button data-share-copy="${item.id}" ${validURL ? '' : 'disabled'}>Copy link</button><button data-share-open="${item.id}" ${validURL ? '' : 'disabled'}>Open</button><button class="danger" data-share-revoke="${item.id}">Stop sharing</button></div>`}
  </article>`;
}

function availableMarkup(file, draft, state) {
  const scopes = ['page', 'all', 'selected', 'frames'].map(scope => ({ scope, ...selectionFor(file, scope) }));
  const current = scopes.find(item => item.scope === draft.scope) || scopes[0];
  const count = current.sequence.length;
  const title = draft.title;
  const busy = state.creating || !!state.progress;
  const countLabel = count > 100 ? `${count} screens selected. Choose up to 100.` : count ? `${count} screen${count === 1 ? '' : 's'} will be shared` : 'No visible screens in this set';
  return `<div class="presentation-share-access">
      <strong>Anyone with the link</strong>
      <span>View only</span>
      <p>This is a snapshot. Later edits and your source file stay private.</p>
    </div>
    <label class="presentation-share-field"><span>Title</span><input data-share-title value="${esc(title)}" maxlength="160" autocomplete="off" spellcheck="true" ${busy ? 'disabled' : ''}></label>
    <div class="presentation-share-fields">
      <label class="presentation-share-field"><span>Screens</span><select data-share-scope ${busy ? 'disabled' : ''}>${scopes.map(item => `<option value="${item.scope}" ${item.scope === draft.scope ? 'selected' : ''} ${item.sequence.length ? '' : 'disabled'}>${titleForScope(item.scope)} (${item.sequence.length})</option>`).join('')}</select></label>
      <label class="presentation-share-field"><span>Link expires</span><select data-share-expiry ${busy ? 'disabled' : ''}><option value="7" ${draft.expiresInDays === 7 ? 'selected' : ''}>7 days</option><option value="30" ${draft.expiresInDays === 30 ? 'selected' : ''}>30 days</option><option value="0" ${draft.expiresInDays === 0 ? 'selected' : ''}>Never</option></select></label>
    </div>
    <div class="presentation-share-create"><span ${count > 100 ? 'class="limit"' : ''}>${countLabel}</span><button data-share-create ${!title.trim() || !count || count > 100 || busy ? 'disabled' : ''}>${busy ? 'Creating…' : 'Create link'}</button></div>
    ${progressMarkup(state)}
    ${state.error ? `<p class="presentation-share-error" role="alert">${esc(state.error)}</p>` : ''}
    ${state.presentations.length ? `<div class="presentation-share-existing"><div><strong>Active links</strong><span>${state.presentations.length}</span></div>${state.presentations.map(item => linkMarkup(item, draft, state)).join('')}</div>` : '<p class="presentation-share-none">No active links for this file.</p>'}`;
}

function unavailableMarkup(state) {
  if (!state.configured) return `<div class="presentation-share-unavailable"><strong>Connect a team to share</strong><p>Presentation links are published through your Sheet team server.</p><div><button data-share-team>Set up team</button><button data-share-retry>Retry</button></div></div>`;
  if (state.needsUpdate) return `<div class="presentation-share-unavailable"><strong>Server update required</strong><p>Your connected server does not support read-only presentation links yet.</p><div><button data-share-retry>Retry</button><button data-share-team>Team settings</button></div></div>`;
  return `<div class="presentation-share-unavailable"><strong>Sharing is unavailable</strong><p>${esc(state.error || 'The sharing server could not be reached.')}</p><button data-share-retry>Try again</button></div>`;
}

export function presentationShareMarkup(file = store.file) {
  if (!file || store.activeFileId !== file.id) return '';
  activate(file.id);
  const draft = draftFor(file), state = stateFor(file.id);
  scheduleRefresh(file.id);
  const subtitle = state.loading && !state.loaded ? 'Checking sharing…'
    : !state.configured ? 'Connect a team server to publish.'
      : state.needsUpdate ? 'Server update required.'
        : !state.available ? 'Sharing is temporarily unavailable.'
          : state.presentations.length ? `${state.presentations.length} active link${state.presentations.length === 1 ? '' : 's'}`
            : 'Create a view-only presentation link.';
  return `<button class="mcp-action" data-share-toggle aria-expanded="${draft.open}" aria-controls="presentation-share-options">
      <span class="mcp-action-icon">${icons.link}</span><span class="mcp-action-copy"><strong>Share presentation</strong><small>${esc(subtitle)}</small></span><span class="mcp-action-chevron">${icons.chevronDown}</span>
    </button>
    ${draft.open ? `<div class="presentation-share-options" id="presentation-share-options">${state.loading && !state.loaded ? '<div class="presentation-share-checking"><span></span><p>Checking presentation sharing…</p></div>' : state.available ? availableMarkup(file, draft, state) : unavailableMarkup(state)}</div>` : ''}`;
}

async function createPresentation(fileId) {
  const file = store.file;
  if (!file || file.id !== fileId) return;
  const draft = draftFor(file), state = stateFor(fileId), generation = state.generation, selection = selectionFor(file, draft.scope);
  const title = draft.title.trim();
  if (!title || title.length > 160 || !selection.sequence.length || state.creating) return;
  Object.assign(state, { creating: true, error: '', progress: { done: 0, total: selection.sequence.length } });
  notify(fileId); startPolling(fileId);
  try {
    const created = await api(fileId, '/api/presentations', { method: 'POST', body: {
      fileId,
      revision: file.revision,
      title,
      scope: draft.scope,
      pageId: selection.pageId,
      boardIds: selection.boardIds,
      frameBoardId: selection.frameBoardId,
      expiresInDays: draft.expiresInDays,
    } });
    if (store.file?.id !== fileId || activeFileId !== fileId || state.generation !== generation) return;
    const item = normalizedPresentation(created);
    if (!item?.url) throw Error('The sharing server returned an invalid presentation link.');
    state.presentations = [item, ...state.presentations.filter(link => link.id !== item.id)];
    toast('Presentation link created');
  } catch (error) {
    if (error.name !== 'AbortError' && activeFileId === fileId && state.generation === generation) state.error = error.message;
  } finally {
    if (state.generation === generation) {
      state.creating = false;
      state.progress = null;
      if (activeFileId === fileId) { clearTimeout(pollTimer); pollTimer = null; notify(fileId); }
    }
  }
}

async function revokePresentation(fileId, id) {
  if (!shareId.test(id)) return;
  const state = stateFor(fileId), generation = state.generation, draft = drafts.get(fileId);
  if (!draft) return;
  state.revokeBusy = id; notify(fileId);
  try {
    await api(fileId, `/api/presentations/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (activeFileId !== fileId || store.file?.id !== fileId || state.generation !== generation) return;
    state.presentations = state.presentations.filter(item => item.id !== id);
    draft.revokeId = '';
    toast('Presentation link stopped');
  } catch (error) {
    if (error.name !== 'AbortError' && activeFileId === fileId && state.generation === generation) state.error = error.message;
  } finally {
    if (state.generation === generation) { state.revokeBusy = ''; notify(fileId); }
  }
}

export function bindPresentationShare(root, rerender, { inspector = true } = {}) {
  const file = store.file;
  if (!file || store.activeFileId !== file.id) return;
  activate(file.id);
  if (inspector) renderInspector = rerender;
  const fileId = file.id, draft = draftFor(file), state = stateFor(fileId);
  const q = selector => root.querySelector(selector);
  const qa = selector => root.querySelectorAll(selector);
  const updateCreateState = () => {
    const count = selectionFor(file, draft.scope).sequence.length;
    const label = q('.presentation-share-create > span');
    const button = q('[data-share-create]');
    if (label) {
      label.textContent = count > 100 ? `${count} screens selected. Choose up to 100.` : count ? `${count} screen${count === 1 ? '' : 's'} will be shared` : 'No visible screens in this set';
      label.classList.toggle('limit', count > 100);
    }
    if (button) button.disabled = !draft.title.trim() || !count || count > 100 || state.creating || !!state.progress;
  };
  q('[data-share-toggle]')?.addEventListener('click', () => {
    draft.open = !draft.open;
    rerender();
    if (draft.open && state.loaded && !state.creating && !state.progress) void refresh(fileId, { quiet: true });
  });
  q('[data-share-title]')?.addEventListener('input', event => { draft.title = event.target.value.slice(0, 160); updateCreateState(); });
  q('[data-share-title]')?.addEventListener('keydown', event => event.stopPropagation());
  q('[data-share-scope]')?.addEventListener('change', event => { draft.scope = event.target.value; updateCreateState(); });
  q('[data-share-expiry]')?.addEventListener('change', event => { draft.expiresInDays = Number(event.target.value); });
  q('[data-share-create]')?.addEventListener('click', () => void createPresentation(fileId));
  q('[data-share-retry]')?.addEventListener('click', () => { Object.assign(state, { loaded: false, error: '' }); void refresh(fileId); });
  q('[data-share-team]')?.addEventListener('click', () => { closePresentationShare(); document.dispatchEvent(new Event('sheet:team')); });
  qa('[data-share-copy]').forEach(button => button.addEventListener('click', async () => {
    const item = state.presentations.find(link => link.id === button.dataset.shareCopy);
    if (item?.url && await copy(item.url)) {
      button.textContent = 'Copied';
      setTimeout(() => { if (button.isConnected) button.textContent = 'Copy link'; }, 1800);
    }
  }));
  qa('.presentation-share-url').forEach(input => input.addEventListener('click', () => input.select()));
  qa('[data-share-open]').forEach(button => button.addEventListener('click', () => {
    const item = state.presentations.find(link => link.id === button.dataset.shareOpen);
    const url = safePresentationURL(item?.url);
    if (url) window.open(url, '_blank', 'noopener,noreferrer');
  }));
  qa('[data-share-revoke]').forEach(button => button.addEventListener('click', () => { draft.revokeId = button.dataset.shareRevoke; rerender(); }));
  q('[data-share-cancel-revoke]')?.addEventListener('click', () => { draft.revokeId = ''; rerender(); });
  q('[data-share-confirm-revoke]')?.addEventListener('click', event => void revokePresentation(fileId, event.currentTarget.dataset.shareConfirmRevoke));
}
