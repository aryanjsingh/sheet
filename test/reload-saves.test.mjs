import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { newFile, locate } from '../src/core/document.mjs';

const source = (await fs.readFile(new URL('../public/app/store.mjs', import.meta.url), 'utf8'))
  .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
const canvasSource = await fs.readFile(new URL('../public/app/canvas.mjs', import.meta.url), 'utf8');
const turn = () => new Promise(resolve => setImmediate(resolve));

function saves() {
  const requests = [];
  const context = {
    locate, setTimeout, clearTimeout,
    fetch: (path, options) => new Promise(resolve => requests.push({ body: JSON.parse(options.body), resolve: (ok = true) => resolve({ ok, json: async () => ok ? { result: {} } : { error: 'Disk is full' } }) })),
  };
  vm.runInNewContext(source + '\nglobalThis.client = { store, ui, select, pendingWriteCheckpoint, flushPendingWrites };', context);
  const client = context.client;
  client.store.file = newFile('Reload test');
  client.store.file.pages[0].children.push({ id: '1-0', type: 'artboard', children: [] });
  return { ...client, requests };
}

test('reload waits for existing and follow-up writes, and flushes selection without waiting for its debounce', async () => {
  const c = saves();
  const initial = c.ui('update_styles').then(() => c.ui('set_text_content'));
  c.select(['1-0']);
  let finished = false;
  const drain = c.flushPendingWrites().then(() => { finished = true; });
  assert.deepEqual(c.requests.map(request => request.body.op), ['update_styles', 'select']);
  assert.deepEqual(c.requests[1].body.args.nodeIds, ['1-0']);
  c.requests[0].resolve();
  c.requests[1].resolve();
  await turn();
  assert.equal(c.requests[2].body.op, 'set_text_content');
  assert.equal(finished, false);
  c.requests[2].resolve();
  await Promise.all([initial, drain]);
  assert.equal(finished, true);
});

test('a save error caught by an editor before the final drain still blocks reload', async () => {
  const c = saves();
  const checkpoint = c.pendingWriteCheckpoint();
  const request = c.ui('update_styles').catch(() => {});
  c.requests[0].resolve(false);
  await request;
  await assert.rejects(c.flushPendingWrites({ since: checkpoint }), /Disk is full/);
  await c.flushPendingWrites(); // an old, already reported error is not a permanent reload lock
});

test('reload detects a pending write failure and times out without cancelling the save', async () => {
  const c = saves();
  const write = c.ui('update_styles').catch(() => {});
  const drain = c.flushPendingWrites();
  c.requests[0].resolve(false);
  await assert.rejects(drain, /Disk is full/);
  await write;
  const slow = c.ui('rename_node');
  await assert.rejects(c.flushPendingWrites({ timeoutMs: 5 }), /Saving is taking longer/);
  c.requests[1].resolve();
  await slow;
  await c.flushPendingWrites();
});

test('strict inline text save restores the editable draft when saving fails', async () => {
  const el = { innerText: 'Unsaved draft', contentEditable: 'plaintext-only', removeEventListener() {}, addEventListener() {}, focus() { this.focused = true; } };
  const context = { editing: { id: 'text', el, original: 'Before' }, ui: async () => { throw Error('Disk is full'); }, onEditKey() {}, drawOverlay() {}, fail() { assert.fail('strict saves must propagate'); } };
  const part = canvasSource.slice(canvasSource.indexOf('export async function finishEditing('), canvasSource.indexOf('export const isEditing'));
  vm.runInNewContext(part.replace('export ', '') + '\nglobalThis.save = finishEditing;', context);
  await assert.rejects(context.save({ strict: true }), /Disk is full/);
  assert.equal(context.editing.el, el);
  assert.equal(el.innerText, 'Unsaved draft');
  assert.equal(el.contentEditable, 'plaintext-only');
  assert.equal(el.focused, true);
});

test('strict pen save restores the uncommitted path when saving fails', async () => {
  const svg = { remove() { this.removed = true; } };
  const pen = { points: [{ x: 0, y: 0 }, { x: 10, y: 20 }], board: { id: 'board', styles: {} }, svg };
  const context = { pen, penPath: () => 'M0 0L10 20', ui: async () => { throw Error('Disk is full'); }, world: { append(value) { value.restored = true; } }, drawPen() {}, fail() { assert.fail('strict saves must propagate'); }, setTool() {} };
  const start = canvasSource.indexOf('export async function finishPen(');
  const part = canvasSource.slice(start, canvasSource.indexOf("addEventListener('keydown'", start));
  vm.runInNewContext(part.replace('export ', '') + '\nglobalThis.save = finishPen;', context);
  await assert.rejects(context.save(false, { strict: true }), /Disk is full/);
  assert.equal(context.pen.points, pen.points);
  assert.equal(context.pen.svg, svg);
  assert.equal(svg.restored, true);
});
