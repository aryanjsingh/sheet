import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { safeFileName } from '../src/server/paths.mjs';
import { createAssets } from '../src/server/assets.mjs';

test('export names work on Windows, including device names and invalid characters', () => {
  assert.equal(safeFileName('CON.png'), '_CON.png');
  assert.equal(safeFileName('lpt1.pdf'), '_lpt1.pdf');
  assert.equal(safeFileName('COM¹.jpg'), '_COM¹.jpg');
  assert.equal(safeFileName('con .png'), '_con .png');
  assert.equal(safeFileName('cover.png'), 'cover.png');
  assert.equal(safeFileName('../a:b\u0000.png'), '..-a-b-.png');
  assert.equal(safeFileName('file. '), 'file');
  assert.equal(safeFileName('...'), 'Untitled');
});

test('local asset names follow native paths and preserve punctuation after URL decoding', async t => {
  const dir = await fs.mkdtemp(path.resolve('.assets-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'an image #1.png');
  await fs.writeFile(file, Buffer.from('image'));
  const assets = createAssets(path.join(dir, 'assets'), 'http://127.0.0.1:4317');
  const result = await assets.externalize('file', `<img src="sheet-asset://${encodeURIComponent(file)}">`);
  const url = Object.keys(result.names)[0];
  assert.equal(result.names[url], 'an image #1.png');
  assert.equal(result.html, `<img src="${url}">`);
  assert.deepEqual((await assets.read('file', url.split('/').at(-1))).bytes, Buffer.from('image'));
});
