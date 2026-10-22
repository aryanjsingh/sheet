// Small UI primitives: toast, menu, dialog, tooltip, and scrubbable number labels.
import { icons } from './icons.mjs';
import { placeMenu } from './viewport.mjs';

export const $ = (s, root = document) => root.querySelector(s);
export const $$ = (s, root = document) => [...root.querySelectorAll(s)];
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };

let toastTimer;
export function toast(message, { error = false, duration = 2600 } = {}) {
  const el = $('#toast');
  el.setAttribute('role', error ? 'alert' : 'status');
  el.setAttribute('aria-live', error ? 'assertive' : 'polite');
  el.setAttribute('aria-atomic', 'true');
  el.textContent = message;
  el.classList.toggle('error', error);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), duration);
}
export const fail = e => toast(e?.message || String(e), { error: true, duration: 4000 });

// ---- menus ----
let openMenu = null, menuAnchor = null, repositionMenu = null, menuObserver = null;
export function closeMenu({ restoreFocus = false } = {}) {
  const anchor = menuAnchor;
  menuObserver?.disconnect();
  openMenu?.remove();
  openMenu = menuAnchor = repositionMenu = menuObserver = null;
  if (restoreFocus && anchor?.isConnected) anchor.focus?.({ preventScroll: true });
}
/**
 * items: [{ label, shortcut, run, disabled, checked } | 'sep' | { heading }]
 * anchor: element or {x, y}
 */
export function menu(anchor, items, { className = '', search = false, align = 'start' } = {}) {
  closeMenu();
  const el = h(`<div class="menu ${className}" role="menu"></div>`);
  let filter = '';
  const render = () => {
    el.querySelectorAll('button, .sep, .menu-label').forEach(n => n.remove());
    const list = items.filter(i => typeof i === 'string' || i.heading || !filter || i.label.toLowerCase().includes(filter));
    for (const item of list) {
      if (item === 'sep') { el.append(h('<div class="sep"></div>')); continue; }
      if (item.heading) { el.append(h(`<div class="menu-label">${esc(item.heading)}</div>`)); continue; }
      const b = h(`<button type="button" role="${typeof item.checked === 'boolean' ? 'menuitemcheckbox' : 'menuitem'}" ${typeof item.checked === 'boolean' ? `aria-checked="${item.checked}"` : ''} ${item.disabled ? 'disabled' : ''}><span aria-hidden="true" style="width:14px;display:grid;place-items:center">${item.checked ? icons.check : ''}</span><span ${item.style ? `style="${esc(item.style)}"` : ''}>${esc(item.label)}</span>${item.shortcut ? `<span class="shortcut">${esc(item.shortcut)}</span>` : ''}</button>`);
      b.addEventListener('click', () => { closeMenu({ restoreFocus: true }); item.run?.(); });
      el.append(b);
    }
    if (openMenu === el) position();
  };
  if (search) {
    const input = h('<input class="menu-search" placeholder="Search…" aria-label="Search">');
    input.addEventListener('input', () => { filter = input.value.toLowerCase(); render(); search.onInput?.(input.value, (next) => { items = next; render(); }); });
    input.addEventListener('keydown', e => { if (e.key === 'Enter') el.querySelector('button:not(:disabled)')?.click(); });
    el.append(input);
    setTimeout(() => input.focus());
  }
  render();
  $('#menu-layer').append(el);
  function position() {
    if (!el.isConnected) return;
    const isElement = typeof anchor.getBoundingClientRect === 'function';
    if (isElement && (!anchor.isConnected || !anchor.getClientRects().length || getComputedStyle(anchor).visibility === 'hidden')) return closeMenu();
    const r = isElement ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, bottom: anchor.y, top: anchor.y };
    const p = placeMenu(r, { width: el.offsetWidth, height: el.offsetHeight }, { width: innerWidth, height: innerHeight }, align);
    Object.assign(el.style, { left: `${p.left}px`, top: `${p.top}px` });
    el.style.setProperty('--origin', p.origin);
  }
  openMenu = el;
  menuAnchor = anchor;
  repositionMenu = position;
  position();
  if (!el.isConnected) return el;
  menuObserver = new ResizeObserver(position);
  menuObserver.observe(el);
  if (anchor instanceof Element) menuObserver.observe(anchor);
  el.addEventListener('keydown', e => {
    const buttons = [...el.querySelectorAll('button:not(:disabled)')];
    const i = buttons.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); buttons[(i + 1) % buttons.length]?.focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); buttons[(i - 1 + buttons.length) % buttons.length]?.focus(); }
    if (e.key === 'Home' && e.target.tagName !== 'INPUT') { e.preventDefault(); buttons[0]?.focus(); }
    if (e.key === 'End' && e.target.tagName !== 'INPUT') { e.preventDefault(); buttons.at(-1)?.focus(); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu({ restoreFocus: true }); }
  });
  if (!search) setTimeout(() => el.querySelector('button:not(:disabled)')?.focus({ preventScroll: true }));
  return el;
}
addEventListener('pointerdown', e => { if (openMenu && !openMenu.contains(e.target)) closeMenu(); }, true);
addEventListener('blur', closeMenu);
addEventListener('resize', () => { repositionMenu?.(); hideTooltip(); });
addEventListener('scroll', e => { if (openMenu && !openMenu.contains(e.target)) repositionMenu?.(); hideTooltip(); }, true);

// ---- dialog ----
let dialogTrigger = null, dialogVersion = 0;
export function dialog({ title, body, actions = [], onOpen, wide = false }) {
  const d = $('#dialog');
  const version = ++dialogVersion;
  if (!d.open) dialogTrigger = document.activeElement;
  closeMenu();
  hideTooltip();
  d.style.width = wide ? 'min(760px, calc(100vw - 32px))' : '';
  d.setAttribute('aria-labelledby', 'dialog-title');
  d.innerHTML = `<div class="dialog-head"><h2 id="dialog-title">${esc(title)}</h2><button type="button" class="icon-button" data-close aria-label="Close dialog">${icons.close}</button></div><div class="dialog-body">${body}</div>${actions.length ? '<div class="dialog-foot"></div>' : ''}`;
  const foot = d.querySelector('.dialog-foot');
  for (const a of actions) {
    const b = h(`<button class="button ${a.primary ? 'primary' : ''} ${a.danger ? 'danger' : ''}">${esc(a.label)}</button>`);
    b.addEventListener('click', async () => {
      b.disabled = true;
      try { if (await a.run?.(d) !== false && version === dialogVersion) d.close(); } catch (e) { fail(e); } finally { b.disabled = false; }
    });
    foot.append(b);
  }
  d.querySelector('[data-close]').addEventListener('click', () => d.close());
  const outside = e => {
    const r = d.getBoundingClientRect();
    return e.target === d && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
  };
  let backdropPress = false;
  d.onpointerdown = e => { backdropPress = outside(e); };
  d.onclick = e => { if (backdropPress && outside(e)) d.close(); backdropPress = false; };
  d.onclose = () => {
    if (d.open) return;
    if (dialogTrigger?.isConnected) dialogTrigger.focus?.({ preventScroll: true });
    dialogTrigger = null;
  };
  d.onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey && e.target.tagName === 'INPUT') { e.preventDefault(); foot?.querySelector('.primary')?.click(); } };
  if (!d.open) d.showModal();
  onOpen?.(d);
  d.querySelector('input, textarea')?.focus();
  return d;
}

export async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied'); return true; }
  catch { toast('Clipboard blocked — select the text and copy it manually', { error: true }); return false; }
}

// ---- tooltips (first one delays, neighbours appear instantly) ----
let tipEl, tipTimer, warmUntil = 0;
function hideTooltip() {
  clearTimeout(tipTimer);
  if (tipEl) { tipEl.remove(); tipEl = null; warmUntil = Date.now() + 600; }
}
export function tooltip(target, label, shortcut) {
  target.setAttribute('aria-label', label);
  target.addEventListener('pointerenter', () => {
    clearTimeout(tipTimer);
    const show = () => {
      tipEl?.remove();
      tipEl = h(`<div class="tip">${esc(label)}${shortcut ? `<kbd>${esc(shortcut)}</kbd>` : ''}</div>`);
      document.body.append(tipEl);
      const r = target.getBoundingClientRect();
      const w = tipEl.offsetWidth, hgt = tipEl.offsetHeight;
      const dock = target.closest('#rail');
      const horizontal = dock && getComputedStyle(dock).flexDirection === 'row';
      const x = horizontal ? r.left + r.width / 2 - w / 2 : r.right + 8 + w <= innerWidth - 8 ? r.right + 8 : r.left - w - 8;
      const y = horizontal ? r.top - hgt - 14 : r.top + r.height / 2 - hgt / 2;
      Object.assign(tipEl.style, {
        left: `${Math.max(8, Math.min(x, innerWidth - w - 8))}px`,
        top: `${Math.max(8, Math.min(y, innerHeight - hgt - 8))}px`,
      });
    };
    Date.now() < warmUntil ? show() : (tipTimer = setTimeout(show, 450));
  });
  target.addEventListener('pointerleave', hideTooltip);
  target.addEventListener('pointerdown', hideTooltip);
}
addEventListener('blur', hideTooltip);

// Drag a field label horizontally to change its number (Shift = ×10).
export function scrubbable(label, input, commit) {
  label.addEventListener('pointerdown', e => {
    const start = parseFloat(input.value);
    if (!Number.isFinite(start)) return;
    e.preventDefault();
    label.setPointerCapture(e.pointerId);
    const unit = input.value.replace(/^-?[\d.]+/, '');
    const x0 = e.clientX;
    let last = start;
    const move = ev => { const step = ev.shiftKey ? 10 : 1; last = Math.round(start + (ev.clientX - x0) / 2 * step); input.value = `${last}${unit}`; commit(input.value, true); };
    const up = () => { label.removeEventListener('pointermove', move); label.removeEventListener('pointerup', up); if (last !== start) commit(input.value, false); };
    label.addEventListener('pointermove', move);
    label.addEventListener('pointerup', up);
  });
}
