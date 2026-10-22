import { store, on } from './store.mjs';
import { icons } from './icons.mjs';
import { renderDocument, familiesIn, settleText, forgetFontMetrics, esc } from '/core/render.mjs';
import { isGenericFamily, INHERITED_TEXT_PROPS } from '/core/css.mjs';
import { initialPresentation, presentationSequence, presentationIndex, navigatePresentation, presentationSize, presentationScale, presentationBoard } from './presentation-model.mjs';
import { openPresentationShare, closePresentationShare, isSharingPresentation } from './presentation-share.mjs';

let active = null;
export const isPresenting = () => !!active;

export async function openPresentation() {
  if (active || !store.file || !store.activeFileId) return;
  const file = store.file, initial = initialPresentation(file, store.selection);
  const dialog = document.createElement('dialog');
  dialog.className = 'presentation';
  dialog.setAttribute('aria-label', 'Design presentation');
  dialog.innerHTML = `
    <header class="presentation-toolbar">
      <div class="presentation-toolbar-start">
        <button class="presentation-icon" data-action="sidebar" aria-label="Toggle screen list" title="Toggle screen list" aria-controls="presentation-screens" aria-expanded="true">${icons.sidebar}</button>
        <span class="presentation-label">Present</span><span class="presentation-file" title="${esc(file.name)}">${esc(file.name)}</span>
      </div>
      <div class="presentation-heading"><strong data-title></strong><span data-page></span></div>
      <div class="presentation-toolbar-end">
        <button class="presentation-share-button" data-action="share" title="Create or copy a presentation link" aria-label="Share presentation">${icons.link}<span>Share</span></button>
        <div class="presentation-modes" role="group" aria-label="Screen size">
          <button data-action="fit" aria-pressed="true" title="Fit screen (F)">Fit</button>
          <button data-action="actual" aria-pressed="false" title="Actual size (1)">100%</button>
        </div>
        <button class="presentation-icon" data-action="fullscreen" aria-label="Enter fullscreen" title="Enter fullscreen">${icons.fit}</button>
        <span class="presentation-divider"></span>
        <button class="presentation-icon" data-action="close" aria-label="Exit presentation" title="Exit presentation (Esc)">${icons.close}</button>
      </div>
    </header>
    <div class="presentation-body">
      <aside class="presentation-sidebar" id="presentation-screens" aria-label="Screens">
        <div class="presentation-scope">
          <div class="presentation-scope-heading"><label for="presentation-scope">Presentation set</label><span data-scope-count></span></div>
          <select id="presentation-scope" aria-label="Presentation set"><option value="page">This page</option><option value="all">All pages</option><option value="frames">Frames in board</option><option value="selected">Selected screens</option></select>
          <p data-scope-detail></p>
        </div>
        <div class="presentation-list-label"><span>Screens</span><span data-list-count></span></div>
        <nav class="presentation-list" aria-label="Choose a screen"></nav>
      </aside>
      <button class="presentation-sidebar-scrim" data-action="sidebar" aria-label="Close screen list" tabindex="-1"></button>
      <section class="presentation-stage" tabindex="0" aria-label="Presented design">
        <div class="presentation-surface"><div class="presentation-board"></div></div>
        <div class="presentation-loading" aria-hidden="true"><span></span><small>Preparing screen</small></div>
        <div class="presentation-empty" hidden><span>${icons.artboard}</span><strong>No screens in this set</strong><p>Choose another presentation set or make a board visible on the canvas.</p><button data-action="sidebar">Choose screens</button></div>
        <div class="presentation-status" role="status" aria-live="polite"></div>
      </section>
    </div>
    <footer class="presentation-footer">
      <span class="presentation-help" data-help>← → to navigate</span>
      <div class="presentation-navigation"><button class="presentation-icon presentation-previous" data-action="previous" aria-label="Previous screen" title="Previous screen (←)">${icons.arrowRight}</button><span class="presentation-count" role="status" aria-live="polite"></span><button class="presentation-icon" data-action="next" aria-label="Next screen" title="Next screen (→)">${icons.arrowRight}</button></div>
      <span class="presentation-help presentation-exit-hint">Esc to exit</span>
    </footer>`;
  const find = selector => dialog.querySelector(selector);
  const controller = new AbortController();
  const state = active = {
    ...initial, fileId: file.id, pageId: file.activePageId, revision: file.revision,
    dialog, controller, mode: 'fit', size: null, renderKey: '', renderVersion: 0,
    opener: document.activeElement, fullscreenBefore: document.fullscreenElement,
    fullscreenTarget: null, sidebarOpen: !matchMedia('(max-width: 760px)').matches,
    timers: new Set(), waitCancels: new Set(), loadCancel: null, fontAbort: null, frame: null, unsubscribe: null,
  };
  const listen = (target, name, handler, options = {}) => target.addEventListener(name, handler, { ...options, signal: controller.signal });
  const isCurrent = version => active === state && version === state.renderVersion;
  const setStatus = text => { if (active === state) find('.presentation-status').textContent = text; };
  const setLoading = loading => {
    if (active !== state) return;
    find('.presentation-stage').setAttribute('aria-busy', String(loading));
    dialog.classList.toggle('presentation-is-loading', loading);
  };
  const bounded = (promise, ms) => new Promise(resolve => {
    const finish = value => { clearTimeout(timer); state.timers.delete(timer); state.waitCancels.delete(cancel); resolve(value); };
    const cancel = () => finish(false);
    const timer = setTimeout(cancel, ms);
    state.timers.add(timer);
    state.waitCancels.add(cancel);
    promise.then(() => finish(true), cancel);
  });

  function layout() {
    if (active !== state || !state.size) return;
    const stage = find('.presentation-stage');
    const scale = presentationScale(state.size, { width: stage.clientWidth - 64, height: stage.clientHeight - 64 }, state.mode);
    const board = find('.presentation-board');
    board.style.width = `${state.size.width * scale}px`;
    board.style.height = `${state.size.height * scale}px`;
    if (state.frame) {
      state.frame.style.width = `${state.size.width}px`;
      state.frame.style.height = `${state.size.height}px`;
      state.frame.style.transform = `scale(${scale})`;
    }
    find('[data-help]').textContent = state.mode === 'actual' ? 'Scroll to explore   ·   Arrow keys to navigate' : 'Arrow keys to navigate';
  }

  function updateControls() {
    const current = state.sequence[state.index], count = state.sequence.length;
    const title = current?.board.name || 'Design presentation';
    const location = current ? `${current.pageName}${current.parentBoard ? ` / ${current.parentBoard.name}` : ''}` : file.name;
    find('[data-title]').textContent = title;
    find('[data-title]').title = title;
    find('[data-page]').textContent = location;
    find('[data-page]').title = location;
    find('.presentation-stage').setAttribute('aria-label', current ? `${current.board.name || 'Untitled board'} design` : 'Presented design');
    find('.presentation-count').textContent = count ? `${state.index + 1} / ${count}` : '0 / 0';
    find('[data-action="previous"]').disabled = state.index <= 0;
    find('[data-action="next"]').disabled = state.index < 0 || state.index >= count - 1;
    find('[data-action="fit"]').setAttribute('aria-pressed', String(state.mode === 'fit'));
    find('[data-action="actual"]').setAttribute('aria-pressed', String(state.mode === 'actual'));
    find('[data-action="sidebar"]').setAttribute('aria-expanded', String(state.sidebarOpen));
    dialog.classList.toggle('presentation-sidebar-hidden', !state.sidebarOpen);
    dialog.classList.toggle('presentation-actual', state.mode === 'actual');
    for (const button of find('.presentation-list').children) {
      if (Number(button.dataset.index) === state.index) button.setAttribute('aria-current', 'step');
      else button.removeAttribute('aria-current');
    }
    const currentButton = find('.presentation-list [aria-current]');
    if (state.sidebarOpen) currentButton?.scrollIntoView({ block: 'nearest' });
    find('.presentation-empty').hidden = !!count;
    find('.presentation-surface').hidden = !count;
  }

  function renderList() {
    const count = state.sequence.length;
    const scopeDetails = {
      page: 'Visible boards on the current page, in layer order.',
      all: 'Visible boards across every page in this file.',
      frames: 'Visible frames inside the current board.',
      selected: 'Only the screens selected when presentation began.',
    };
    find('[data-list-count]').textContent = count ? `${count}` : 'None';
    find('[data-scope-count]').textContent = `${count} screen${count === 1 ? '' : 's'}`;
    find('[data-scope-detail]').textContent = scopeDetails[state.scope] || '';
    find('.presentation-list').innerHTML = state.sequence.map((entry, index) => {
      const name = entry.board.name || 'Untitled board';
      return `<button class="presentation-screen" data-index="${index}" aria-label="Screen ${index + 1}: ${esc(name)}, ${esc(entry.pageName)}" title="${esc(name)}"><span class="presentation-screen-number">${String(index + 1).padStart(2, '0')}</span><span class="presentation-screen-name"><strong>${esc(name)}</strong><span title="${esc(entry.pageName)}">${esc(entry.pageName)}</span></span></button>`;
    }).join('');
    updateControls();
  }

  async function renderBoard() {
    const entry = state.sequence[state.index];
    const board = entry && presentationBoard(entry, INHERITED_TEXT_PROPS);
    const key = entry ? JSON.stringify([board, store.file.tokens, store.file.fonts]) : '';
    updateControls();
    if (key && key === state.renderKey) return;
    state.renderKey = key;
    const version = ++state.renderVersion;
    state.fontAbort?.abort();
    state.frameController?.abort();
    state.loadCancel?.(); state.loadCancel = null;
    [...state.waitCancels].forEach(cancel => cancel());
    state.frameObserver?.disconnect(); state.frameObserver = null;
    const previousFrame = state.frame;
    const previousSize = state.size;
    state.frame = null;
    if (!entry) {
      previousFrame?.remove();
      state.size = null;
      find('.presentation-board').replaceChildren();
      setLoading(false); setStatus(''); return;
    }
    const fileSnapshot = store.file;
    state.fontAbort = new AbortController();
    const abort = state.fontAbort;
    setLoading(true);
    setStatus('');
    const own = new Set((fileSnapshot.fonts || []).map(font => font.family.toLowerCase()));
    const families = [...familiesIn(board)].filter(family => !isGenericFamily(family) && !own.has(family.toLowerCase()));
    let fontCSS = '', fontWarning = false;
    if (families.length) {
      const timeout = setTimeout(() => abort.abort(), 12000);
      state.timers.add(timeout);
      try {
        const query = new URLSearchParams(); families.forEach(family => query.append('family', family));
        const response = await fetch(`/api/fonts.css?${query}`, { signal: abort.signal });
        if (!response.ok) throw Error('Fonts unavailable');
        fontCSS = await response.text();
      } catch { fontWarning = true; }
      finally { clearTimeout(timeout); state.timers.delete(timeout); }
    }
    if (!isCurrent(version)) return;
    const frame = document.createElement('iframe');
    state.frameController = new AbortController();
    frame.className = 'presentation-frame';
    frame.title = board.name || 'Presented board';
    frame.tabIndex = -1;
    frame.setAttribute('sandbox', 'allow-same-origin');
    frame.setAttribute('aria-hidden', 'true');
    state.frame = frame;
    state.size = presentationSize(board);
    layout();
    const loaded = new Promise(resolve => {
      const done = value => { frame.removeEventListener('load', ready); resolve(value); };
      const ready = () => done(true);
      state.loadCancel = () => done(false);
      frame.addEventListener('load', ready, { once: true });
    });
    // Only the shared renderer enters this isolated document; editor DOM and styles never do.
    frame.srcdoc = renderDocument(fileSnapshot, board, { fontCSS }).replace('</head>', '<style>html,body{overflow:hidden}</style></head>');
    find('.presentation-board').append(frame);
    const didLoad = await bounded(loaded.then(value => { if (!value) throw Error('Cancelled'); }), 15000);
    if (!isCurrent(version)) return;
    state.loadCancel?.(); state.loadCancel = null;
    if (!didLoad || !frame.contentDocument?.body) {
      frame.remove();
      state.frame = previousFrame?.isConnected ? previousFrame : find('.presentation-board .presentation-frame-ready:last-of-type');
      state.size = previousSize;
      layout();
      setLoading(false);
      setStatus('This screen could not load. Choose another screen to continue.');
      return;
    }
    const doc = frame.contentDocument;
    doc.body.inert = true;
    doc.body.offsetHeight;
    const fontsReady = await bounded(doc.fonts.ready, 12000);
    if (!isCurrent(version)) return;
    settleText(doc);
    const root = doc.querySelector('.sheet-root')?.firstElementChild;
    const measure = () => {
      if (!isCurrent(version) || !root) return;
      const rect = root.getBoundingClientRect();
      const size = presentationSize(board, { width: rect.width, height: rect.height });
      if (size.width !== state.size.width || size.height !== state.size.height) { state.size = size; layout(); }
    };
    if (root) {
      const rect = root.getBoundingClientRect();
      state.size = presentationSize(board, { width: rect.width, height: rect.height });
      layout();
      // Layout at the measured viewport before the final text alignment and size check.
      settleText(doc);
      const finalRect = root.getBoundingClientRect();
      state.size = presentationSize(board, { width: finalRect.width, height: finalRect.height });
      layout();
      state.frameObserver = new ResizeObserver(measure);
      state.frameObserver.observe(root);
    }
    // A delayed custom font can finish after the bounded initial wait.
    doc.fonts.addEventListener('loadingdone', event => {
      if (!isCurrent(version)) return;
      forgetFontMetrics(doc, new Set(event.fontfaces.map(face => face.family.replace(/^["']|["']$/g, '').toLowerCase())));
      settleText(doc);
      measure();
    }, { signal: state.frameController.signal });
    find('.presentation-stage').scrollTo(0, 0);
    setStatus(fontWarning || !fontsReady ? 'Some fonts could not load. Showing available fonts.' : '');
    frame.classList.add('presentation-frame-ready');
    for (const other of find('.presentation-board').querySelectorAll('.presentation-frame')) if (other !== frame) other.remove();
    setLoading(false);
  }

  function go(direction) {
    const next = navigatePresentation(state.index, state.sequence.length, direction);
    if (next === state.index) return;
    state.index = next;
    void renderBoard();
  }
  function setMode(mode) {
    state.mode = mode; updateControls(); layout();
    find('.presentation-stage').scrollTo(0, 0);
  }
  function fullscreenControls() {
    const button = find('[data-action="fullscreen"]');
    const ours = !!state.fullscreenTarget && document.fullscreenElement === state.fullscreenTarget;
    dialog.classList.toggle('presentation-fullscreen', !!document.fullscreenElement);
    button.setAttribute('aria-label', ours ? 'Exit fullscreen' : 'Enter fullscreen');
    button.title = ours ? 'Exit fullscreen' : 'Enter fullscreen';
    button.setAttribute('aria-pressed', String(ours));
    find('.presentation-exit-hint').textContent = ours ? 'Esc to leave fullscreen' : 'Esc to exit';
    layout();
  }
  async function toggleFullscreen() {
    try {
      if (state.fullscreenTarget && document.fullscreenElement === state.fullscreenTarget) await document.exitFullscreen();
      else if (state.fullscreenBefore) setStatus('The window is already fullscreen.');
      else if (document.documentElement.requestFullscreen && document.fullscreenEnabled) {
        const target = document.documentElement;
        await target.requestFullscreen();
        if (active !== state) { if (document.fullscreenElement === target) await document.exitFullscreen(); return; }
        state.fullscreenTarget = target;
        // Fullscreen moves its target to the top layer after the existing modal. Reopen the
        // modal there so Chromium/Electron paints the presentation above the fullscreen root.
        const focused = document.activeElement;
        dialog.close();
        dialog.showModal();
        if (focused?.isConnected && dialog.contains(focused)) focused.focus({ preventScroll: true });
      } else setStatus('Fullscreen is unavailable in this window.');
    } catch { setStatus('Fullscreen is unavailable in this window.'); }
    if (active === state) fullscreenControls();
  }
  function close() {
    if (active !== state) return;
    closePresentationShare();
    active = null;
    ++state.renderVersion;
    state.fontAbort?.abort(); state.loadCancel?.();
    state.frameController?.abort();
    [...state.waitCancels].forEach(cancel => cancel());
    state.timers.forEach(clearTimeout); state.timers.clear();
    controller.abort(); state.unsubscribe?.(); state.resizeObserver?.disconnect(); state.frameObserver?.disconnect();
    if (state.fullscreenTarget && document.fullscreenElement === state.fullscreenTarget) document.exitFullscreen().catch(() => {});
    if (dialog.open) dialog.close();
    dialog.remove();
    if (state.opener?.isConnected) state.opener.focus?.({ preventScroll: true });
  }

  // A close event is queued; a modal reopened for fullscreen must not end the session.
  listen(dialog, 'close', () => { if (!dialog.open) close(); });
  listen(dialog, 'cancel', event => { event.preventDefault(); close(); });
  listen(dialog, 'click', event => {
    const screen = event.target.closest('[data-index]');
    if (screen) {
      state.index = Number(screen.dataset.index);
      if (matchMedia('(max-width: 760px)').matches) state.sidebarOpen = false;
      void renderBoard(); return;
    }
    switch (event.target.closest('[data-action]')?.dataset.action) {
      case 'close': close(); break;
      case 'previous': go(-1); break;
      case 'next': go(1); break;
      case 'fit': setMode('fit'); break;
      case 'actual': setMode('actual'); break;
      case 'sidebar': state.sidebarOpen = !state.sidebarOpen; updateControls(); layout(); break;
      case 'fullscreen': void toggleFullscreen(); break;
      case 'share': openPresentationShare({ scope: state.scope, pageId: state.pageId, boardIds: state.boardIds, frameBoardId: state.frameBoardId }); break;
    }
  });
  find('#presentation-scope').value = state.scope;
  listen(find('#presentation-scope'), 'change', event => {
    const current = state.sequence[state.index], id = current?.id;
    state.scope = event.target.value;
    if (state.scope === 'frames') state.frameBoardId = current?.boardId || state.frameBoardId;
    state.sequence = presentationSequence(store.file, { scope: state.scope, pageId: state.pageId, boardIds: state.boardIds, frameBoardId: state.frameBoardId });
    state.index = presentationIndex(state.sequence, id);
    renderList(); void renderBoard();
  });
  listen(window, 'keydown', event => {
    if (isSharingPresentation() || document.querySelector('#dialog[open]')) return;
    // Capture precedes the editor's document/window shortcuts. Native controls keep their defaults.
    event.stopImmediatePropagation();
    if (event.key === 'Escape') { event.preventDefault(); close(); return; }
    const input = event.target.closest?.('input, textarea, select, [contenteditable="true"]');
    if (input) return;
    if (event.metaKey || event.ctrlKey || event.altKey) { if (event.key !== 'Tab') event.preventDefault(); return; }
    const directions = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1, Home: 'first', End: 'last' };
    if (event.key in directions) { event.preventDefault(); go(directions[event.key]); }
    else if (event.key.toLowerCase() === 'f') { event.preventDefault(); setMode('fit'); }
    else if (event.key === '1') { event.preventDefault(); setMode('actual'); }
  }, { capture: true });
  for (const name of ['cut', 'paste', 'copy']) listen(window, name, event => {
    if (isSharingPresentation() || document.querySelector('#dialog[open]')) return;
    event.stopImmediatePropagation(); event.preventDefault();
  }, { capture: true });
  for (const name of ['sheet:new-file', 'sheet:close-tab']) listen(window, name, event => { event.stopImmediatePropagation(); event.preventDefault(); close(); }, { capture: true });
  listen(document, 'fullscreenchange', fullscreenControls);
  state.unsubscribe = on(() => {
    const nextFile = store.file;
    if (!nextFile || nextFile.id !== state.fileId || store.activeFileId !== state.fileId || nextFile.activePageId !== state.pageId) { close(); return; }
    if (nextFile.revision === state.revision) return;
    state.revision = nextFile.revision;
    find('.presentation-file').textContent = nextFile.name;
    find('.presentation-file').title = nextFile.name;
    const id = state.sequence[state.index]?.id;
    state.sequence = presentationSequence(nextFile, { scope: state.scope, pageId: state.pageId, boardIds: state.boardIds, frameBoardId: state.frameBoardId });
    state.index = presentationIndex(state.sequence, id, state.index);
    renderList(); void renderBoard();
  });
  document.body.append(dialog);
  dialog.showModal();
  state.resizeObserver = new ResizeObserver(layout);
  state.resizeObserver.observe(find('.presentation-stage'));
  renderList(); fullscreenControls();
  find('.presentation-stage').focus({ preventScroll: true });
  await renderBoard();
}
