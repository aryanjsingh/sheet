import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createWorkspace } from '../src/server/workspace.mjs';
import { sheetPaths } from '../src/server/paths.mjs';
import { createSync, readCloudConfig } from '../src/server/sync.mjs';
import { validMessage, validAsset } from '../cloud/protocol.mjs';
import { newFile, setSite } from '../src/core/document.mjs';

async function fixture(t, config) {
  const dir = await fs.mkdtemp(path.resolve('.sync-test-'));
  const paths = sheetPaths(dir), ws = await createWorkspace(paths);
  const sync = await createSync({ ws, paths, config, origin: 'http://127.0.0.1:4317' });
  t.after(async () => { await sync.stop(); await fs.rm(dir, { recursive: true, force: true }); }); return { paths, ws, sync };
}
const config = { server: 'http://127.0.0.1:1', teamKey: 'x'.repeat(48), name: 'A', color: '#F24822', deviceId: 'd_a', site: 'a' };

test('sync off does not record changes or expose a secret', async t => {
  const { ws, paths, sync } = await fixture(t, null);
  await ws.createFile('Local only'); await sync.stop();
  assert.equal(sync.team().status, 'off');
  assert.deepEqual(await fs.readdir(path.join(paths.system, 'outbox')), []);
  assert.equal(await readCloudConfig(paths), null);
});

test('offline creates, patches and deletes are durable and retain sequence numbers after restart', async t => {
  const { ws, paths, sync } = await fixture(t, config);
  const file = await ws.createFile('Offline');
  await ws.apply(file.id, 'rename_file', { name: 'Offline renamed' });
  await ws.deleteFile(file.id); await sync.stop();
  const entries = (await fs.readFile(path.join(paths.system, 'outbox', `${file.id}.jsonl`), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(entries.map(e => e.t), ['create', 'patch', 'delete']);
  assert.equal(entries[0].file.name, 'Offline');
  assert.equal(entries[1].patch.file.name, 'Offline renamed');
  assert.equal(entries[1].clientSeq, 1);
  assert.equal('teamKey' in sync.team().config, false);
  const restarted = await createSync({ ws, paths, config, origin: 'http://127.0.0.1:4317' });
  t.after(() => restarted.stop()); assert.equal(restarted.team().pending, 3);
  await ws.apply(ws.list()[0].id, 'rename_file', { name: 'Second patch' }); await restarted.stop();
  const state = JSON.parse(await fs.readFile(path.join(paths.system, 'sync.json'), 'utf8'));
  assert.equal(state.clientSeq, 2);
});

test('team saves private config, retains identity and key on save, and leave preserves files', async t => {
  const { sync, paths, ws } = await fixture(t, null);
  t.mock.method(globalThis, 'fetch', async () => ({ status: 404, ok: false }));
  const joined = await sync.configure(config);
  assert.equal(joined.config.site, BigInt(`0x${joined.config.deviceId.slice(2, 14)}`).toString(36));
  if (process.platform !== 'win32') assert.equal((await fs.stat(path.join(paths.system, 'cloud.json'))).mode & 0o777, 0o600); // Windows uses ACLs, not Unix mode bits
  const saved = await sync.configure({ ...config, teamKey: '', name: 'Changed' });
  assert.equal(saved.config.deviceId, joined.config.deviceId);
  assert.equal((await readCloudConfig(paths)).teamKey, config.teamKey);
  const ids = ws.list().map(f => f.id);
  await sync.leave(); assert.equal(await readCloudConfig(paths), null);
  assert.deepEqual(ws.list().map(f => f.id), ids);
  assert.equal((await sync.configure(config)).config.deviceId, joined.config.deviceId);
  await sync.leave(); setSite('0');
});

test('team rejects bad credentials before saving configuration', async t => {
  const { sync, paths } = await fixture(t, null);
  t.mock.method(globalThis, 'fetch', async () => ({ status: 401, ok: false }));
  await assert.rejects(sync.configure(config), /Incorrect team key/);
  assert.equal(await readCloudConfig(paths), null);
  await assert.rejects(sync.configure({ ...config, server: 'http://example.test' }), /HTTPS/);
  await assert.rejects(sync.configure({ ...config, color: 'red' }), /colour/);
});

test('wire validation rejects traversal, malformed trees, unsafe fields and invalid presence', () => {
  assert.ok(validMessage({ t: 'create', file: newFile() }));
  assert.ok(validMessage({ t: 'patch', fileId: 'file', clientSeq: 1, patch: { file: { name: 'Name' } } }));
  for (const m of [null, {}, { t: 'delete', fileId: '../file' }, { t: 'presence', fileId: 'a', pageId: 'p', x: '1', y: 2 }, { t: 'patch', fileId: 'a', clientSeq: -1, patch: {} }, { t: 'patch', fileId: 'a', clientSeq: 1, patch: { file: { id: 'b' } } }, JSON.parse('{"t":"patch","fileId":"a","clientSeq":1,"patch":{"file":{"__proto__":{}}}}')]) assert.equal(validMessage(m), false);
  assert.equal(validAsset('../a.png'), false);
  assert.equal(validAsset(`${'a'.repeat(24)}.png`), true);
});
