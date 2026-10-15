import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { camel, parseDeclarations } from '../src/core/css.mjs';

const source = await fs.readFile(new URL('../public/app/inspector.mjs', import.meta.url), 'utf8');
const start = source.indexOf('  // CSS + comments');
const handlers = source.slice(start, source.indexOf("  q('#comment-post')", start));
const tick = () => new Promise(resolve => setImmediate(resolve));

function inspector() {
  const { document, window } = parseHTML('<html><body><aside><textarea id="css-editor">color: red;</textarea><button id="css-apply">Apply</button><button id="css-copy">Copy</button></aside></body></html>');
  const editor = document.querySelector('#css-editor'), requests = [], errors = [];
  // Linkedom does not implement defaultValue; preserve the browser's initial baseline.
  editor.defaultValue = editor.value;
  Object.defineProperty(document, 'activeElement', { value: editor });
  vm.runInNewContext(handlers, {
    q: selector => document.querySelector(selector), n: { id: 'node', styles: { color: 'red' } },
    camel, parseDeclarations, copy() {},
    ui: (op, args) => new Promise((resolve, reject) => requests.push({ op, args, resolve, reject })),
    fail: error => errors.push(error.message),
  });
  return {
    editor, requests, errors,
    apply() { const event = new window.Event('keydown'); Object.assign(event, { key: 'Enter', metaKey: true }); editor.dispatchEvent(event); },
  };
}

test('keyboard CSS Apply advances the saved baseline without requiring an inspector redraw', async () => {
  const ui = inspector();
  ui.editor.value = 'color: blue;';
  ui.apply();
  assert.equal(ui.requests[0].op, 'update_styles');
  assert.equal(ui.requests[0].args.updates[0].styles.color, 'blue');
  assert.equal(ui.editor.defaultValue, 'color: red;', 'pending Apply remains dirty');
  ui.requests[0].resolve();
  await tick();
  assert.equal(ui.editor.value, 'color: blue;');
  assert.equal(ui.editor.defaultValue, ui.editor.value, 'Reload can recognize the successfully applied draft');
  assert.deepEqual(ui.errors, []);
});

test('a rejected CSS Apply preserves the draft and its previous saved baseline', async () => {
  const ui = inspector();
  ui.editor.value = 'color: blue;';
  ui.apply();
  ui.requests[0].reject(Error('Save failed'));
  await tick();
  assert.equal(ui.editor.value, 'color: blue;');
  assert.equal(ui.editor.defaultValue, 'color: red;');
  assert.deepEqual(ui.errors, ['Save failed']);
});

test('edits typed while CSS Apply is pending stay dirty until their own successful Apply', async () => {
  const ui = inspector();
  ui.editor.value = 'color: blue;';
  ui.apply();
  ui.editor.value = 'color: green;';
  ui.requests[0].resolve();
  await tick();
  assert.equal(ui.editor.value, 'color: green;');
  assert.equal(ui.editor.defaultValue, 'color: blue;');
  ui.apply();
  ui.requests[1].resolve();
  await tick();
  assert.equal(ui.editor.defaultValue, ui.editor.value);
});

test('a late earlier Apply response cannot replace the baseline of a newer successful Apply', async () => {
  const ui = inspector();
  ui.editor.value = 'color: blue;'; ui.apply();
  ui.editor.value = 'color: green;'; ui.apply();
  ui.requests[1].resolve();
  await tick();
  ui.requests[0].resolve();
  await tick();
  assert.equal(ui.editor.value, 'color: green;');
  assert.equal(ui.editor.defaultValue, 'color: green;');
});
