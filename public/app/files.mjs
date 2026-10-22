// The Dashboard gallery keeps its cards and previews through live workspace snapshots.
import { store, ui } from './store.mjs';
import { $, h, fail } from './ui-kit.mjs';
import { icons } from './icons.mjs';

const view = $('#files-view'), list = $('#files-list');
const gridButton = $('#files-grid'), listButton = $('#files-list-toggle');
const search = $('#files-search'), sort = $('#files-sort');
const allButton = $('#files-filter-all'), pinnedButton = $('#files-filter-pinned');
const teamButton = $('#files-team-status');
const cards = new Map(), queue = [];
let showing = false, loading = 0, clock = null, generation = 0, pageHidden = false;
let mode = 'grid', filter = 'all', query = '', sortBy = 'recent';
try { if (localStorage.getItem('sheet:files:view') === 'list') mode = 'list'; } catch {}

gridButton.innerHTML = icons.grid;
listButton.innerHTML = icons.rows;
function setMode(next) {
  mode = next;
  list.classList.toggle('list-view', mode === 'list');
  gridButton.setAttribute('aria-pressed', String(mode === 'grid'));
  listButton.setAttribute('aria-pressed', String(mode === 'list'));
  try { localStorage.setItem('sheet:files:view', mode); } catch {}
}
setMode(mode);
gridButton.addEventListener('click', () => setMode('grid'));
listButton.addEventListener('click', () => setMode('list'));
search?.addEventListener('input', () => { query = search.value.trim().toLocaleLowerCase(); renderFiles(); });
sort?.addEventListener('change', () => { sortBy = sort.value; renderFiles(); });
function setFilter(next) {
  filter = next;
  allButton?.setAttribute('aria-pressed', String(filter === 'all'));
  pinnedButton?.setAttribute('aria-pressed', String(filter === 'pinned'));
  renderFiles();
}
allButton?.addEventListener('click', () => setFilter('all'));
pinnedButton?.addEventListener('click', () => setFilter('pinned'));
teamButton?.addEventListener('click', () => document.dispatchEvent(new Event('sheet:team')));
setText('.files-shortcut-hint kbd', /Mac/.test(globalThis.navigator?.platform || '') ? '⌘' : 'Ctrl');

function setText(selector, text) {
  const element = $(selector);
  if (element && element.textContent !== text) element.textContent = text;
}

function renderWorkspaceStatus() {
  const team = store.team || { status: 'off' };
  const status = ['off', 'connecting', 'offline', 'online'].includes(team.status) ? team.status : 'off';
  const syncing = status === 'online' && (team.downloading || team.pending > 0);
  const label = status === 'off' ? 'Local only'
    : status === 'connecting' ? 'Connecting…'
    : status === 'offline' ? 'Offline'
    : team.downloading ? `Downloading ${team.downloading.done} of ${team.downloading.total}`
    : team.pending > 0 ? `Syncing ${team.pending} ${team.pending === 1 ? 'change' : 'changes'}`
    : 'Synced';
  setText('#files-workspace-label', status === 'off' ? 'Personal workspace' : 'Team workspace');
  setText('#files-team-status-label', label);
  if (teamButton) {
    teamButton.dataset.state = syncing ? 'syncing' : status;
    teamButton.setAttribute('aria-label', `Team settings: ${label}`);
    teamButton.title = team.error || `${label}${status === 'offline' ? ' · Changes saved on this device' : ''} · Team settings`;
  }
}

function emptyState() {
  const empty = h(`<div class="files-empty"><div class="files-empty-art" aria-hidden="true"><span></span><span></span><span>${icons.artboard}</span></div><h2></h2><p></p><button type="button" class="button"></button></div>`);
  const title = $('h2', empty), copy = $('p', empty), button = $('button', empty);
  if (!store.files.length) {
    title.textContent = 'A blank canvas. Endless possibilities.';
    copy.textContent = 'Create your first file and give your next idea a place to grow.';
    button.textContent = 'Create your first file';
    button.addEventListener('click', () => $('#files-new').click());
  } else if (query) {
    title.textContent = 'No files found';
    copy.textContent = 'Try another name, or clear your search to see your files.';
    button.textContent = 'Clear search';
    button.addEventListener('click', () => { query = ''; search.value = ''; renderFiles(); search.focus(); });
  } else {
    title.textContent = 'Keep your favorites close';
    copy.textContent = 'Pin a file to find it right here, whenever inspiration strikes.';
    button.textContent = 'Browse all files';
    button.addEventListener('click', () => setFilter('all'));
  }
  return empty;
}

function editedAt(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'Edit time unavailable';
  const seconds = Math.max(0, (Date.now() - date.getTime()) / 1000);
  if (seconds < 60) return 'Edited just now';
  const [count, unit] = seconds < 3600 ? [Math.floor(seconds / 60), 'minute']
    : seconds < 86400 ? [Math.floor(seconds / 3600), 'hour']
    : seconds < 30 * 86400 ? [Math.floor(seconds / 86400), 'day'] : [null, null];
  return count === null ? `Edited ${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`
    : `Edited ${count} ${unit}${count === 1 ? '' : 's'} ago`;
}

function updateTime(card) {
  card.edited.textContent = editedAt(card.file.updatedAt);
  const date = new Date(card.file.updatedAt);
  card.edited.title = Number.isFinite(date.getTime()) ? date.toLocaleString() : '';
}

function placeholder(card, message = 'Loading preview…') {
  const el = h(`<span class="files-preview-placeholder">${icons.artboard}<span></span></span>`);
  el.lastElementChild.textContent = message;
  card.preview.replaceChildren(el);
  card.preview.removeAttribute('aria-busy');
}

function release(card) {
  card.controller?.abort();
  card.controller = null;
  if (card.url) URL.revokeObjectURL(card.url);
  card.url = null;
  card.degraded = false;
}

function enqueue(card) {
  if (!showing || !card.visible || card.status !== 'idle' || !store.token) return;
  card.status = 'queued';
  queue.push(card);
  drain();
}

function drain() {
  while (showing && loading < 2 && queue.length) {
    const card = queue.shift();
    if (cards.get(card.id) !== card || card.status !== 'queued') continue;
    if (!card.visible) { card.status = 'idle'; continue; }
    const started = generation;
    loading++;
    load(card).finally(() => { if (started === generation) { loading--; drain(); } });
  }
}

async function load(card) {
  const key = card.key, controller = new AbortController();
  card.controller = controller;
  card.status = 'loading';
  if (!card.url) placeholder(card);
  card.preview.setAttribute('aria-busy', 'true');
  let url;
  try {
    const response = await fetch(`/api/file-preview?fileId=${encodeURIComponent(card.id)}`, {
      headers: { Authorization: `Bearer ${store.token}` }, signal: controller.signal, cache: 'no-store',
    });
    if (!response.ok || !response.headers.get('content-type')?.startsWith('image/png')) throw Error('Preview unavailable');
    url = URL.createObjectURL(await response.blob());
    const image = new Image();
    image.alt = ''; image.decoding = 'async'; image.src = url;
    await image.decode();
    if (controller.signal.aborted || cards.get(card.id) !== card || card.key !== key || card.controller !== controller) return;
    if (card.url) URL.revokeObjectURL(card.url);
    card.url = url; url = null;
    card.degraded = response.headers.get('x-sheet-preview-degraded') === '1';
    card.preview.replaceChildren(image);
    card.preview.removeAttribute('aria-busy');
    card.preview.title = card.degraded ? 'Some assets are unavailable. Reopen Dashboard to refresh this preview.' : '';
    card.status = 'loaded';
  } catch (error) {
    if (cards.get(card.id) !== card || card.key !== key || card.controller !== controller) return;
    // Cancellation already resets the card, so only genuine failures reach here.
    card.status = card.url ? 'loaded' : 'error';
    card.degraded = Boolean(card.url);
    if (!card.url) placeholder(card, 'Preview unavailable');
    card.preview.removeAttribute('aria-busy');
    card.preview.title = 'Reopen Dashboard to try this preview again.';
  } finally {
    if (url) URL.revokeObjectURL(url);
    if (card.controller === controller) card.controller = null;
  }
}

const observer = new IntersectionObserver(entries => {
  for (const entry of entries) {
    const card = cards.get(entry.target.dataset.fileId);
    if (!card || card.element !== entry.target) continue;
    card.visible = showing && card.element.parentElement === list && entry.isIntersecting;
    if (card.visible) enqueue(card);
  }
}, { root: view, rootMargin: '240px 0px' });

function makeCard(file) {
  const element = h(`<div class="files-row"><button type="button" class="files-open"><span class="files-meta"><span class="files-document-icon" aria-hidden="true">${icons.artboard}</span><span class="files-meta-text"><span class="files-name"></span><span class="files-edited"></span></span></span><span class="files-preview" aria-hidden="true"></span></button><button type="button" class="files-pin icon-button" aria-label="Pin to Dashboard" aria-pressed="false" title="Pin to Dashboard"></button></div>`);
  element.dataset.fileId = file.id;
  const card = { id: file.id, element, file, open: $('.files-open', element), pin: $('.files-pin', element), name: $('.files-name', element), edited: $('.files-edited', element), preview: $('.files-preview', element), key: null, visible: false, status: 'idle', controller: null, url: null, degraded: false };
  card.pin.innerHTML = icons.pin;
  card.open.addEventListener('click', () => ui('open_file', { fileId: card.id }).catch(fail));
  card.pin.addEventListener('click', () => ui('set_pinned', { fileId: card.id, pinned: card.pin.getAttribute('aria-pressed') !== 'true' }).catch(fail));
  placeholder(card);
  return card;
}

function section(title) {
  const heading = h('<h2 class="files-section"></h2>');
  heading.textContent = title;
  return heading;
}
const pinnedHeading = section('Pinned'), recentHeading = section('Recent');

export function renderFiles() {
  const visible = !store.activeFileId && !pageHidden;
  const entering = visible && !showing;
  const ids = new Set(store.files.map(file => file.id));
  for (const [id, card] of cards) if (!ids.has(id)) {
    observer.unobserve(card.element); release(card); card.element.remove(); cards.delete(id);
  }
  if (!visible) {
    if (showing) pause();
    return;
  }
  showing = true;
  renderWorkspaceStatus();
  $('.files-empty', list)?.remove();
  const byId = new Map(store.files.map(file => [file.id, file]));
  const pinned = (store.pinnedFileIds || []).filter(id => byId.has(id));
  const pinnedSet = new Set(pinned);
  const matches = file => !query || file.name.toLocaleLowerCase().includes(query);
  const compare = sortBy === 'name'
    ? (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    : (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
  const pinnedFiles = pinned.map(id => byId.get(id)).filter(matches);
  if (sortBy === 'name') pinnedFiles.sort(compare);
  const recent = filter === 'pinned' ? [] : store.files.filter(file => !pinnedSet.has(file.id) && matches(file)).sort(compare);
  const visibleIds = new Set([...pinnedFiles, ...recent].map(file => file.id));
  for (const card of cards.values()) if (!visibleIds.has(card.id)) {
    observer.unobserve(card.element); card.element.remove(); card.visible = false;
    if (card.status === 'queued') card.status = 'idle';
  }
  const order = pinnedFiles.length ? [pinnedHeading, ...pinnedFiles, ...(recent.length ? [recentHeading] : []), ...recent] : recent;
  setText('#files-count-all', String(store.files.length));
  setText('#files-count-pinned', String(pinned.length));
  setText('#files-results', `${visibleIds.size} ${visibleIds.size === 1 ? 'file' : 'files'}${query ? ' found' : filter === 'pinned' ? ' pinned' : ' in your workspace'}`);
  for (const heading of [pinnedHeading, recentHeading]) if (!order.includes(heading)) heading.remove();
  for (const [index, item] of order.entries()) {
    if (item === pinnedHeading || item === recentHeading) {
      if (list.children[index] !== item) list.insertBefore(item, list.children[index] || null);
      continue;
    }
    const file = item;
    let card = cards.get(file.id);
    if (!card) { card = makeCard(file); cards.set(file.id, card); }
    card.file = file;
    if (card.name.textContent !== file.name) card.name.textContent = file.name;
    if (card.open.title !== file.name) { card.open.title = file.name; card.pin.setAttribute('aria-label', `Pin ${file.name}`); }
    const isPinned = String(pinnedSet.has(file.id));
    if (card.pin.getAttribute('aria-pressed') !== isPinned) {
      card.pin.setAttribute('aria-pressed', isPinned);
      card.pin.title = isPinned === 'true' ? 'Unpin from Dashboard' : 'Pin to Dashboard';
    }
    updateTime(card);
    const known = store.file?.id === file.id ? store.file : null;
    const key = JSON.stringify([file.updatedAt, file.revision ?? known?.revision, file.activePageId ?? known?.activePageId]);
    if (card.key !== key) {
      release(card); card.key = key; card.status = 'idle'; placeholder(card);
    } else if (entering && (card.status === 'error' || card.degraded)) {
      card.status = 'idle';
      if (!card.url) placeholder(card);
      card.preview.title = '';
    }
    if (list.children[index] !== card.element) list.insertBefore(card.element, list.children[index] || null);
    observer.observe(card.element); enqueue(card);
  }
  if (!visibleIds.size) list.append(emptyState());
  if (!clock) clock = setInterval(() => cards.forEach(updateTime), 60000);
}

function pause(releaseURLs = false) {
  showing = false; observer.disconnect(); queue.length = 0;
  generation++; loading = 0;
  clearInterval(clock); clock = null;
  for (const card of cards.values()) {
    card.visible = false;
    if (releaseURLs || card.status === 'queued' || card.status === 'loading') {
      card.controller?.abort(); card.controller = null; card.status = 'idle';
    }
    if (releaseURLs) release(card);
  }
}

addEventListener('pagehide', () => { pageHidden = true; pause(true); });
addEventListener('pageshow', event => { pageHidden = false; if (event.persisted) renderFiles(); });
