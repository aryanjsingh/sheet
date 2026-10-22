import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseHTML } from 'linkedom';
import { newFile, clone, mutate, MUTATIONS, nextId, setSite, find } from '../src/core/document.mjs';
import { diff, applyPatch, invert } from '../src/core/patch.mjs';
import { createWorkspace } from '../src/server/workspace.mjs';

const parse = html => parseHTML(`<html><body>${html}</body></html>`).document.body;
const local = ['selection', 'activePageId', 'revision', 'updatedAt', 'nextId', 'source', 'createdAt', 'working'];
const synced = file => JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(file).filter(([k]) => !local.includes(k)))));
const layer = (id, children = [], type = 'frame') => ({ id, type, name: id, styles: { display: 'flex', color: '#112233' }, ...(type === 'text' ? { text: id } : {}), children });
function fixture() {
  const file = newFile('Patch tests');
  file.pages[0].children = [layer('board', [layer('frame', [layer('a', [], 'text'), layer('b', [], 'text')]), layer('group', [layer('c')])], 'artboard')];
  file.pages.push({ id: 'other', name: 'Other', background: '#FFFFFF', children: [layer('other-board', [], 'artboard')] });
  file.tokens = [{ name: '--ink', type: 'color', value: '#112233' }];
  file.comments = [{ id: 'thread', status: 'open', messages: [], updatedAt: 'old' }];
  return file;
}
const args = {
  add_fonts: { fonts: [{ family: 'Example', url: 'http://127.0.0.1:4317/file-assets/font.woff2' }] },
  create_page: { name: 'New page' },
  rename_pages: { updates: [{ pageId: 'other', name: 'Renamed' }] },
  delete_page: { pageId: 'other' },
  set_page_background: { pageId: 'other', background: '#000000' },
  create_artboard: { styles: { width: '100px', height: '100px' } },
  write_html: { targetNodeId: 'frame', mode: 'insert-children', html: '<div><span>Hello</span></div>' },
  update_styles: { updates: [{ nodeIds: ['a'], styles: { color: '#FFFFFF' } }] },
  remove_styles: { nodeIds: ['a'], properties: ['color'] },
  set_text_content: { updates: [{ nodeId: 'a', textContent: 'Changed' }] },
  rename_nodes: { updates: [{ nodeId: 'a', name: 'Changed' }] },
  delete_nodes: { nodeIds: ['frame'] },
  duplicate_nodes: { nodes: [{ id: 'frame' }] },
  move_nodes: { moves: [{ nodeId: 'b', parentId: 'group' }] },
  create_tokens: { tokens: [{ name: '--sheet-white', type: 'color', value: '#FFFFFF' }] },
  set_tokens: { tokens: [{ name: '--ink', newName: '--text', value: '#FFFFFF' }] },
  add_comment: { nodeId: 'a', text: 'Hello' },
  reply_comment: { commentThreadId: 'thread', text: 'Reply' },
  set_comment_thread_status: { commentThreadId: 'thread', status: 'resolved' },
  set_node_flags: { nodeIds: ['a'], hidden: true, locked: true },
  group_nodes: { nodeIds: ['a', 'b'] },
  ungroup_nodes: { nodeIds: ['frame'] },
  rename_file: { name: 'Renamed' },
  set_exports: { nodeId: 'a', exports: [{ format: 'png', scale: '2x' }] },
  replace_color: { nodeIds: ['board'], from: '#112233', to: '#FFFFFF' },
  import_tree: { artboards: [{ name: 'Imported', type: 'frame', styles: {}, children: [{ name: 'Text', type: 'text', text: 'Hello', styles: {} }] }] },
};

for (const op of MUTATIONS) test(`patch round-trip and inverse: ${op}`, () => {
  assert.ok(args[op], `Missing fixture for ${op}`);
  const before = fixture(), after = clone(before);
  mutate(after, op, args[op], { parse });
  const patch = diff(before, after);
  assert.ok(patch);
  const result = applyPatch(clone(before), patch);
  assert.deepEqual(synced(result), synced(after));
  const inverse = invert(before, patch), reference = diff(after, before);
  assert.deepEqual(synced(applyPatch(clone(result), inverse)), synced(applyPatch(clone(result), reference)), 'Direct inverse must match a reverse diff semantically');
  assert.deepEqual(synced(applyPatch(result, inverse)), synced(before));
  assert.deepEqual(patch, diff(before, after), 'Applying a patch must not mutate it');
});

test('local fields stay local and stable own-field comparisons ignore key order', () => {
  const before = fixture(), after = clone(before);
  for (const key of local) after[key] = 'local change';
  find(after, 'a').node.styles = { color: '#112233', display: 'flex' };
  assert.equal(diff(before, after), null);
  const saved = clone(before);
  applyPatch(before, { file: Object.fromEntries(local.map(k => [k, 'remote'])) });
  assert.deepEqual(before, saved);
});

test('laptop ids differ for nodes and pages, including after page deletion', () => {
  const before = fixture();
  try {
    setSite('aa'); const a = clone(before), aid = nextId(a), ap = mutate(a, 'create_page', {}).pageId;
    setSite('bb'); const b = clone(before), bid = nextId(b), bp = mutate(b, 'create_page', {}).pageId;
    assert.notEqual(aid, bid); assert.notEqual(ap, bp);
    mutate(b, 'delete_page', { pageId: bp });
    assert.notEqual(mutate(b, 'create_page', {}).pageId, bp);
    assert.equal(newFile().pages[0].id, 'p-1-bb');
  } finally { setSite('0'); }
  assert.equal(nextId(newFile()), '1-0');
});

test('different-node edits from two laptops converge in both orders', () => {
  const before = fixture(), a = clone(before), b = clone(before);
  try {
    setSite('aa'); mutate(a, 'rename_nodes', { updates: [{ nodeId: 'a', name: 'Laptop A' }] });
    setSite('bb'); mutate(b, 'rename_nodes', { updates: [{ nodeId: 'b', name: 'Laptop B' }] });
  } finally { setSite('0'); }
  const pa = diff(before, a), pb = diff(before, b);
  assert.deepEqual(applyPatch(applyPatch(clone(before), pa), pb), applyPatch(applyPatch(clone(before), pb), pa));
});

test('concurrent inserts keep both children and unknown children keep their sibling anchor', () => {
  const before = fixture(), a = clone(before), b = clone(before);
  try {
    setSite('aa'); mutate(a, 'write_html', args.write_html, { parse });
    setSite('bb'); mutate(b, 'write_html', args.write_html, { parse });
  } finally { setSite('0'); }
  const pa = diff(before, a), pb = diff(before, b);
  for (const patches of [[pa, pb], [pb, pa]]) {
    const result = patches.reduce((f, p) => applyPatch(f, p), clone(before));
    assert.equal(find(result, 'frame').node.children.length, 4);
    assert.equal(new Set(find(result, 'frame').node.children.map(n => n.id)).size, 4);
  }
  const file = fixture(), parent = find(file, 'frame').node;
  parent.children.splice(1, 0, layer('unknown1'), layer('unknown2'));
  applyPatch(file, { children: { frame: ['b', 'a'] } });
  assert.deepEqual(parent.children.map(n => n.id), ['b', 'a', 'unknown1', 'unknown2']);
});

test('missing parents drop upserts, while reversed parent/child upserts attach correctly', () => {
  const file = fixture();
  applyPatch(file, { nodes: { remove: ['group', 'c'], upsert: { orphan: { parent: 'group', name: 'Lost' } } } });
  assert.throws(() => find(file, 'orphan'));
  applyPatch(file, { nodes: { upsert: { child: { parent: 'new', name: 'Child' }, new: { parent: 'board', name: 'Parent' } } } });
  assert.equal(find(file, 'child').parent.id, 'new');
});

test('asset origins are rewritten throughout the patch without changing the input', () => {
  const file = fixture(), after = clone(file);
  after.fonts = [{ url: 'http://localhost:9999/file-assets/font.woff2' }];
  find(after, 'a').node.styles.backgroundImage = 'url(http://127.0.0.1:4317/file-assets/image.png)';
  const patch = diff(file, after), saved = clone(patch);
  applyPatch(file, patch, { origin: 'http://localhost:1234' });
  assert.equal(file.fonts[0].url, 'http://localhost:1234/file-assets/font.woff2');
  assert.equal(find(file, 'a').node.styles.backgroundImage, 'url(http://localhost:1234/file-assets/image.png)');
  assert.deepEqual(patch, saved);
});

test('workspace patch history preserves remote edits and emits patches; remote files persist and trash', async t => {
  const root = await fs.mkdtemp(path.resolve('.patch-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const paths = { designs: path.join(root, 'Designs'), system: path.join(root, '.sheet'), assets: path.join(root, 'Assets') };
  const ws = await createWorkspace(paths), file = fixture(), changes = [];
  ws.events.on('change', e => changes.push(e));
  await ws.putFile(file);
  await ws.open(file.id);
  assert.deepEqual(ws.canUndo(file.id), { undo: false, redo: false });
  await ws.apply(file.id, 'rename_nodes', { updates: [{ nodeId: 'a', name: 'Local' }] });
  const remote = clone(file);
  mutate(remote, 'rename_nodes', { updates: [{ nodeId: 'b', name: 'Remote' }] });
  await ws.applyRemote(file.id, diff(file, remote));
  await ws.setMeta(file.id, { selection: ['a', 'missing'], activePageId: 'missing' });
  assert.equal(changes.at(-1).patch, null);
  await ws.undo(file.id);
  assert.equal(find(ws.getFile(file.id), 'a').node.name, 'a');
  assert.equal(find(ws.getFile(file.id), 'b').node.name, 'Remote');
  assert.deepEqual(ws.getFile(file.id).selection, ['a']);
  assert.equal(ws.getFile(file.id).activePageId, file.pages[0].id);
  await ws.undo(file.id, true);
  assert.equal(find(ws.getFile(file.id), 'a').node.name, 'Local');
  assert.equal(find(ws.getFile(file.id), 'b').node.name, 'Remote');
  assert.ok(changes.filter(e => ['rename_nodes', 'undo', 'redo', 'patch'].includes(e.op)).every(e => e.patch));
  const reloaded = await createWorkspace(paths);
  assert.deepEqual(reloaded.getFile(file.id), ws.getFile(file.id));
  await ws.removeFile(file.id, { trash: true });
  const trash = await fs.readdir(path.join(paths.system, 'trash'));
  assert.equal(trash.length, 1);
  assert.equal(JSON.parse(await fs.readFile(path.join(paths.system, 'trash', trash[0]), 'utf8')).id, file.id);
  assert.equal(changes.at(-1).source, 'remote');
});

test('diff of 30,000 nodes with one edit stays below 150 ms', t => {
  const before = newFile();
  before.pages[0].children = Array.from({ length: 30000 }, (_, i) => layer(`node-${i}`));
  const after = clone(before);
  after.pages[0].children[15000].name = 'Changed';
  diff(before, after); // Warm up serialization and traversal.
  const start = performance.now(), patch = diff(before, after), elapsed = performance.now() - start;
  t.diagnostic(`30k-node diff: ${elapsed.toFixed(1)} ms`);
  assert.deepEqual(Object.keys(patch.nodes.upsert), ['node-15000']);
  assert.ok(elapsed < 150, `diff took ${elapsed.toFixed(1)} ms`);
});

test('upserts replace own fields, preserve local children, and remove comment threads by id', () => {
  const before = fixture(), after = clone(before);
  const node = find(after, 'frame').node;
  delete node.styles; node.name = 'Replacement';
  after.comments = [{ id: 'new-thread', messages: [] }];
  const patch = diff(before, after);
  find(before, 'frame').node.children.push(layer('remote-child'));
  applyPatch(before, patch);
  const result = find(before, 'frame').node;
  assert.equal(result.styles, undefined);
  assert.deepEqual(result.children.map(n => n.id), ['a', 'b', 'remote-child']);
  assert.deepEqual(before.comments, after.comments);
});

test('page order merges concurrent pages and inverse only touches the original change', () => {
  const before = fixture(), after = clone(before);
  after.pages.reverse();
  after.name = 'Changed';
  const patch = diff(before, after), undo = invert(before, patch);
  const result = applyPatch(clone(before), patch);
  result.pages.splice(1, 0, { id: 'remote-page', name: 'Remote', children: [] });
  find(result, 'b').node.name = 'Remote';
  applyPatch(result, undo);
  assert.equal(result.name, before.name);
  assert.equal(find(result, 'b').node.name, 'Remote');
  assert.deepEqual(result.pages.map(p => p.id), [before.pages[0].id, 'other', 'remote-page']);
});

test('workspace skips no-op history, repairs selection on deletion, and accepts replacement and last-file trash', async t => {
  const root = await fs.mkdtemp(path.resolve('.patch-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const paths = { designs: path.join(root, 'Designs'), system: path.join(root, '.sheet'), assets: path.join(root, 'Assets') };
  const ws = await createWorkspace(paths), original = ws.getFile().id, file = fixture();
  await ws.putFile(file);
  await ws.apply(file.id, 'rename_file', { name: file.name });
  assert.deepEqual(ws.canUndo(file.id), { undo: false, redo: false });
  const created = await ws.apply(file.id, 'duplicate_nodes', { nodes: [{ id: 'a' }] });
  const copiedId = created.duplicatedNodes[0].newId;
  await ws.setMeta(file.id, { selection: [copiedId] });
  const remote = clone(ws.getFile(file.id));
  find(remote, 'b').node.name = 'Remote';
  await ws.applyRemote(file.id, diff(ws.getFile(file.id), remote));
  const revision = ws.getFile(file.id).revision;
  await ws.undo(file.id);
  assert.equal(ws.getFile(file.id).revision, revision + 1);
  assert.deepEqual(ws.getFile(file.id).selection, []);
  assert.equal(find(ws.getFile(file.id), 'b').node.name, 'Remote');
  assert.equal(ws.canUndo(file.id).redo, true);
  await ws.apply(file.id, 'rename_file', { name: file.name });
  assert.equal(ws.canUndo(file.id).redo, true);
  const replacement = clone(file); replacement.name = 'Replaced';
  await ws.putFile(replacement);
  assert.equal(ws.getFile(file.id).name, 'Replaced');
  assert.deepEqual(ws.canUndo(file.id), { undo: false, redo: false });
  assert.equal((await fs.readdir(paths.designs)).filter(n => n.includes(file.id)).length, 1);
  await ws.removeFile(original, { trash: true });
  await ws.removeFile(file.id, { trash: true });
  // Removing the last file leaves a fresh, empty starter open.
  assert.equal(ws.list().length, 1);
  assert.equal(ws.activeFileId, ws.list()[0].id);
  assert.equal(ws.getFile().pages.every(p => !p.children.length), true);
  assert.equal((await fs.readdir(path.join(paths.system, 'trash'))).length, 2);
});

// Partial remote patches may delete an ancestor without listing its descendants.
test('direct inverse restores removed subtrees and page contents from partial patches', () => {
  for (const patch of [
    { nodes: { remove: ['frame'] } },
    { pages: { remove: ['other'] } },
    { pages: { remove: ['other'], upsert: { other: { name: 'Replacement' } } } },
    { nodes: { remove: ['frame'], upsert: { a: { ...layer('a', [], 'text'), parent: 'group' } } } },
    { nodes: { remove: ['board'], upsert: { frame: { ...layer('frame'), parent: 'other-board' } } } },
    { pages: { remove: [] }, nodes: { upsert: { child: { parent: 'new', name: 'Child' }, new: { parent: 'board', name: 'New' } } } },
  ]) {
    const before = fixture(), saved = clone(before), after = applyPatch(clone(before), patch);
    const inverse = invert(before, patch), reference = diff(after, before);
    assert.deepEqual(synced(applyPatch(clone(after), inverse)), synced(applyPatch(clone(after), reference)));
    assert.deepEqual(synced(applyPatch(clone(after), inverse)), synced(before));
    assert.deepEqual(before, saved, 'Inverting must not change the input document');
  }
});

test('inverse of a removed ancestor leaves surviving descendants out of upserts', () => {
  const before = fixture();
  const patch = { nodes: { remove: ['board'], upsert: { frame: { ...layer('frame'), parent: 'other-board' } } } };
  const after = applyPatch(clone(before), patch), inverse = invert(before, patch);
  assert.equal(Object.hasOwn(inverse.nodes.upsert, 'a'), false);
  find(after, 'a').node.name = 'Remote';
  applyPatch(after, inverse);
  assert.equal(find(after, 'a').node.name, 'Remote');
  assert.equal(find(after, 'frame').parent.id, 'board');
});

test('direct inverse handles field tombstones, comment removal, and rejected upserts', () => {
  const before = fixture();
  before.description = 'Original';
  const patch = {
    file: { description: null, newField: { nested: ['added'] }, selection: ['a'] },
    comments: { remove: ['thread'], upsert: { added: { id: 'added', messages: [] } } },
    nodes: { upsert: { missing: { parent: 'absent' }, cycleA: { parent: 'cycleB' }, cycleB: { parent: 'cycleA' } } },
  };
  const after = applyPatch(clone(before), patch), inverse = invert(before, patch);
  assert.deepEqual(inverse.nodes, { upsert: {}, remove: [] });
  assert.deepEqual(synced(applyPatch(clone(after), inverse)), synced(applyPatch(clone(after), diff(after, before))));
  assert.deepEqual(synced(applyPatch(after, inverse)), synced(before));
  assert.equal(invert(before, null), null);
  assert.equal(invert(before, { nodes: patch.nodes }), null);
});

test('native comparisons retain exact equality for reordered nested keys and undefined fields', () => {
  const before = fixture(), after = clone(before);
  find(before, 'a').node.extra = { first: [{ x: 1, y: 2 }], second: true };
  find(after, 'a').node.extra = { second: true, first: [{ y: 2, x: 1 }], absent: undefined };
  find(after, 'a').node.absent = undefined;
  after.tokens[0] = { value: '#112233', type: 'color', name: '--ink' };
  assert.equal(diff(before, after), null);
  find(after, 'a').node.extra.first[0].x = 3;
  assert.deepEqual(Object.keys(diff(before, after).nodes.upsert), ['a']);
});

test('small patches keep untouched child arrays and changed fields do not alias patch data', () => {
  const before = fixture(), after = clone(before);
  find(after, 'a').node.styles.color = '#FFFFFF';
  const patch = diff(before, after), boardChildren = find(before, 'board').node.children;
  const groupChildren = find(before, 'group').node.children;
  applyPatch(before, patch);
  assert.equal(find(before, 'board').node.children, boardChildren);
  assert.equal(find(before, 'group').node.children, groupChildren);
  find(before, 'a').node.styles.color = '#000000';
  assert.equal(patch.nodes.upsert.a.styles.color, '#FFFFFF');
});

test('direct inverse matches reverse diff for compound structural edits', () => {
  for (const ops of [
    ['move_nodes', 'delete_nodes'],
    ['ungroup_nodes', 'move_nodes'],
    ['group_nodes', 'duplicate_nodes'],
    ['delete_page', 'create_page'],
    ['write_html', 'delete_nodes'],
  ]) {
    const before = fixture(), after = clone(before);
    for (const op of ops) mutate(after, op, args[op], { parse });
    const patch = diff(before, after), inverse = invert(before, patch);
    assert.deepEqual(synced(applyPatch(clone(after), inverse)), synced(applyPatch(clone(after), diff(after, before))));
  }
});

test('bulk removal restores every sibling in its original order', () => {
  const before = newFile();
  before.pages[0].children = Array.from({ length: 4000 }, (_, i) => layer(`bulk-${i}`));
  const after = clone(before);
  after.pages[0].children = [];
  const patch = diff(before, after), inverse = invert(before, patch);
  assert.equal(Object.keys(inverse.nodes.upsert).length, 4000);
  assert.deepEqual(synced(applyPatch(after, inverse)), synced(before));
});

test('selection changes skip the whole-file copy and save until flush writes them', async t => {
  const root = await fs.mkdtemp(path.resolve('.patch-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const paths = { designs: path.join(root, 'Designs'), system: path.join(root, '.sheet'), assets: path.join(root, 'Assets') };
  const ws = await createWorkspace(paths), file = fixture(), changes = [];
  await ws.putFile(file);
  ws.events.on('change', e => changes.push(e));
  const writes = t.mock.method(fs, 'writeFile');
  const designWrites = () => writes.mock.calls.filter(c => String(c.arguments[0]).startsWith(paths.designs)).length;
  for (const id of ['a', 'b', 'a']) await ws.setMeta(file.id, { selection: [id] });
  assert.equal(designWrites(), 0);
  assert.deepEqual(changes.map(e => [e.op, e.patch, e.keys]), Array(3).fill(['meta', null, ['selection']]));
  await ws.flush();
  assert.equal(designWrites(), 1);
  const reloaded = await createWorkspace(paths);
  assert.deepEqual(reloaded.getFile(file.id).selection, ['a']);
});
