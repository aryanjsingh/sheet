// The desktop strip reflects the published release feed, including failed checks.
import { store, on } from './store.mjs';
import { icons } from './icons.mjs';
import { $, toast, fail } from './ui-kit.mjs';

const button = $('#strip-update');
let status = null, busy = false, initialized = false;
const native = () => document.documentElement.classList.contains('in-app');

function render() {
  const available = status?.status === 'available' && status.available;
  button.querySelector('.update-icon').innerHTML = available ? icons.download : icons.rotate;
  const label = available ? 'Download update' : 'Check for updates';
  button.querySelector('.update-label').textContent = label;
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-busy', String(busy));
  button.disabled = busy || !store.token;
  button.classList.toggle('available', !!available);
  button.title = status?.error?.message || (available
    ? `Download Sheet ${status.latestVersion}`
    : status?.status === 'current' ? `Sheet ${status.currentVersion} is up to date — check again` : label);
}

async function request(url, method = 'GET') {
  const response = await fetch(url, { method, headers: { Authorization: `Bearer ${store.token}` } });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw Error(data.error || 'The update request could not be completed.');
  }
  return response;
}

async function check(manual = false) {
  busy = true; render();
  try {
    status = await (await request(manual ? '/api/updates/check' : '/api/updates', manual ? 'POST' : 'GET')).json();
    if (status.error) { if (manual) throw Error(status.error.message); }
    else if (manual) toast(status.available ? `Sheet ${status.latestVersion} is ready to download` : `Sheet ${status.currentVersion} is up to date`);
  } catch (error) {
    status = { status: 'error', error: { message: error.message } };
    if (manual) fail(error);
  } finally { busy = false; render(); }
}

async function download() {
  busy = true; render();
  try {
    const response = await request('/api/updates/download', 'POST');
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] || status.asset.name;
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    toast('Update download started');
  } catch (error) { fail(error); }
  finally { busy = false; render(); }
}

button.addEventListener('click', () => {
  if (busy || !native()) return;
  if (status?.status === 'available' && status.available) download();
  else check(true);
});
function initialize() {
  if (initialized || !store.token || !native()) return;
  initialized = true;
  nativeObserver.disconnect();
  check();
}
// Electron may add the class after bootstrap, once did-finish-load fires.
const nativeObserver = new MutationObserver(initialize);
nativeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
on(initialize);
render();
initialize();
