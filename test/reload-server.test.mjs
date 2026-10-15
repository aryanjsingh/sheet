import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { startSheet } from '../src/server/main.mjs';
import { createWorkspace } from '../src/server/workspace.mjs';
import { createSync } from '../src/server/sync.mjs';
import { sheetPaths } from '../src/server/paths.mjs';

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

test('desktop reload drains accepted work and preserves a usable server on failure', async t => {
  // Exercise the real HTTP and persistence paths without launching Chromium,
  // contacting an update feed, or touching the user's workspace.
  t.mock.method(chromium, 'launch', async () => { throw Error('No renderer in this reload test'); });
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) return Promise.reject(Error('External requests are disabled in this test'));
    return nativeFetch(input, options);
  });
  const previousUpdateToken = process.env.SHEET_UPDATE_GITHUB_TOKEN;
  process.env.SHEET_UPDATE_GITHUB_TOKEN = 'reload-test-token';
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-reload-server-'));
  const sheet = await startSheet({ port: 4369, dataDir, installUpdate: async () => assert.fail('No update may install in this test') });
  t.after(async () => {
    await sheet.stop();
    await fs.rm(dataDir, { recursive: true, force: true });
    if (previousUpdateToken === undefined) delete process.env.SHEET_UPDATE_GITHUB_TOKEN;
    else process.env.SHEET_UPDATE_GITHUB_TOKEN = previousUpdateToken;
  });
  const initial = await fetch(`${sheet.origin}/api/bootstrap`).then(response => response.json());
  const headers = { Authorization: `Bearer ${initial.token}`, 'Content-Type': 'application/json' };
  const request = (route, body) => fetch(`${sheet.origin}${route}`, { method: body === undefined ? 'GET' : 'POST', headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const rename = name => request('/api/ui', { op: 'rename_file', args: { fileId: initial.file.id, name } });

  await t.test('waits for an accepted disk write, blocks new jobs, and reopens after cancellation', async st => {
    const entered = deferred(), release = deferred(), writeFile = fs.writeFile;
    st.after(() => { release.resolve(); sheet.cancelReload(); });
    st.mock.method(fs, 'writeFile', async (target, ...args) => {
      if (String(target).endsWith(`.${initial.file.id}.json.tmp`)) { entered.resolve(); await release.promise; }
      return writeFile(target, ...args);
    });
    const mutation = rename('Saved before reload');
    await entered.promise;
    let prepared = false;
    const preparation = sheet.prepareReload().then(() => { prepared = true; });
    assert.equal(prepared, false);
    const blocked = await rename('Must not be accepted');
    assert.equal(blocked.status, 503);
    assert.equal(blocked.headers.get('retry-after'), '1');
    assert.match((await blocked.json()).error, /reloading/);
    assert.equal((await request('/mcp', {})).status, 503);
    assert.equal((await request('/api/health')).status, 200);
    assert.equal((await request('/')).status, 200, 'assets needed by an accepted render remain available');
    assert.equal(prepared, false, 'reload cannot pass a still-pending atomic disk save');
    release.resolve();
    assert.equal((await mutation).status, 200);
    await preparation;
    const names = await fs.readdir(sheet.paths.designs);
    const savedName = names.find(name => name.endsWith(`(${initial.file.id}).json`));
    assert.equal(JSON.parse(await fs.readFile(path.join(sheet.paths.designs, savedName), 'utf8')).name, 'Saved before reload');
    sheet.cancelReload();
    assert.equal((await rename('Reload cancelled safely')).status, 200);
  });

  await t.test('a bounded wait leaves slow work running and automatically reopens admission', async st => {
    const entered = deferred(), release = deferred(), writeFile = fs.writeFile;
    st.after(() => release.resolve());
    st.mock.method(fs, 'writeFile', async (target, ...args) => {
      if (String(target).endsWith(`.${initial.file.id}.json.tmp`)) { entered.resolve(); await release.promise; }
      return writeFile(target, ...args);
    });
    const mutation = rename('Slow save survives');
    await entered.promise;
    await assert.rejects(sheet.prepareReload({ timeoutMs: 25 }), /Nothing was interrupted/);
    assert.equal((await request('/api/team')).status, 200, 'failed preparation must not leave the app locked');
    release.resolve();
    assert.equal((await mutation).status, 200);
    assert.equal((await request('/api/bootstrap').then(response => response.json())).file.name, 'Slow save survives');
  });

  await t.test('refuses reload while a presentation is being prepared without interrupting it', async st => {
    const created = await request('/api/ui', { op: 'create_artboard', args: { fileId: initial.file.id, name: 'Reload test screen', styles: { width: '200px', height: '300px' } } }).then(response => response.json());
    const entered = deferred(), release = deferred(), readFile = fs.readFile;
    st.after(() => release.resolve());
    st.mock.method(fs, 'readFile', async (target, ...args) => {
      if (String(target) === path.join(dataDir, '.sheet', 'cloud.json')) { entered.resolve(); await release.promise; }
      return readFile(target, ...args);
    });
    const publishing = request('/api/presentations', { fileId: initial.file.id, revision: created.snapshot.file.revision, scope: 'page', pageId: created.snapshot.file.activePageId, boardIds: [], title: 'Reload test', expiresInDays: 7 });
    await entered.promise;
    await assert.rejects(sheet.prepareReload(), /presentation link/);
    assert.equal((await request('/api/team')).status, 200);
    release.resolve();
    assert.equal((await publishing).status, 409, 'unconfigured publishing finishes normally after the guard');
  });

  await t.test('refuses reload while an update installation is active', async st => {
    const entered = deferred(), release = deferred(), mkdtemp = fs.mkdtemp;
    st.after(() => release.resolve());
    st.mock.method(fs, 'mkdtemp', async (prefix, ...args) => {
      if (String(prefix).startsWith(path.join(os.tmpdir(), 'sheet-update-'))) { entered.resolve(); await release.promise; }
      return mkdtemp(prefix, ...args);
    });
    const installing = request('/api/updates/install', {});
    await entered.promise;
    await assert.rejects(sheet.prepareReload(), /update installation/);
    assert.equal((await request('/api/team')).status, 200);
    release.resolve();
    assert.equal((await installing).status, 503, 'the deliberately unavailable test feed returns its normal failure');
  });

  await t.test('the restart guard has no network control endpoint', async () => {
    assert.equal((await request('/api/reload', {})).status, 404);
    assert.equal((await request('/api/prepare-reload', {})).status, 404);
    await sheet.prepareReload();
    assert.equal((await request('/api/team')).status, 503);
    sheet.cancelReload();
    assert.equal((await request('/api/team')).status, 200);
  });

  await t.test('a failed design save blocks reload and shutdown until a later successful save', async st => {
    const writeFile = fs.writeFile;
    let diskUnavailable = true;
    st.mock.method(fs, 'writeFile', async (target, ...args) => {
      if (diskUnavailable && String(target).endsWith(`.${initial.file.id}.json.tmp`)) throw Object.assign(Error('Test disk is full'), { code: 'ENOSPC' });
      return writeFile(target, ...args);
    });
    assert.equal((await rename('Retained in memory')).status, 400);
    assert.equal((await request('/api/bootstrap').then(response => response.json())).file.name, 'Retained in memory');
    await assert.rejects(sheet.prepareReload(), /could not be saved/);
    assert.equal((await request('/api/team')).status, 200);
    await assert.rejects(sheet.stop(), /could not be saved/);
    assert.equal((await request('/api/team')).status, 200, 'a pre-close save failure leaves the same server usable');
    diskUnavailable = false;
    assert.equal((await rename('Recovered design save')).status, 200);
    await sheet.prepareReload();
    sheet.cancelReload();
    const saved = await fs.readFile(path.join(sheet.paths.designs, `Recovered design save (${initial.file.id}).json`), 'utf8');
    assert.equal(JSON.parse(saved).name, 'Recovered design save');
  });

  await t.test('a failed workspace-index save also blocks reload and leaves the old index intact', async st => {
    const writeFile = fs.writeFile, target = path.join(dataDir, '.sheet', 'workspace.json');
    const before = await fs.readFile(target, 'utf8');
    let diskUnavailable = true;
    st.mock.method(fs, 'writeFile', async (file, ...args) => {
      if (diskUnavailable && String(file) === `${target}.tmp`) throw Object.assign(Error('Test folder is read-only'), { code: 'EACCES' });
      return writeFile(file, ...args);
    });
    assert.equal((await request('/api/ui', { op: 'show_files' })).status, 400);
    assert.equal(await fs.readFile(target, 'utf8'), before);
    await assert.rejects(sheet.prepareReload(), /could not be saved/);
    assert.equal((await request('/api/team')).status, 200);
    diskUnavailable = false;
    assert.equal((await request('/api/ui', { op: 'open_file', args: { fileId: initial.file.id } })).status, 200);
    await sheet.prepareReload();
    sheet.cancelReload();
  });

  await t.test('shutdown finishes an accepted save before closing server resources', async st => {
    const entered = deferred(), release = deferred(), writeFile = fs.writeFile;
    st.after(() => release.resolve());
    st.mock.method(fs, 'writeFile', async (target, ...args) => {
      if (String(target).endsWith(`.${initial.file.id}.json.tmp`)) { entered.resolve(); await release.promise; }
      return writeFile(target, ...args);
    });
    const mutation = rename('Saved before shutdown');
    await entered.promise;
    let stopped = false;
    const stopping = sheet.stop().then(() => { stopped = true; });
    assert.equal((await request('/api/team')).status, 503);
    assert.equal(stopped, false);
    release.resolve();
    assert.equal((await mutation).status, 200);
    await stopping;
    const names = await fs.readdir(sheet.paths.designs);
    const savedName = names.find(name => name.endsWith(`(${initial.file.id}).json`));
    assert.equal(JSON.parse(await fs.readFile(path.join(sheet.paths.designs, savedName), 'utf8')).name, 'Saved before shutdown');
  });
});

test('a resumed sync records subsequent edits once and retains its durable outbox', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-reload-sync-'));
  const paths = sheetPaths(dataDir), ws = await createWorkspace(paths);
  const config = { server: 'http://127.0.0.1:1', teamKey: 'x'.repeat(48), name: 'Reload test', color: '#F24822', deviceId: 'd_reload', site: 'a' };
  const sync = await createSync({ ws, paths, config, origin: 'http://127.0.0.1:4317' });
  t.after(async () => { await sync.stop(); await fs.rm(dataDir, { recursive: true, force: true }); });
  const file = await ws.createFile('Before reload');
  await sync.stop();
  await sync.resume();
  await sync.resume();
  await ws.apply(file.id, 'rename_file', { name: 'Reload cancelled' });
  await sync.stop();
  const entries = (await fs.readFile(path.join(paths.system, 'outbox', `${file.id}.jsonl`), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(entries.map(entry => entry.t), ['create', 'patch']);
  assert.equal(entries[1].patch.file.name, 'Reload cancelled');
  assert.equal(entries[1].clientSeq, 1);
});
