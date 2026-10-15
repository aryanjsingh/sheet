import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';

const source = (await fs.readFile(new URL('../public/app/updates.mjs', import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
const markup = await fs.readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const current = { status: 'current', currentVersion: '1.1.2', latestVersion: '1.1.2', available: false, error: null };
const available = { status: 'available', currentVersion: '1.1.2', latestVersion: '1.2.0', available: true, asset: { name: 'Sheet-1.2.0-mac-arm64.zip', size: 4 }, error: null };
const json = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });

function editor(responses, { native = true } = {}) {
  const { document, MutationObserver } = parseHTML(markup);
  if (native) document.documentElement.classList.add('in-app');
  const button = document.querySelector('#strip-update');
  const store = { token: null }, requests = [], messages = [], failures = [], saves = [], objectURLs = [], revoked = [], timers = [];
  let change;
  document.addEventListener('click', event => {
    if (event.target.tagName === 'A') saves.push({ href: event.target.href, filename: event.target.download });
  });
  vm.runInNewContext(source, {
    document, MutationObserver, store, on: callback => { change = callback; }, $: selector => document.querySelector(selector),
    icons: { rotate: '<svg data-icon="rotate"></svg>', check: '<svg data-icon="check"></svg>', download: '<svg data-icon="download"></svg>' },
    toast: message => messages.push(message), fail: error => failures.push(error.message),
    fetch: async (url, options) => {
      requests.push({ url, method: options.method, authorization: options.headers.Authorization });
      const response = responses.shift();
      if (!response) throw Error('Unexpected request');
      return typeof response === 'function' ? response() : response;
    },
    URL: {
      createObjectURL: blob => { const url = `blob:test-${objectURLs.length}`; objectURLs.push({ blob, url }); return url; },
      revokeObjectURL: url => revoked.push(url),
    },
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); },
  });
  const idle = async () => {
    for (let i = 0; i < 20; i++) {
      await new Promise(resolve => setImmediate(resolve));
      if (button.getAttribute('aria-busy') === 'false' || button.textContent.includes('Restarting')) return;
    }
    assert.fail('Update control did not finish its request');
  };
  return { document, button, requests, messages, failures, saves, objectURLs, revoked, timers, change: () => change('state'), idle,
    ready: async () => { store.token = 'local-token'; change('state'); await idle(); },
    enterNative: async () => { document.documentElement.classList.add('in-app'); await new Promise(resolve => setImmediate(resolve)); await idle(); },
    click: async () => { button.click(); await idle(); },
    label: () => button.querySelector('.update-label').textContent,
  };
}

test('browser bootstrap never checks the desktop update feed', async () => {
  const e = editor([], { native: false });
  await e.ready();
  e.change(); e.change();
  await e.click();
  e.document.documentElement.classList.add('unrelated-class');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(e.requests.length, 0);
});

test('a deferred native class starts exactly one check after bootstrap', async () => {
  const e = editor([json(current)], { native: false });
  await e.ready();
  assert.equal(e.requests.length, 0);
  await e.enterNative();
  assert.equal(e.requests.length, 1);
  e.change(); e.change();
  e.document.documentElement.classList.add('mac-window-controls');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(e.requests.length, 1);
  assert.match(e.button.title, /1\.1\.2 is up to date/);
});

test('the permanent update control checks once after bootstrap and manually checks again', async () => {
  const e = editor([json(current), json(current)]);
  assert.equal(e.label(), 'Check for updates');
  assert.equal(e.button.disabled, true);
  e.change();
  assert.equal(e.requests.length, 0, 'no request is sent without a token');
  await e.ready();
  assert.equal(e.button.disabled, false);
  assert.equal(e.label(), 'Check for updates');
  assert.equal(e.button.getAttribute('aria-label'), 'Check for updates');
  assert.match(e.button.title, /1\.1\.2 is up to date/);
  assert.equal(e.messages.length, 0, 'automatic checks stay quiet');
  e.change(); e.change();
  assert.equal(e.requests.length, 1, 'state updates do not repeat the initial check');
  await e.click();
  assert.deepEqual(e.requests, [
    { url: '/api/updates', method: 'GET', authorization: 'Bearer local-token' },
    { url: '/api/updates/check', method: 'POST', authorization: 'Bearer local-token' },
  ]);
  assert.equal(e.messages.at(-1), 'Sheet 1.1.2 is up to date');
  assert.equal(e.failures.length, 0);
});

test('a manual check shows its progress and answer on the button, then returns to normal', async () => {
  let resolve;
  const e = editor([json(current), () => new Promise(done => { resolve = done; }), json(current)]);
  await e.ready();
  e.button.click();
  assert.equal(e.label(), 'Checking for updates…');
  assert.equal(e.button.getAttribute('aria-busy'), 'true');
  resolve(json(current)); await e.idle();
  assert.equal(e.label(), 'Up to date');
  assert.equal(e.button.getAttribute('aria-label'), 'Up to date');
  assert.equal(e.button.querySelector('.update-icon svg').dataset.icon, 'check');
  assert.equal(e.button.disabled, false, 'the answer does not block another check');
  const first = e.timers.at(-1);
  assert.equal(first.delay, 4000);
  await e.click();
  assert.equal(e.label(), 'Up to date');
  first.callback();
  assert.equal(e.label(), 'Up to date', 'an earlier reset cannot cut a later answer short');
  e.timers.at(-1).callback();
  assert.equal(e.label(), 'Check for updates');
  assert.equal(e.button.querySelector('.update-icon svg').dataset.icon, 'rotate');
});

test('failed manual checks display the error, do not claim current, and remain retryable', async () => {
  const e = editor([
    json(current),
    json({ status: 'error', available: false, error: { code: 'ACCESS_DENIED', message: 'GitHub denied access to updates.' } }),
    json(available),
  ]);
  await e.ready();
  await e.click();
  assert.equal(e.label(), 'Update check failed');
  e.timers.at(-1).callback();
  assert.equal(e.label(), 'Check for updates');
  assert.equal(e.button.disabled, false);
  assert.equal(e.button.title, 'GitHub denied access to updates.');
  assert.deepEqual(e.failures, ['GitHub denied access to updates.']);
  assert.equal(e.messages.length, 0, 'the failed check never says the app is current');
  await e.click();
  assert.equal(e.label(), 'Install update');
  assert.equal(e.button.getAttribute('aria-label'), 'Install update');
  assert.equal(e.button.classList.contains('available'), true);
  assert.equal(e.button.querySelector('.update-icon svg').dataset.icon, 'download');
  assert.equal(e.button.title, 'Install Sheet 1.2.0 and restart');
  assert.equal(e.messages.at(-1), 'Sheet 1.2.0 is ready to install');
});

test('installing an available update replaces the app and leaves the control restarting', async () => {
  const e = editor([json(available), json({ status: 'restarting', version: '1.2.0' })]);
  await e.ready();
  assert.equal(e.label(), 'Install update');
  await e.click();
  assert.deepEqual(e.requests.at(-1), { url: '/api/updates/install', method: 'POST', authorization: 'Bearer local-token' });
  assert.equal(e.messages.at(-1), 'Sheet 1.2.0 is installed. Restarting…');
  assert.equal(e.label(), 'Restarting…');
  assert.equal(e.button.disabled, true);
  e.button.click();
  assert.equal(e.requests.length, 2, 'a restarting app ignores further clicks');
  assert.equal(e.saves.length, 0, 'nothing is saved to Downloads');
});

test('a failed install reports the server error and can be retried', async () => {
  const refused = new Response(JSON.stringify({ error: 'The update archive could not be unpacked. Try again.' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  const e = editor([json(available), refused, json({ status: 'restarting', version: '1.2.0' })]);
  await e.ready();
  await e.click();
  assert.deepEqual(e.failures, ['The update archive could not be unpacked. Try again.']);
  assert.equal(e.button.disabled, false);
  assert.equal(e.label(), 'Install update');
  await e.click();
  assert.equal(e.label(), 'Restarting…');
});

test('busy update checks reject duplicate clicks', async () => {
  let resolve;
  const response = new Promise(done => { resolve = done; });
  const e = editor([() => response]);
  const ready = e.ready();
  assert.equal(e.button.disabled, true);
  assert.equal(e.button.getAttribute('aria-busy'), 'true');
  e.button.click(); e.button.click();
  assert.equal(e.requests.length, 1);
  resolve(json(current));
  await ready;
  assert.equal(e.button.disabled, false);
  assert.equal(e.button.getAttribute('aria-busy'), 'false');
});
