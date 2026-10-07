// The desktop strip reflects the published release feed, including failed checks.
// Installing replaces the running app in place and restarts it (see app/updater.mjs).
import { store, on } from './store.mjs';
import { icons } from './icons.mjs';
import { $, toast, fail } from './ui-kit.mjs';

const button = $('#strip-update');
let status = null, busy = false, restarting = false, initialized = false;
const native = () => document.documentElement.classList.contains('in-app');
const isAvailable = () => status?.status === 'available' && status.available;

function render() {
  const available = isAvailable();
  button.querySelector('.update-icon').innerHTML = available ? icons.download : icons.rotate;
  const label = restarting ? 'Restarting…' : available ? (busy ? 'Installing update…' : 'Install update') : 'Check for updates';
  button.querySelector('.update-label').textContent = label;
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-busy', String(busy || restarting));
  button.disabled = busy || restarting || !store.token;
  button.classList.toggle('available', !!available);
  button.title = status?.error?.message || (available
    ? `Install Sheet ${status.latestVersion} and restart`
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
    else if (manual) toast(status.available ? `Sheet ${status.latestVersion} is ready to install` : `Sheet ${status.currentVersion} is up to date`);
  } catch (error) {
    status = { status: 'error', error: { message: error.message } };
    if (manual) fail(error);
  } finally { busy = false; render(); }
}

async function install() {
  busy = true; render();
  try {
    const result = await (await request('/api/updates/install', 'POST')).json();
    restarting = true;
    toast(`Sheet ${result.version} is installed. Restarting…`);
  } catch (error) { fail(error); }
  finally { busy = false; render(); }
}

button.addEventListener('click', () => {
  if (busy || restarting || !native()) return;
  if (isAvailable()) install();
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
