// Presence stays in world coordinates; only the small overlay moves each frame.
import { store, on, onPresence, post, ui } from './store.mjs';
import { view, centerOn } from './canvas.mjs';
import { $, h } from './ui-kit.mjs';

const canvas = $('#canvas'), avatars = $('#team-presence');
const overlay = canvas.appendChild(h('<div id="cursors" aria-hidden="true"></div>'));
const points = new Map();
let frame = 0, previous = 0, scope = null, pending = null, sendTimer = null, lastSent = -Infinity;
const enabled = () => store.team.status !== 'off';
const samePage = p => p.fileId === store.file?.id && p.pageId === store.file?.activePageId;

function ink(color) {
  const hex = /^#([\da-f]{6})$/i.exec(color || '')?.[1];
  if (!hex) return '#fff';
  const rgb = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722 > 0.45 ? '#191919' : '#fff';
}
function send() {
  sendTimer = null;
  if (!pending || !enabled()) { pending = null; return; }
  const body = pending;
  pending = null;
  lastSent = performance.now();
  post('/api/presence', body).catch(() => {});
}
function queue(position, location = scope) {
  if (!enabled() || !location) return;
  pending = { ...location, ...position };
  if (sendTimer === null) {
    const delay = Math.max(0, 33 - (performance.now() - lastSent));
    if (!delay) send(); else sendTimer = setTimeout(send, delay);
  }
}
const hide = () => queue({ x: null, y: null });
canvas.addEventListener('pointermove', e => {
  if (!enabled() || !store.file) return;
  const r = canvas.getBoundingClientRect(), v = view();
  queue({ x: (e.clientX - r.left - v.x) / v.zoom, y: (e.clientY - r.top - v.y) / v.zoom });
});
canvas.addEventListener('pointerleave', hide);
window.addEventListener('blur', hide);

function remove(p) { p.el?.remove(); p.el = null; }
function visible(p) {
  const peer = store.team.peers.find(peer => peer.deviceId === p.deviceId);
  return enabled() && samePage(p) && peer?.online && samePage(peer) && Number.isFinite(p.x) && Number.isFinite(p.y);
}
function tick(now) {
  frame = 0;
  const dt = previous ? now - previous : 16;
  previous = now;
  const v = view(), ease = 1 - Math.exp(-dt / 80);
  for (const p of points.values()) {
    const age = now - p.updated;
    if (!visible(p) || age >= 20300) { remove(p); continue; }
    if (!p.el) {
      p.el = h('<div class="peer-cursor"><svg width="16" height="20" viewBox="0 0 16 20"><path d="M1 1 L1 16 L5 12 L8 19 L11 17.5 L8 11 L14 11 Z" stroke="white" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="cursor-name"></span></div>');
      p.sx = p.x; p.sy = p.y;
      overlay.append(p.el);
    }
    p.sx += (p.x - p.sx) * ease;
    p.sy += (p.y - p.sy) * ease;
    p.el.style.transform = `translate(${v.x + p.sx * v.zoom}px, ${v.y + p.sy * v.zoom}px)`;
    p.el.style.opacity = String(Math.max(0, Math.min(1, (20300 - age) / 300)));
    const peer = store.team.peers.find(peer => peer.deviceId === p.deviceId);
    const color = peer.color || p.color;
    p.el.querySelector('path').style.fill = color;
    const label = p.el.querySelector('.cursor-name');
    label.textContent = peer.name || p.name;
    label.style.backgroundColor = color;
    label.style.color = ink(color);
  }
  if ([...points.values()].some(p => p.el)) frame = requestAnimationFrame(tick);
  else previous = 0;
}
function refresh() {
  for (const p of points.values()) if (!visible(p)) remove(p);
  if (!frame && [...points.values()].some(p => visible(p) && performance.now() - p.updated < 20300)) frame = requestAnimationFrame(tick);
  if (frame && ![...points.values()].some(p => visible(p) && performance.now() - p.updated < 20300)) { cancelAnimationFrame(frame); frame = 0; previous = 0; }
}
function renderAvatars() {
  avatars.replaceChildren();
  if (!enabled() || !store.file) return;
  for (const peer of store.team.peers.filter(p => p.online && p.fileId === store.file.id)) {
    const b = h('<button class="avatar peer-avatar" type="button"></button>');
    b.dataset.deviceId = peer.deviceId;
    b.textContent = (peer.name || '?').trim().split(/\s+/).slice(0, 2).map(n => n[0]).join('').toUpperCase();
    b.style.backgroundColor = peer.color;
    b.style.color = ink(peer.color);
    const pg = store.file.pages.find(p => p.id === peer.pageId);
    b.title = `${peer.name}${peer.pageId !== store.file.activePageId ? ` — ${pg?.name || 'Another page'}` : ''}`;
    b.setAttribute('aria-label', b.title);
    b.addEventListener('click', async () => {
      const fileId = store.file.id;
      if (peer.pageId !== store.file.activePageId) {
        if (!pg) return;
        await ui('set_active_page', { pageId: peer.pageId }).catch(() => {});
      }
      const p = points.get(peer.deviceId);
      if (store.file.id === fileId && p && samePage(p) && visible(p) && performance.now() - p.updated < 20000) centerOn(p.x, p.y);
    });
    avatars.append(b);
  }
}
onPresence(data => {
  if (!enabled()) return;
  const old = points.get(data.deviceId);
  if (old && (old.fileId !== data.fileId || old.pageId !== data.pageId)) remove(old);
  const p = Object.assign(old || {}, data, { updated: performance.now() });
  points.set(data.deviceId, p);
  refresh();
});
on(reason => {
  const next = store.file ? { fileId: store.file.id, pageId: store.file.activePageId } : null;
  const changed = next?.fileId !== scope?.fileId || next?.pageId !== scope?.pageId;
  if (scope && changed) {
    hide();
    // Flush the old scope before the latest-position queue switches places.
    clearTimeout(sendTimer); send();
  }
  scope = next;
  if (changed && scope) queue({ x: null, y: null });
  if (!enabled()) { clearTimeout(sendTimer); sendTimer = null; pending = null; points.forEach(remove); points.clear(); }
  if (reason === 'team') {
    for (const [id, p] of points) {
      const peer = store.team.peers.find(peer => peer.deviceId === id);
      if (!peer?.online || peer.fileId !== p.fileId || peer.pageId !== p.pageId) { remove(p); points.delete(id); }
    }
  }
  refresh();
  if (['team', 'remote', 'state'].includes(reason)) renderAvatars();
});
