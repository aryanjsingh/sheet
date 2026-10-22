import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PNG } from 'pngjs';
import { stageApp, targetFor, infoPlist, bundledLayout } from '../scripts/package.mjs';
import { installLocation } from '../app/updater.mjs';
import { execFileSync } from 'node:child_process';
import { pngICO } from '../scripts/app-icon.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('release staging includes all runtime inputs without development files or dependencies', async t => {
  const stage = await fs.mkdtemp(path.join(root, '.package-test-'));
  t.after(() => fs.rm(stage, { recursive: true, force: true }));
  const pkg = await stageApp(root, stage, { platform: 'win32', arch: 'x64', commit: 'test-commit' });
  assert.deepEqual((await fs.readdir(stage)).sort(), ['BUILD-INFO.json', 'app', 'cloud', 'package-lock.json', 'package.json', 'public', 'src', 'third-party']);
  assert.deepEqual(await fs.readdir(path.join(stage, 'cloud')), ['protocol.mjs']);
  const manifest = JSON.parse(await fs.readFile(path.join(stage, 'package.json'), 'utf8'));
  assert.deepEqual(manifest, { name: pkg.name, productName: 'Sheet', version: pkg.version, repository: pkg.repository, type: 'module', main: 'app/main.mjs', dependencies: pkg.dependencies });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(stage, 'BUILD-INFO.json'), 'utf8')), {
    repository: pkg.repository.url, commit: 'test-commit', version: pkg.version, standalone: true, platform: 'win32', arch: 'x64', shell: 'tauri',
  });
  assert.equal(await fs.readFile(path.join(stage, 'package-lock.json'), 'utf8'), await fs.readFile(path.join(root, 'package-lock.json'), 'utf8'));
  for (const name of ['LICENSE', 'NOTICE']) {
    const relative = path.join('third-party', 'spectrum-ui', name);
    assert.equal(await fs.readFile(path.join(stage, relative), 'utf8'), await fs.readFile(path.join(root, relative), 'utf8'), `Spectrum UI ${name} is preserved in the shipped app`);
  }
  for (const file of [manifest.main, 'src/server/main.mjs', 'src/server/browser.mjs', 'src/server/sync.mjs', 'public/index.html', 'public/app/main.mjs', 'cloud/protocol.mjs']) {
    assert.ok((await fs.stat(path.join(stage, file))).isFile(), file);
  }
  const { validId } = await import(pathToFileURL(path.join(stage, 'cloud/protocol.mjs')).href);
  assert.ok(validId('local-file'));
});

test('package targets reject cross-architecture browser and encoder bundles', () => {
  assert.deepEqual(targetFor([], 'darwin', 'arm64'), { platform: 'darwin', arch: 'arm64', shell: 'tauri' });
  assert.deepEqual(targetFor(['--arch', 'x64'], 'win32', 'x64'), { platform: 'win32', arch: 'x64', shell: 'tauri' });
  assert.deepEqual(targetFor(['--shell', 'electron', '--arch', 'arm64'], 'darwin', 'arm64'), { platform: 'darwin', arch: 'arm64', shell: 'electron' });
  assert.deepEqual(targetFor(['--shell', 'electron'], 'win32', 'x64'), { platform: 'win32', arch: 'x64', shell: 'electron' });
  assert.throws(() => targetFor(['--shell', 'qt'], 'darwin', 'arm64'), /electron or tauri/);
  assert.throws(() => targetFor(['--arch', 'arm64', '--arch', 'arm64'], 'darwin', 'arm64'), /Usage/);
  assert.throws(() => targetFor(['--arch'], 'darwin', 'arm64'), /Usage/);
  assert.throws(() => targetFor([], 'linux', 'x64'), /macOS or Windows/);
  assert.throws(() => targetFor(['--arch', 'x64'], 'darwin', 'arm64'), /x64 host/);
  assert.throws(() => targetFor(['--arch', 'arm64'], 'win32', 'arm64'), /x64 host/);
  assert.throws(() => targetFor(['--arch', 'other'], 'darwin', 'arm64'), /Architecture/);
  assert.throws(() => targetFor(['--unknown'], 'darwin', 'arm64'), /Usage/);
});

test('Rust app layouts match what the updater installs and relaunches', () => {
  const mac = bundledLayout('darwin', '/out', 'arm64');
  assert.equal(installLocation('darwin', mac.shell.split(path.sep).join('/')), '/out/Sheet.app');
  assert.equal(mac.code, path.join(mac.app, 'Contents/Resources/app'));
  assert.equal(mac.node, path.join(mac.app, 'Contents/Resources/node/bin/node'));
  const win = bundledLayout('win32', 'C:\\out', 'x64');
  assert.equal(path.basename(win.shell), 'Sheet.exe');
  assert.equal(path.dirname(win.shell), win.app);
  assert.equal(path.basename(win.app), 'Sheet-win32-x64');
  assert.equal(win.code, path.join(win.app, 'resources', 'app'));
  assert.equal(win.node, path.join(win.app, 'resources', 'node', 'node.exe'));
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

test('the Rust app bundle declares the identity and version the updater and macOS expect', async t => {
  const plist = infoPlist({ version: '9.8.7' });
  for (const entry of ['<key>CFBundleIdentifier</key><string>dev.sheet.desktop</string>', '<key>CFBundleExecutable</key><string>Sheet</string>',
    '<key>CFBundleShortVersionString</key><string>9.8.7</string>', '<key>NSAllowsLocalNetworking</key><true/>']) assert.ok(plist.includes(entry), entry);
  if (process.platform !== 'darwin') return;
  const dir = await fs.mkdtemp(path.join(root, '.plist-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'Info.plist'), plist);
  execFileSync('plutil', ['-lint', path.join(dir, 'Info.plist')]);
});
