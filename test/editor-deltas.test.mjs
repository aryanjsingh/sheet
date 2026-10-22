import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { startSheet } from '../src/server/main.mjs';
import { applyPatch } from '../src/core/patch.mjs';

async function server(t) {
  t.mock.method(chromium, 'launch', async () => { throw Error('No renderer in this test'); });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-deltas-'));
  const sheet = await startSheet({ port: 4381, dataDir: dir });
  t.after(async () => { await sheet.stop(); await fs.rm(dir, { recursive: true, force: true }); });
  const initial = await fetch(`${sheet.origin}/api/bootstrap`).then(r => r.json());
  const headers = { Authorization: `Bearer ${initial.token}`, 'Content-Type': 'application/json' };
  const ui = (op, args, known) => fetch(`${sheet.origin}/api/ui`, { method: 'POST', headers, body: JSON.stringify({ op, args: { fileId: initial.file.id, ...args }, ...(known ? { known } : {}) }) }).then(r => r.json());
  return { sheet, initial, ui };
}

test('editors that state their revision receive only the edits since then; others get the whole file', async t => {
  const { initial, ui } = await server(t);
  const file = structuredClone(initial.file), known = { fileId: file.id, revision: file.revision };
  const { snapshot } = await ui('rename_file', { name: 'Delta rename' }, known);
  assert.equal(snapshot.file, undefined);
  assert.deepEqual(snapshot.delta.entries.map(e => e.revision), [known.revision + 1]);
  for (const entry of snapshot.delta.entries) for (const patch of entry.patches) applyPatch(file, patch);
  assert.equal(file.name, 'Delta rename');
  const twice = await ui('rename_file', { name: 'Second' }, known);
  assert.deepEqual(twice.snapshot.delta.entries.map(e => e.revision), [known.revision + 1, known.revision + 2]);
  const legacy = await ui('rename_file', { name: 'Whole file' });
  assert.equal(legacy.snapshot.file.name, 'Whole file');
  const unknown = await ui('rename_file', { name: 'Gap' }, { fileId: file.id, revision: known.revision - 50 });
  assert.equal(unknown.snapshot.file.name, 'Gap');
  const selection = await ui('select', { nodeIds: [] }, known);
  assert.equal(selection.snapshot, null);
});

test('the live stream sends patches to editors that ask for them', async t => {
  const { sheet, initial, ui } = await server(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(`${sheet.origin}/api/events?deltas=1`, { signal: controller.signal });
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let buffer = '';
  const next = async () => {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) { const block = buffer.slice(0, end); buffer = buffer.slice(end + 2); if (block.startsWith('data: ')) return JSON.parse(block.slice(6)); continue; }
      const { value, done } = await reader.read();
      if (done) throw Error('Stream ended');
      buffer += decoder.decode(value, { stream: true });
    }
  };
  const first = await next();
  assert.equal(first.file.id, initial.file.id);
  await ui('rename_file', { name: 'Streamed' });
  let message;
  do message = await next(); while (!message.delta?.entries.length);
  assert.equal(message.file, undefined);
  assert.equal(message.delta.from, first.file.revision);
  assert.equal(message.delta.entries[0].patches[0].file.name, 'Streamed');
});
