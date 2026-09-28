// Small UI primitives: toast, menu, dialog, tooltip, and scrubbable number labels.
import { icons } from './icons.mjs';

export const $ = (s, root = document) => root.querySelector(s);
export const $$ = (s, root = document) => [...root.querySelectorAll(s)];
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };

let toastTimer;
export function toast(message, { error = false, duration = 2600 } = {}) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('error', error);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), duration);
}
export const fail = e => toast(e?.message || String(e), { error: true, duration: 4000 });

// ---- menus ----
let openMenu = null;
export function closeMenu() { openMenu?.remove(); openMenu = null; }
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
      const b = h(`<button role="menuitem" ${item.disabled ? 'disabled' : ''}><span style="width:14px;display:grid;place-items:center">${item.checked ? icons.check : ''}</span><span ${item.style ? `style="${esc(item.style)}"` : ''}>${esc(item.label)}</span>${item.shortcut ? `<span class="shortcut">${esc(item.shortcut)}</span>` : ''}</button>`);
      b.addEventListener('click', () => { closeMenu(); item.run?.(); });
      el.append(b);
    }
  };
  if (search) {
    const input = h('<input class="menu-search" placeholder="Search…" aria-label="Search">');
    input.addEventListener('input', () => { filter = input.value.toLowerCase(); render(); search.onInput?.(input.value, (next) => { items = next; render(); }); });
    input.addEventListener('keydown', e => { if (e.key === 'Enter') el.querySelector('button:not(:disabled)')?.click(); if (e.key === 'Escape') closeMenu(); });
    el.append(input);
    setTimeout(() => input.focus());
  }
  render();
  $('#menu-layer').append(el);
  const r = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, bottom: anchor.y, top: anchor.y };
  const w = el.offsetWidth, hgt = el.offsetHeight;
  let x = align === 'end' ? r.right - w : r.left, y = r.bottom + 4;
  if (y + hgt > innerHeight - 8) { y = Math.max(8, r.top - hgt - 4); el.style.setProperty('--origin', 'bottom left'); }
  x = Math.max(8, Math.min(x, innerWidth - w - 8));
  Object.assign(el.style, { left: `${x}px`, top: `${y}px` });
  openMenu = el;
  el.addEventListener('keydown', e => {
    const buttons = [...el.querySelectorAll('button:not(:disabled)')];
    const i = buttons.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); buttons[(i + 1) % buttons.length]?.focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); buttons[(i - 1 + buttons.length) % buttons.length]?.focus(); }
    if (e.key === 'Escape') closeMenu();
  });
  if (!search) setTimeout(() => el.querySelector('button:not(:disabled)')?.focus({ preventScroll: true }));
  return el;
}
addEventListener('pointerdown', e => { if (openMenu && !openMenu.contains(e.target)) closeMenu(); }, true);
addEventListener('blur', closeMenu);

// ---- dialog ----
export function dialog({ title, body, actions = [], onOpen, wide = false }) {
  const d = $('#dialog');
  d.style.width = wide ? 'min(760px, calc(100vw - 32px))' : '';
  d.innerHTML = `<div class="dialog-head"><h2>${esc(title)}</h2><button class="icon-button" data-close aria-label="Close">${icons.close}</button></div><div class="dialog-body">${body}</div>${actions.length ? '<div class="dialog-foot"></div>' : ''}`;
  const foot = d.querySelector('.dialog-foot');
  for (const a of actions) {
    const b = h(`<button class="button ${a.primary ? 'primary' : ''} ${a.danger ? 'danger' : ''}">${esc(a.label)}</button>`);
    b.addEventListener('click', async () => {
      b.disabled = true;
      try { if (await a.run?.(d) !== false) d.close(); } catch (e) { fail(e); } finally { b.disabled = false; }
    });
    foot.append(b);
  }
  d.querySelector('[data-close]').addEventListener('click', () => d.close());
  d.onclick = e => { if (e.target === d) d.close(); };
  d.onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey && e.target.tagName === 'INPUT') { e.preventDefault(); foot?.querySelector('.primary')?.click(); } };
  if (!d.open) d.showModal();
  onOpen?.(d);
  d.querySelector('input, textarea')?.focus();
  return d;
}

export async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied'); }
  catch { toast('Clipboard blocked — select the text and copy it manually', { error: true }); }
}

// ---- tooltips (first one delays, neighbours appear instantly) ----
let tipEl, tipTimer, warmUntil = 0;
export function tooltip(target, label, shortcut) {
  target.setAttribute('aria-label', label);
  target.addEventListener('pointerenter', () => {
    clearTimeout(tipTimer);
    const show = () => {
      tipEl?.remove();
      tipEl = h(`<div class="tip">${esc(label)}${shortcut ? `<kbd>${esc(shortcut)}</kbd>` : ''}</div>`);
      document.body.append(tipEl);
      const r = target.getBoundingClientRect();
      // Tools in the bottom dock get their tip above; everything else to the right.
      if (target.closest('#rail')) Object.assign(tipEl.style, { left: `${r.left + r.width / 2 - tipEl.offsetWidth / 2}px`, top: `${r.top - tipEl.offsetHeight - 10}px` });
      else Object.assign(tipEl.style, { left: `${r.right + 8}px`, top: `${r.top + r.height / 2 - tipEl.offsetHeight / 2}px` });
    };
    Date.now() < warmUntil ? show() : (tipTimer = setTimeout(show, 450));
  });
  target.addEventListener('pointerleave', () => { clearTimeout(tipTimer); if (tipEl) { tipEl.remove(); tipEl = null; warmUntil = Date.now() + 600; } });
  target.addEventListener('pointerdown', () => { clearTimeout(tipTimer); tipEl?.remove(); tipEl = null; });
}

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
