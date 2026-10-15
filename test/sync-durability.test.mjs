import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createWorkspace } from '../src/server/workspace.mjs';
import { createSync } from '../src/server/sync.mjs';
import { startSheet } from '../src/server/main.mjs';
import { sheetPaths } from '../src/server/paths.mjs';

const config = { server: 'http://127.0.0.1:1', teamKey: 'x'.repeat(48), name: 'Durability test', color: '#F24822', deviceId: 'd_durability', site: 'a' };
const entriesAt = async (paths, id) => (await fs.readFile(path.join(paths.system, 'outbox', `${id}.jsonl`), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-sync-durability-'));
  const paths = sheetPaths(dir), ws = await createWorkspace(paths);
  const sync = await createSync({ ws, paths, config, origin: 'http://127.0.0.1:4317' });
  const controls = { fail: false, restarted: null };
  t.after(async () => {
    controls.fail = false;
    await controls.restarted?.stop();
    await sync.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { ws, paths, sync, controls };
}

test('failed outbox writes block shutdown, survive resume, and retry every edit exactly once', async t => {
  const { ws, paths, sync, controls } = await fixture(t);
  const file = await ws.createFile('Before disk failure');
  await sync.stop();
  await sync.resume();
  const append = fs.appendFile, write = fs.writeFile;
  const blocked = target => controls.fail && String(target).startsWith(path.join(paths.system, 'outbox') + path.sep);
  t.mock.method(fs, 'appendFile', (target, ...args) => blocked(target) ? Promise.reject(Object.assign(Error('Disk full'), { code: 'ENOSPC' })) : append(target, ...args));
  t.mock.method(fs, 'writeFile', (target, ...args) => blocked(target) ? Promise.reject(Object.assign(Error('Disk full'), { code: 'ENOSPC' })) : write(target, ...args));
  controls.fail = true;
  await ws.apply(file.id, 'rename_file', { name: 'First retained edit' });
  await ws.flush();
  await assert.rejects(sync.stop(), /could not be saved for team sync/);
  assert.equal(sync.team().pending, 2, 'the failed append is retained in memory');
  assert.deepEqual((await entriesAt(paths, file.id)).map(entry => entry.t), ['create'], 'the previous durable outbox remains intact');
  await sync.resume();
  await sync.resume();
  await ws.apply(file.id, 'rename_file', { name: 'Second retained edit' });
  await assert.rejects(sync.stop(), /could not be saved for team sync/);
  assert.equal(sync.team().pending, 3, 'resuming twice must not register duplicate change listeners');
  controls.fail = false;
  await sync.stop();
  const saved = await entriesAt(paths, file.id);
  assert.deepEqual(saved.map(entry => entry.t), ['create', 'patch', 'patch']);
  assert.deepEqual(saved.filter(entry => entry.t === 'patch').map(entry => [entry.clientSeq, entry.patch.file.name]), [[1, 'First retained edit'], [2, 'Second retained edit']]);
  assert.equal(JSON.parse(await fs.readFile(path.join(paths.system, 'sync.json'), 'utf8')).clientSeq, 2);
  controls.restarted = await createSync({ ws, paths, config, origin: 'http://127.0.0.1:4317' });
  assert.equal(controls.restarted.team().pending, 3);
  await ws.apply(file.id, 'rename_file', { name: 'After recovery' });
  await controls.restarted.stop();
  assert.equal((await entriesAt(paths, file.id)).at(-1).clientSeq, 3);
});

test('a partially written append is repaired atomically without truncation or duplicate entries', async t => {
  const { ws, paths, sync } = await fixture(t);
  const id = ws.activeFileId, append = fs.appendFile;
  let interrupted = false;
  t.mock.method(fs, 'appendFile', async (target, bytes, ...args) => {
    if (!interrupted && String(target).startsWith(path.join(paths.system, 'outbox') + path.sep)) {
      interrupted = true;
      await append(target, bytes.slice(0, 17), ...args);
      throw Object.assign(Error('Interrupted append'), { code: 'ENOSPC' });
    }
    return append(target, bytes, ...args);
  });
  await ws.apply(id, 'rename_file', { name: 'Survives partial write' });
  await sync.stop();
  assert.equal(interrupted, true);
  const saved = await entriesAt(paths, id);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].clientSeq, 1);
  assert.equal(saved[0].patch.file.name, 'Survives partial write');
});

test('sync metadata failure also blocks shutdown and retries without duplicating durable edits', async t => {
  const { ws, paths, sync, controls } = await fixture(t);
  const id = ws.activeFileId, write = fs.writeFile;
  const statePath = path.join(paths.system, 'sync.json');
  t.mock.method(fs, 'writeFile', (target, ...args) => controls.fail && String(target) === `${statePath}.tmp`
    ? Promise.reject(Object.assign(Error('Read-only sync state'), { code: 'EACCES' })) : write(target, ...args));
  controls.fail = true;
  await ws.apply(id, 'rename_file', { name: 'Already durable edit' });
  await assert.rejects(sync.stop(), /could not be saved for team sync/);
  assert.equal((await entriesAt(paths, id)).length, 1);
  controls.fail = false;
  await sync.stop();
  assert.equal((await entriesAt(paths, id)).length, 1);
  assert.equal(JSON.parse(await fs.readFile(statePath, 'utf8')).clientSeq, 1);
});

test('the local server stays usable after a sync durability failure and can then shut down safely', async t => {
  t.mock.method(chromium, 'launch', async () => { throw Error('No renderer in this durability test'); });
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) return Promise.reject(Error('External requests disabled in this test'));
    return nativeFetch(input, options);
  });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-sync-stop-'));
  const paths = sheetPaths(dir);
  await fs.mkdir(paths.system, { recursive: true });
  await fs.writeFile(path.join(paths.system, 'cloud.json'), JSON.stringify(config));
  const sheet = await startSheet({ port: 4374, dataDir: dir });
  let unavailable = true;
  t.after(async () => { unavailable = false; await sheet.stop(); await fs.rm(dir, { recursive: true, force: true }); });
  const initial = await fetch(`${sheet.origin}/api/bootstrap`).then(response => response.json());
  const headers = { Authorization: `Bearer ${initial.token}`, 'Content-Type': 'application/json' };
  const append = fs.appendFile, write = fs.writeFile;
  const blocked = target => unavailable && String(target).startsWith(path.join(paths.system, 'outbox') + path.sep);
  t.mock.method(fs, 'appendFile', (target, ...args) => blocked(target) ? Promise.reject(Error('Outbox is read-only')) : append(target, ...args));
  t.mock.method(fs, 'writeFile', (target, ...args) => blocked(target) ? Promise.reject(Error('Outbox is read-only')) : write(target, ...args));
  const rename = name => fetch(`${sheet.origin}/api/ui`, { method: 'POST', headers, body: JSON.stringify({ op: 'rename_file', args: { fileId: initial.file.id, name } }) });
  assert.equal((await rename('First edit is local')).status, 200);
  await assert.rejects(sheet.stop(), /could not be saved for team sync/);
  assert.equal((await fetch(`${sheet.origin}/api/team`, { headers })).status, 200, 'failed shutdown must reopen API admission');
  assert.equal((await rename('Editing after failed shutdown')).status, 200);
  await assert.rejects(sheet.stop(), /could not be saved for team sync/);
  unavailable = false;
  await sheet.stop();
  const saved = await entriesAt(paths, initial.file.id);
  assert.deepEqual(saved.map(entry => entry.patch.file.name), ['First edit is local', 'Editing after failed shutdown']);
  assert.deepEqual(saved.map(entry => entry.clientSeq), [1, 2]);
});
