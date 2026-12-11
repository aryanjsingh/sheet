import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createWorkspace } from '../src/server/workspace.mjs';
import { sheetPaths } from '../src/server/paths.mjs';

async function workspace(t) {
  const dir = await fs.mkdtemp(path.resolve('.tabs-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const paths = sheetPaths(dir);
  return { ws: await createWorkspace(paths), paths };
}

test('tabs insert after the active file, focus without duplication, reorder and close without deleting', async t => {
  const { ws, paths } = await workspace(t);
  const a = ws.activeFileId;
  const b = (await ws.createFile('Second')).id;
  await ws.open(a);
  const c = (await ws.createFile('Third')).id;
  assert.deepEqual(ws.openTabs, [a, c, b]);
  await ws.open(a); await ws.open(c);
  assert.deepEqual(ws.openTabs, [a, c, b]);
  await assert.rejects(ws.reorderTabs([a, a, b]));
  await ws.reorderTabs([b, c, a]);
  await ws.closeTab(c);
  assert.equal(ws.activeFileId, a);
  await ws.closeTab(a);
  assert.equal(ws.activeFileId, b);
  await ws.closeTab(b);
  assert.equal(ws.activeFileId, null);
  assert.equal(ws.list().length, 3);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(paths.system, 'workspace.json'))), { activeFileId: null, openTabs: [], pinnedFileIds: [] });
  const loaded = await createWorkspace(paths);
  assert.deepEqual(loaded.openTabs, []);
  assert.equal(loaded.activeFileId, null);
});

test('deleting a file removes its tab and load drops missing and duplicate ids', async t => {
  const { ws, paths } = await workspace(t);
  const a = ws.activeFileId, b = (await ws.createFile('Second')).id;
  await ws.open(a);
  await ws.deleteFile(a);
  assert.deepEqual(ws.openTabs, [b]);
  assert.equal(ws.activeFileId, b);
  await fs.writeFile(path.join(paths.system, 'workspace.json'), JSON.stringify({ activeFileId: 'missing', openTabs: ['missing', b, b] }));
  const loaded = await createWorkspace(paths);
  assert.deepEqual(loaded.openTabs, [b]);
  assert.equal(loaded.activeFileId, b);
  await loaded.showFiles();
  assert.deepEqual(loaded.openTabs, [b]);
  await loaded.open(b);
  assert.equal(loaded.activeFileId, b);
});

test('pins keep pin order, survive restarts, ignore repeats and drop deleted files', async t => {
  const { ws, paths } = await workspace(t);
  const a = ws.activeFileId, b = (await ws.createFile('Second')).id, c = (await ws.createFile('Third')).id;
  const changes = [];
  ws.events.on('files', () => changes.push('files'));
  await ws.setPinned(c, true); await ws.setPinned(a, true);
  await ws.setPinned(c, true);
  assert.deepEqual(ws.pinnedFileIds, [c, a], 'newer pins go after older ones; pinning again changes nothing');
  assert.equal(changes.length, 2);
  await assert.rejects(ws.setPinned('missing', true));
  await assert.rejects(ws.setPinned(b, 'yes'), /true or false/);
  await ws.setPinned(b, false);
  assert.deepEqual(ws.pinnedFileIds, [c, a]);
  const saved = JSON.parse(await fs.readFile(path.join(paths.system, 'workspace.json')));
  assert.deepEqual(saved.pinnedFileIds, [c, a]);
  assert.deepEqual(saved.openTabs, ws.openTabs, 'pinning leaves tabs alone');
  await ws.deleteFile(c);
  assert.deepEqual(ws.pinnedFileIds, [a]);
  await fs.writeFile(path.join(paths.system, 'workspace.json'), JSON.stringify({ ...saved, pinnedFileIds: ['missing', b, a, b] }));
  const loaded = await createWorkspace(paths);
  assert.deepEqual(loaded.pinnedFileIds, [b, a], 'load drops missing and duplicate pins');
  await loaded.setPinned(b, false);
  assert.deepEqual(loaded.pinnedFileIds, [a]);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(paths.system, 'workspace.json'))).pinnedFileIds, [a]);
});

test('a rename to a different name removes the old design file', async t => {
  const { ws, paths } = await workspace(t);
  const file = await ws.createFile('Old Name');
  assert.equal((await fs.readdir(paths.designs)).filter(n => n.includes(file.id)).length, 1);
  // Windows reports inode 0 for every file, so identity by dev/ino cannot tell the old
  // design from the new save there; what matters is the name, which is not case-only.
  const stat = fs.stat;
  t.mock.method(fs, 'stat', async (target, ...args) => Object.assign(Object.create(await stat(target, ...args)), { ino: 0 }));
  await ws.apply(file.id, 'rename_file', { name: 'New Name' });
  const names = (await fs.readdir(paths.designs)).filter(n => n.includes(file.id));
  assert.equal(names.length, 1, 'exactly one design file remains');
  assert.match(names[0], /^New Name /);
  assert.equal(JSON.parse(await fs.readFile(path.join(paths.designs, names[0]), 'utf8')).name, 'New Name');
});

test('case-only file renames keep the saved design on case-insensitive filesystems', async t => {
  const { ws, paths } = await workspace(t);
  const file = await ws.createFile('Mixed Case');
  await ws.apply(file.id, 'rename_file', { name: 'mixed case' });
  const names = (await fs.readdir(paths.designs)).filter(n => n.includes(file.id));
  assert.equal(names.length, 1);
  const saved = JSON.parse(await fs.readFile(path.join(paths.designs, names[0]), 'utf8'));
  assert.equal(saved.name, 'mixed case');
  assert.equal((await createWorkspace(paths)).getFile(file.id).name, 'mixed case');
});
