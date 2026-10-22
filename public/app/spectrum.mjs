// Modified native JavaScript adaptation of Spectrum UI's Command Search and Tree Nav.
// Sources: https://ui.spectrumhq.in/r/command-search.json and /r/tree-nav.json.
// Apache-2.0; see third-party/spectrum-ui/NOTICE and docs/spectrum-ui.md.
// Keeps Sheet's existing actions, document model, and renderer as the source of truth.
import { store, on, ui, select, page } from './store.mjs';
import { $, h, esc, fail } from './ui-kit.mjs';
import { icons, layerIcon } from './icons.mjs';
import { zoomToFit } from './canvas.mjs';

const searchIcon = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="6.8" cy="6.8" r="4.3"/><path d="m10 10 3.5 3.5"/></svg>';

export function setupSpectrum(actions) {
  // Appearance is fixed, independent of saved preferences and other windows.
  document.documentElement.dataset.theme = 'dark';
  document.documentElement.style.colorScheme = 'dark';
  try { Promise.resolve(window.sheetDesktop?.setTheme?.('dark')).catch(() => {}); } catch {}

  const shell = $('#app');
  for (const [id, className, icon] of [['sidebar-toggle', 'nav-open', icons.sidebar], ['inspector-toggle', 'inspector-open', icons.tune]]) {
    const button = $('#' + id);
    button.innerHTML = icon;
    button.addEventListener('click', () => {
      const open = shell.classList.toggle(className);
      if (open) shell.classList.remove('ui-hidden');
      button.setAttribute('aria-expanded', String(open));
    });
  }
  // Preserve visible keyboard focus when a narrow panel is dismissed.
  $('#canvas').addEventListener('pointerdown', () => {
    shell.classList.remove('nav-open', 'inspector-open');
    $('#sidebar-toggle').setAttribute('aria-expanded', 'false');
    $('#inspector-toggle').setAttribute('aria-expanded', 'false');
  });
  on(() => {
    const disabled = !store.activeFileId;
    $('#sidebar-toggle').disabled = disabled;
    $('#inspector-toggle').disabled = disabled;
  });

  const trigger = $('#command-button');
  $('.command-icon', trigger).innerHTML = searchIcon;
  const mod = /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl';
  $('kbd', trigger).textContent = `${mod} K`;
  trigger.title = `Search commands  ${mod}K`;
  trigger.setAttribute('aria-haspopup', 'dialog');
  const palette = h(`<dialog id="command-dialog" aria-label="Search commands and files">
    <div class="command-search">${searchIcon}<input id="command-input" type="text" role="combobox" aria-label="Search commands, files, and layers" aria-autocomplete="list" aria-controls="command-results" aria-expanded="true" autocomplete="off" spellcheck="false" placeholder="Search commands, files, and layers…"><button aria-label="Close search"><kbd>esc</kbd></button></div>
    <div id="command-results" role="listbox" aria-label="Search results"></div>
    <div class="command-footer"><span><kbd>↑</kbd><kbd>↓</kbd> to navigate <kbd>↵</kbd> to open</span><span>Sheet commands</span></div>
  </dialog>`);
  document.body.append(palette);
  const input = $('#command-input', palette), results = $('#command-results', palette);
  let matches = [], selected = 0, previousFocus;
  const close = () => palette.close();
  $('.command-search button', palette).addEventListener('click', close);
  palette.addEventListener('close', () => {
    trigger.setAttribute('aria-expanded', 'false');
    if (previousFocus?.isConnected && !previousFocus.closest('[inert]')) previousFocus.focus({ preventScroll: true });
  });
  palette.addEventListener('click', event => {
    if (event.target !== palette) return;
    const r = palette.getBoundingClientRect();
    if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) close();
  });
  function candidates(query) {
    const items = [
      { group: 'Workspace', label: 'Go to Dashboard', icon: icons.grid, run: () => ui('show_files') },
      { group: 'Workspace', label: 'Create a new file', icon: icons.plus, key: `${mod} T`, run: () => ui('create_file', { name: 'Untitled' }) },
      { group: 'Workspace', label: 'Keyboard shortcuts', icon: icons.code, key: '?', run: actions.shortcuts },
      { group: 'Workspace', label: 'Connect your AI agent', icon: icons.agent, run: actions.connect },
    ];
    if (store.activeFileId) items.push(
      { group: 'Canvas', label: 'Create an artboard', icon: icons.artboard, key: 'F', run: actions.artboard },
      { group: 'Canvas', label: 'Insert image', icon: icons.image, key: `⇧ ${mod} K`, run: actions.image },
      { group: 'Canvas', label: 'Insert HTML or SVG', icon: icons.code, run: actions.html },
      { group: 'Canvas', label: 'Zoom to fit', icon: icons.fit, key: '⇧ 1', run: () => zoomToFit() },
      { group: 'Canvas', label: 'Present boards', icon: icons.play, key: `${mod} ↵`, run: actions.present },
      { group: 'Canvas', label: 'Export design', icon: icons.download, run: actions.export },
      { group: 'Canvas', label: 'Show code', icon: icons.code, run: () => $('#code-button').click() },
      ...(store.history.undo ? [{ group: 'Canvas', label: 'Undo', icon: icons.undo, key: `${mod} Z`, run: actions.undo }] : []),
      ...(store.history.redo ? [{ group: 'Canvas', label: 'Redo', icon: icons.rotate, key: `⇧ ${mod} Z`, run: actions.redo }] : []),
    );
    items.push(...store.files.map(file => ({ group: 'Files', label: file.name, icon: icons.page, run: () => ui('open_file', { fileId: file.id }) })));
    if (query && store.activeFileId) {
      const visit = nodes => {
        for (const node of nodes) {
          if (items.length > store.files.length + 90) break;
          if ((node.name || '').toLocaleLowerCase().includes(query)) items.push({ group: 'Layers', label: node.name, icon: layerIcon(node), run: () => { select([node.id]); zoomToFit([node.id]); } });
          if (node.children?.length) visit(node.children);
        }
      };
      visit(page()?.children || []);
    }
    return items.filter(item => `${item.label} ${item.group}`.toLocaleLowerCase().includes(query)).slice(0, 70);
  }
  function setSelected(index, scroll = true) {
    selected = index;
    for (const [i, row] of [...results.querySelectorAll('.command-result')].entries()) row.setAttribute('aria-selected', String(i === selected));
    const current = results.querySelector(`[data-index="${selected}"]`);
    if (current) {
      input.setAttribute('aria-activedescendant', current.id);
      if (scroll) current.scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
  }
  function run(index) {
    const action = matches[index];
    if (!action) return;
    close();
    // Let the native dialog finish restoring focus before an action opens another dialog.
    requestAnimationFrame(() => { Promise.resolve().then(action.run).catch(fail); });
  }
  function render() {
    matches = candidates(input.value.trim().toLocaleLowerCase());
    results.replaceChildren();
    let group;
    for (const [index, item] of matches.entries()) {
      if (group !== item.group) { group = item.group; results.append(h(`<div class="command-group" role="presentation">${esc(group)}</div>`)); }
      const row = h(`<button class="command-result" id="command-result-${index}" role="option" aria-selected="false" tabindex="-1" data-index="${index}">${item.icon || icons.page}<span>${esc(item.label)}</span>${item.key ? `<kbd>${esc(item.key)}</kbd>` : ''}</button>`);
      row.addEventListener('pointermove', () => setSelected(index, false));
      row.addEventListener('click', () => run(index));
      results.append(row);
    }
    if (!matches.length) results.append(h('<div class="command-empty" role="status">No results. Try a file name or a command.</div>'));
    setSelected(0, false);
    results.scrollTop = 0;
  }
  input.addEventListener('input', render);
  function open() {
    if (document.querySelector('dialog[open], #presentation:not([hidden])')) return;
    previousFocus = document.activeElement;
    input.value = '';
    render();
    palette.showModal();
    trigger.setAttribute('aria-expanded', 'true');
    input.focus();
  }
  trigger.addEventListener('click', open);
  addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'k') {
      if (!palette.open && document.querySelector('dialog[open]')) return;
      event.preventDefault(); event.stopImmediatePropagation();
      palette.open ? close() : open();
      return;
    }
    if (!palette.open || event.isComposing || !['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(event.key)) return;
    if (event.key !== 'Escape' && event.target !== input && !results.contains(event.target)) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (event.key === 'Escape') close();
    else if (event.key === 'Enter') run(selected);
    else if (matches.length) setSelected((selected + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
  }, true);
}
