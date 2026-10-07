import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PNG } from 'pngjs';
import { stageApp, targetFor } from '../scripts/package.mjs';
import { pngICO } from '../scripts/app-icon.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('release staging includes all runtime inputs without development files or dependencies', async t => {
  const stage = await fs.mkdtemp(path.join(root, '.package-test-'));
  t.after(() => fs.rm(stage, { recursive: true, force: true }));
  const pkg = await stageApp(root, stage, { platform: 'win32', arch: 'x64', commit: 'test-commit' });
  assert.deepEqual((await fs.readdir(stage)).sort(), ['BUILD-INFO.json', 'app', 'cloud', 'package-lock.json', 'package.json', 'public', 'src']);
  assert.deepEqual(await fs.readdir(path.join(stage, 'cloud')), ['protocol.mjs']);
  const manifest = JSON.parse(await fs.readFile(path.join(stage, 'package.json'), 'utf8'));
  assert.deepEqual(manifest, { name: pkg.name, productName: 'Sheet', version: pkg.version, repository: pkg.repository, type: 'module', main: 'app/main.mjs', dependencies: pkg.dependencies });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(stage, 'BUILD-INFO.json'), 'utf8')), {
    repository: pkg.repository.url, commit: 'test-commit', version: pkg.version, standalone: true, platform: 'win32', arch: 'x64',
  });
  assert.equal(await fs.readFile(path.join(stage, 'package-lock.json'), 'utf8'), await fs.readFile(path.join(root, 'package-lock.json'), 'utf8'));
  for (const file of [manifest.main, 'src/server/main.mjs', 'src/server/browser.mjs', 'src/server/sync.mjs', 'public/index.html', 'public/app/main.mjs', 'cloud/protocol.mjs']) {
    assert.ok((await fs.stat(path.join(stage, file))).isFile(), file);
  }
  const { validId } = await import(pathToFileURL(path.join(stage, 'cloud/protocol.mjs')).href);
  assert.ok(validId('local-file'));
});

test('package targets reject cross-architecture browser and encoder bundles', () => {
  assert.deepEqual(targetFor([], 'darwin', 'arm64'), { platform: 'darwin', arch: 'arm64' });
  assert.deepEqual(targetFor(['--arch', 'x64'], 'win32', 'x64'), { platform: 'win32', arch: 'x64' });
  assert.throws(() => targetFor([], 'linux', 'x64'), /macOS or Windows/);
  assert.throws(() => targetFor(['--arch', 'x64'], 'darwin', 'arm64'), /x64 host/);
  assert.throws(() => targetFor(['--arch', 'arm64'], 'win32', 'arm64'), /x64 host/);
  assert.throws(() => targetFor(['--arch', 'other'], 'darwin', 'arm64'), /Architecture/);
  assert.throws(() => targetFor(['--unknown'], 'darwin', 'arm64'), /Usage/);
});

test('Windows icon has four correctly sized PNG entries and offsets', () => {
  const images = [16, 32, 48, 256].map(size => ({ size, png: PNG.sync.write(new PNG({ width: size, height: size })) }));
  const ico = pngICO(images);
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 4);
  let offset = 70;
  for (const [i, { size, png }] of images.entries()) {
    const entry = 6 + i * 16;
    assert.equal(ico[entry], size === 256 ? 0 : size);
    assert.equal(ico[entry + 1], ico[entry]);
    assert.equal(ico.readUInt16LE(entry + 4), 1);
    assert.equal(ico.readUInt16LE(entry + 6), 32);
    assert.equal(ico.readUInt32LE(entry + 8), png.length);
    assert.equal(ico.readUInt32LE(entry + 12), offset);
    const decoded = PNG.sync.read(ico.subarray(offset, offset + png.length));
    assert.equal(decoded.width, size);
    assert.equal(decoded.height, size);
    offset += png.length;
  }
  assert.equal(offset, ico.length);
});
