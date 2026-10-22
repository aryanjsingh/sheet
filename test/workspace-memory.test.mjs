import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createWorkspace } from '../src/server/workspace.mjs';

async function setup(t) {
  const root = await fs.mkdtemp(path.resolve('.workspace-memory-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { designs: path.join(root, 'Designs'), system: path.join(root, '.sheet'), assets: path.join(root, 'Assets') };
}

test('only open or recently used designs stay in memory; the rest load from disk on demand', async t => {
  const paths = await setup(t);
  const ws = await createWorkspace(paths, { idleMs: 0 });
  const kept = await ws.createFile('Kept open'), closed = await ws.createFile('Closed');
  await ws.apply(closed.id, 'rename_file', { name: 'Closed and renamed' });
  await ws.closeTab(closed.id);
  await ws.trim();
  assert.ok(ws.loaded.includes(kept.id), 'an open tab stays loaded');
  assert.ok(!ws.loaded.includes(closed.id), 'a closed, saved design is dropped');
  const listed = ws.list().find(f => f.id === closed.id);
  assert.equal(listed.name, 'Closed and renamed');
  assert.equal(listed.revision, 1);
  assert.equal(ws.summary(closed.id).preview.id, ws.getFile(closed.id).pages[0].id);
  assert.equal(ws.getFile(closed.id).name, 'Closed and renamed', 'reading it again loads the saved copy');
  assert.ok(ws.loaded.includes(closed.id));
  // An unsaved selection keeps the design in memory until it reaches disk.
  await ws.trim();
  await ws.setMeta(closed.id, { selection: [] , activePageId: ws.getFile(closed.id).pages[0].id });
  await ws.trim();
  assert.ok(ws.loaded.includes(closed.id), 'a pending save keeps the design loaded');
  await ws.flush(); await ws.trim();
  assert.ok(!ws.loaded.includes(closed.id));
  assert.throws(() => ws.summary('missing'), /File not found/);
  assert.ok(!ws.has('missing'));
});

test('a restart reads summaries from the cache and re-reads only designs changed on disk', async t => {
  const paths = await setup(t);
  const ws = await createWorkspace(paths);
  const a = await ws.createFile('Alpha'), b = await ws.createFile('Beta');
  await ws.flush();
  const reads = t.mock.method(fs, 'readFile');
  const designReads = () => reads.mock.calls.filter(c => String(c.arguments[0]).startsWith(paths.designs)).length;
  const again = await createWorkspace(paths);
  assert.equal(designReads(), 0, 'unchanged designs are not parsed at startup');
  assert.deepEqual(again.list().map(f => f.name).sort(), ['Alpha', 'Beta', 'Untitled']);
  assert.deepEqual(again.loaded, [], 'nothing is loaded until it is used');
  // An edit made outside Sheet changes the size and time, so that file is read again.
  const name = (await fs.readdir(paths.designs)).find(n => n.includes(b.id));
  const file = JSON.parse(await fs.readFile(path.join(paths.designs, name), 'utf8'));
  file.name = 'Beta edited elsewhere';
  await fs.writeFile(path.join(paths.designs, name), JSON.stringify(file));
  reads.mock.resetCalls();
  const third = await createWorkspace(paths);
  assert.equal(designReads(), 1);
  assert.equal(third.list().find(f => f.id === b.id).name, 'Beta edited elsewhere');
  assert.equal(third.getFile(a.id).name, 'Alpha');
});
