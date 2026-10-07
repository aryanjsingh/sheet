import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';

const source = (await fs.readFile(new URL('../public/app/updates.mjs', import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '');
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
    icons: { rotate: '<svg data-icon="check"></svg>', download: '<svg data-icon="download"></svg>' },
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
      if (button.getAttribute('aria-busy') === 'false') return;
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

test('failed manual checks display the error, do not claim current, and remain retryable', async () => {
  const e = editor([
    json(current),
    json({ status: 'error', available: false, error: { code: 'ACCESS_DENIED', message: 'GitHub denied access to updates.' } }),
    json(available),
  ]);
  await e.ready();
  await e.click();
  assert.equal(e.label(), 'Check for updates');
  assert.equal(e.button.disabled, false);
  assert.equal(e.button.title, 'GitHub denied access to updates.');
  assert.deepEqual(e.failures, ['GitHub denied access to updates.']);
  assert.equal(e.messages.length, 0, 'the failed check never says the app is current');
  await e.click();
  assert.equal(e.label(), 'Download update');
  assert.equal(e.button.getAttribute('aria-label'), 'Download update');
  assert.equal(e.button.classList.contains('available'), true);
  assert.equal(e.button.querySelector('.update-icon svg').dataset.icon, 'download');
  assert.equal(e.button.title, 'Download Sheet 1.2.0');
  assert.equal(e.messages.at(-1), 'Sheet 1.2.0 is ready to download');
});

test('available updates save the completed archive with the endpoint filename and release the blob URL', async () => {
  const filename = 'Sheet-1.2.0-mac-x64.zip';
  const e = editor([json(available), new Response('test', { headers: { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${filename}"` } })]);
  await e.ready();
  assert.equal(e.label(), 'Download update');
  await e.click();
  assert.equal(e.requests.at(-1).url, '/api/updates/download');
  assert.equal(e.requests.at(-1).method, 'POST');
  assert.equal(e.requests.at(-1).authorization, 'Bearer local-token');
  assert.deepEqual(e.saves, [{ href: 'blob:test-0', filename }]);
  assert.equal(e.objectURLs.length, 1);
  assert.equal(await e.objectURLs[0].blob.text(), 'test');
  assert.equal(e.objectURLs[0].blob.type, 'application/zip');
  assert.equal(e.messages.at(-1), 'Update download started');
  assert.equal(e.button.disabled, false);
  assert.equal(e.timers[0].delay, 60_000);
  e.timers[0].callback();
  assert.deepEqual(e.revoked, ['blob:test-0']);
});

test('an interrupted archive response never creates a save and can be retried', async () => {
  const broken = new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('partial archive'));
    controller.error(new TypeError('The update download was interrupted.'));
  } }), { headers: { 'Content-Type': 'application/zip' } });
  const e = editor([json(available), broken, new Response('test', { headers: { 'Content-Type': 'application/zip' } })]);
  await e.ready();
  await e.click();
  assert.equal(e.saves.length, 0);
  assert.equal(e.objectURLs.length, 0);
  assert.equal(e.messages.length, 0);
  assert.deepEqual(e.failures, ['The update download was interrupted.']);
  assert.equal(e.button.disabled, false);
  assert.equal(e.label(), 'Download update');
  await e.click();
  assert.deepEqual(e.saves, [{ href: 'blob:test-0', filename: available.asset.name }]);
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
