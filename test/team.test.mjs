import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';

const source = (await fs.readFile(new URL('../public/app/team.mjs', import.meta.url), 'utf8'))
  .replace(/^import .*;\n/gm, '').replace(/export /g, '');
test('team pill shows download progress while edits remain pending and returns to sync status', () => {
  const { document } = parseHTML('<html><body><button id="connection"></button></body></html>');
  const store = { team: { status: 'online', peers: [], pending: 1, downloading: { done: 3, total: 10 } } };
  let render;
  vm.runInNewContext(source, { store, $: s => document.querySelector(s), document, on: fn => render = fn });
  const pill = document.querySelector('#connection');
  assert.equal(pill.textContent, 'Downloading 3 of 10 files…');
  assert.match(pill.title, /Downloading 3 of 10 files/);
  store.team.downloading = null; render();
  assert.equal(pill.textContent, 'Syncing 1 changes…');
  store.team.pending = 0; render();
  assert.equal(pill.textContent, 'Synced · 1 online');
  store.team.status = 'offline'; render();
  assert.equal(pill.textContent, 'Offline — saved on this Mac');
});
