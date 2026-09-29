// Hover to highlight, click to copy. ↑ picks the parent, ↓ goes back down, Esc cancels.
(() => {
  if (document.getElementById('__sheet-picker')) return;
  const ACCENT = '#0C8CE9';
  const host = document.createElement('div');
  host.id = '__sheet-picker';
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>
    .box{position:fixed;border:2px solid ${ACCENT};background:rgba(12,140,233,.08);border-radius:2px;transition:all 60ms ease-out}
    .tag{position:fixed;padding:3px 7px;border-radius:5px;background:${ACCENT};color:#fff;font:600 11px/15px ui-sans-serif,system-ui,sans-serif;white-space:nowrap}
    .bar{position:fixed;left:50%;bottom:20px;transform:translateX(-50%);padding:9px 14px;border-radius:10px;background:#1E1E1E;color:#FFFFFF;font:500 12px/16px ui-sans-serif,system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.35)}
    .bar b{color:#fff} kbd{font:inherit;padding:1px 5px;border-radius:4px;background:#444444;color:#fff}
  </style><div class="box" hidden></div><div class="tag" hidden></div><div class="bar">Click to copy for <b>Sheet</b> · <kbd>↑</kbd> parent · <kbd>Esc</kbd> cancel</div>`;
  document.documentElement.append(host);
  const box = root.querySelector('.box'), tag = root.querySelector('.tag'), bar = root.querySelector('.bar');
  let current = null; const trail = [];

  function show(el) {
    current = el;
    const r = el.getBoundingClientRect();
    Object.assign(box.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    box.hidden = tag.hidden = false;
    tag.textContent = `${el.localName}${el.classList[0] ? '.' + el.classList[0] : ''}  ${Math.round(r.width)} × ${Math.round(r.height)}`;
    Object.assign(tag.style, { left: `${Math.max(4, r.left)}px`, top: `${r.top > 26 ? r.top - 24 : r.bottom + 4}px` });
  }
  const over = e => { const el = e.composedPath()[0]; if (el instanceof Element && el !== host) { trail.length = 0; show(el); } };
  function done(message) {
    removeEventListener('mouseover', over, true); removeEventListener('click', click, true); removeEventListener('keydown', key, true);
    box.hidden = tag.hidden = true;
    if (!message) return host.remove();
    bar.textContent = message;
    setTimeout(() => host.remove(), 2200);
  }
  function click(e) {
    e.preventDefault(); e.stopPropagation();
    if (!current) return;
    const el = current;
    host.style.display = 'none';
    // Start the clipboard write inside the click so the browser allows it; the HTML follows when ready.
    const result = window.__sheetCapture.element(el);
    const blob = type => result.then(r => new Blob([r.html], { type }));
    navigator.clipboard.write([new ClipboardItem({ 'text/html': blob('text/html'), 'text/plain': blob('text/plain') })])
      .then(() => result).then(r => { host.style.display = ''; done(`Copied ${Math.round(r.width)} × ${Math.round(r.height)} — paste it in Sheet with ⌘V`); })
      .catch(err => { host.style.display = ''; done(`Couldn't copy: ${err.message}`); });
  }
  function key(e) {
    if (e.key === 'Escape') { e.preventDefault(); done(); }
    else if (e.key === 'ArrowUp' && current?.parentElement && current.parentElement !== document.documentElement) { e.preventDefault(); trail.push(current); show(current.parentElement); }
    else if (e.key === 'ArrowDown' && trail.length) { e.preventDefault(); show(trail.pop()); }
    else if (e.key === 'Enter' && current) { e.preventDefault(); click(e); }
  }
  addEventListener('mouseover', over, true);
  addEventListener('click', click, true);
  addEventListener('keydown', key, true);
})();
