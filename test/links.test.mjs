import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { selectionLink, parseReference } from '../src/core/links.mjs';
import { createWorkspace } from '../src/server/workspace.mjs';
import { sheetPaths } from '../src/server/paths.mjs';
import { createToolHandlers } from '../src/server/tools.mjs';

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-links-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const paths = sheetPaths(dir), ws = await createWorkspace(paths);
  const fileId = ws.activeFileId;
  const board = await ws.apply(fileId, 'create_artboard', { name: 'Board', styles: { width: '400px', height: '300px' } });
  const { createdNodes } = await ws.apply(fileId, 'write_html', { targetNodeId: board.id, mode: 'insert-children', html: '<div><p>Exact target</p></div>' });
  const layerId = createdNodes.at(-1).id;
  return { ws, paths, fileId, boardId: board.id, layerId };
}

test('links encode an exact file and deduplicated selection without changing IDs', () => {
  const link = selectionLink('http://127.0.0.1:4317', 'FILEABC123', ['1-a', '2-b', '1-a']);
  assert.equal(link, 'http://127.0.0.1:4317/?file=FILEABC123&node=1-a&node=2-b');
  assert.deepEqual(parseReference(link), { fileId: 'FILEABC123', nodeIds: ['1-a', '2-b'] });
  assert.deepEqual(parseReference(selectionLink('https://localhost', 'file', [], 'p-1')), { fileId: 'file', pageId: 'p-1', nodeIds: [] });
  assert.deepEqual(parseReference('https://example.test/file/FILEABC123/p-1'), { fileId: 'FILEABC123', pageId: 'p-1', nodeIds: [] });
  assert.deepEqual(parseReference(' FILEABC123 '), { fileId: 'FILEABC123', nodeIds: [] });
});

test('malformed references cannot silently open the current file', () => {
  for (const value of ['', 'not a link', 'javascript:alert(1)', 'https://example.test/', 'http://localhost/?file=&node=1-0', 'http://localhost/?file=a&file=b', 'http://localhost/?file=a&node=']) {
    assert.throws(() => parseReference(value), Error, value);
  }
});

test('links open the exact nested layer across files with overlapping layer IDs', async t => {
  const { ws, fileId, layerId } = await fixture(t);
  const pageId = ws.getFile(fileId).activePageId;
  const clone = await ws.createFile('Same node IDs', fileId);
  assert.equal(clone.pages[0].children[0].id, ws.getFile(fileId).pages[0].children[0].id);
  const target = await ws.openReference(selectionLink('http://localhost:4317', fileId, [layerId]));
  assert.equal(ws.activeFileId, fileId);
  assert.deepEqual(target, { fileId, pageId, nodeIds: [layerId] });
  assert.deepEqual(ws.getFile(fileId).selection, [layerId]);
});

test('links survive restart, rename and moving the target to another page', async t => {
  const { ws, paths, fileId, boardId, layerId } = await fixture(t);
  const link = selectionLink('http://localhost:4317', fileId, [layerId]);
  await ws.apply(fileId, 'rename_file', { name: 'Renamed file' });
  await ws.apply(fileId, 'rename_nodes', { updates: [{ nodeId: layerId, name: 'Renamed layer' }] });
  const second = await ws.apply(fileId, 'create_page', { name: 'Second page' });
  await ws.apply(fileId, 'move_nodes', { moves: [{ nodeId: boardId, parentId: second.pageId }] });
  const restored = await createWorkspace(paths);
  const target = await restored.openReference(link);
  assert.equal(target.pageId, second.pageId);
  assert.equal(restored.getFile(fileId).name, 'Renamed file');
  assert.deepEqual(restored.getFile(fileId).selection, [layerId]);
});

test('a link handles multi-selection and does not change design revision or undo history', async t => {
  const { ws, fileId, boardId, layerId } = await fixture(t);
  const before = ws.getFile(fileId).revision, undo = ws.canUndo(fileId);
  await ws.openReference(selectionLink('http://localhost', fileId, [boardId, layerId]));
  assert.deepEqual(ws.getFile(fileId).selection, [boardId, layerId]);
  assert.equal(ws.getFile(fileId).revision, before);
  assert.deepEqual(ws.canUndo(fileId), undo);
});

test('bad links leave the active file, page and selection unchanged', async t => {
  const { ws, fileId, layerId } = await fixture(t);
  await ws.createFile('Stay here');
  const before = structuredClone(ws.getFile()), tabs = ws.openTabs;
  for (const link of [selectionLink('http://localhost', 'missing', [layerId]), selectionLink('http://localhost', fileId, [layerId, 'deleted']), selectionLink('http://localhost', fileId, [], 'missing-page')]) {
    await assert.rejects(ws.openReference(link));
    assert.equal(ws.activeFileId, before.id);
    assert.deepEqual(ws.getFile(), before);
    assert.deepEqual(ws.openTabs, tabs);
  }
});

test('a deleted target fails explicitly; undo restores the original link', async t => {
  const { ws, fileId, layerId } = await fixture(t);
  const link = selectionLink('http://localhost', fileId, [layerId]);
  await ws.apply(fileId, 'delete_nodes', { nodeIds: [layerId] });
  await assert.rejects(ws.openReference(link), /Linked layer not found/);
  await ws.undo(fileId);
  assert.deepEqual((await ws.openReference(link)).nodeIds, [layerId]);
});

test('multi-selection links reject targets split across pages without partial navigation', async t => {
  const { ws, fileId, boardId, layerId } = await fixture(t);
  const other = await ws.apply(fileId, 'create_artboard', { name: 'Other board', styles: { width: '400px', height: '300px' } });
  const link = selectionLink('http://localhost', fileId, [layerId, other.id]);
  const second = await ws.apply(fileId, 'create_page', { name: 'Moved' });
  await ws.apply(fileId, 'move_nodes', { moves: [{ nodeId: boardId, parentId: second.pageId }] });
  await ws.createFile('Keep open');
  const active = ws.activeFileId;
  await assert.rejects(ws.openReference(link), /different pages/);
  assert.equal(ws.activeFileId, active);
  await assert.rejects(ws.openReference(selectionLink('http://localhost', fileId, [layerId]), ws.getFile(fileId).pages[0].id), /requested page/);
  assert.equal(ws.activeFileId, active);
});

test('open_file returns agent-ready layer references and navigates an already-open file', async t => {
  const { ws, fileId, boardId, layerId } = await fixture(t);
  const originalPage = ws.getFile(fileId).activePageId;
  const second = await ws.apply(fileId, 'create_page', { name: 'Other page' });
  await ws.setMeta(fileId, { activePageId: second.pageId });
  const { handlers } = createToolHandlers({ ws, origin: 'http://localhost:4317', browser: { layout: async () => ({}) } });
  const result = await handlers.open_file({ fileId: selectionLink('http://localhost:4317', fileId, [layerId]) });
  const header = JSON.parse(result[0].text), info = JSON.parse(result[1].text);
  assert.equal(header.file.id, fileId);
  assert.equal(info.pageId, originalPage);
  assert.deepEqual(info.selectedNodes.map(n => [n.id, n.artboardId]), [[layerId, boardId]]);
  const selected = JSON.parse((await handlers.get_selection({ fileId }))[1].text);
  assert.deepEqual(selected.selectedNodes.map(n => n.id), [layerId]);
  await handlers.open_file({ fileId, pageId: second.pageId });
  assert.equal(ws.getFile(fileId).activePageId, second.pageId);
  assert.deepEqual(ws.getFile(fileId).selection, []);
});
