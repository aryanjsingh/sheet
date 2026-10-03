// Team settings and the local-first sync status pill.
import { store, on } from './store.mjs';
import { $, esc, dialog, fail } from './ui-kit.mjs';

const colors = ['#F24822', '#0D99FF', '#FFC700', '#14AE5C', '#9747FF', '#FF24BD', '#FF8A00', '#00C2C7'];
async function request(url, body) {
  const res = await fetch(url, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${store.token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const result = await res.json();
  if (!res.ok) throw Error(result.error || res.statusText);
  return result;
}
export function renderTeam() {
  const state = store.team || { status: 'off', peers: [], pending: 0 };
  const pill = $('#connection');
  pill.className = `team-status ${state.status}`;
  pill.textContent = state.status === 'off' ? 'Local only' : state.status === 'connecting' ? 'Connecting…' : state.status === 'offline' ? 'Offline — saved on this Mac' : state.downloading ? `Downloading ${state.downloading.done} of ${state.downloading.total} files…` : state.pending ? `Syncing ${state.pending} changes…` : `Synced · ${state.peers.length + 1} online`;
  pill.title = state.error || `${pill.textContent} · Team settings`;
}
export async function openTeam() {
  try {
    const state = await request('/api/team'), config = state.config || {};
    let color = config.color || colors[0];
    const inline = async (d, action) => {
      const error = d.querySelector('[data-error]'); error.textContent = '';
      try { store.team = await action(); renderTeam(); return true; }
      catch (e) { error.textContent = e.message; return false; }
    };
    dialog({ title: 'Team', body: `<div class="team-form">
      <label>Server address<input type="url" name="server" placeholder="https://sheet.example" value="${esc(config.server || '')}" autocomplete="url"></label>
      <label>Team key<div class="team-key"><input name="teamKey" type="password" placeholder="${config.server ? 'Leave blank to keep current key' : 'Shared team key'}" autocomplete="off"><button type="button" class="button" data-show>Show</button></div></label>
      <label>Your name<input type="text" name="name" value="${esc(config.name || '')}" autocomplete="name" maxlength="100"></label>
      <div class="team-colors" role="group" aria-label="Your colour">${colors.map(c => `<button type="button" aria-label="${c}" aria-pressed="${c === color}" data-color="${c}" style="--swatch:${c}"></button>`).join('')}</div>
      <p class="team-error" data-error role="alert">${esc(state.error || '')}</p></div>`,
      actions: [
        { label: 'Cancel' },
        ...(state.config ? [{ label: 'Leave team', danger: true, run: d => inline(d, () => request('/api/team/leave', {})) }] : []),
        { label: state.config ? 'Save' : 'Join', primary: true, run: d => inline(d, () => request('/api/team', { server: d.querySelector('[name=server]').value.trim(), teamKey: d.querySelector('[name=teamKey]').value, name: d.querySelector('[name=name]').value, color })) },
      ],
      onOpen(d) {
        d.querySelector('[data-show]').onclick = e => { const key = d.querySelector('[name=teamKey]'); key.type = key.type === 'password' ? 'text' : 'password'; e.target.textContent = key.type === 'password' ? 'Show' : 'Hide'; };
        for (const b of d.querySelectorAll('[data-color]')) b.onclick = () => { color = b.dataset.color; for (const swatch of d.querySelectorAll('[data-color]')) swatch.setAttribute('aria-pressed', String(swatch === b)); };
      },
    });
  } catch (e) { fail(e); }
}
$('#connection').onclick = openTeam;
document.addEventListener('sheet:team', openTeam);
on(renderTeam);
renderTeam();
