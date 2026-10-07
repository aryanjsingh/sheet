import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { installLocation, prepareUpdate, launchUpdate } from '../app/updater.mjs';

const native = ['darwin', 'win32'].includes(process.platform);

test('updates install over the running app bundle or folder, never a translocated copy', () => {
  assert.equal(installLocation('darwin', '/Applications/Sheet.app/Contents/MacOS/Sheet'), '/Applications/Sheet.app');
  assert.equal(installLocation('win32', 'C:\\Users\\me\\Sheet-win32-x64\\Sheet.exe'), 'C:\\Users\\me\\Sheet-win32-x64');
  assert.throws(() => installLocation('darwin', '/private/var/folders/x/AppTranslocation/ABC/d/Sheet.app/Contents/MacOS/Sheet'), /Applications folder/);
  assert.throws(() => installLocation('darwin', '/Users/me/project/node_modules/electron/dist/Electron'), /Sheet\.app/);
  assert.throws(() => installLocation('linux', '/opt/sheet/sheet'), /macOS and Windows/);
});

test('the swap script receives every path as a separate argument', () => {
  const calls = [];
  const spawnImpl = (command, args, options) => { calls.push({ command, args, options }); return { unref() {} }; };
  const plan = { target: '/A/Sheet.app', replacement: '/A/.u/new/Sheet.app', backup: '/A/.u/previous', staging: '/A/.u', workDir: '/tmp/w', script: '/tmp/w/install-update.sh' };
  launchUpdate({ ...plan, platform: 'darwin' }, { pid: 7, log: '/d/update.log', spawnImpl });
  assert.equal(calls[0].command, '/bin/sh');
  assert.deepEqual(calls[0].args, ['/tmp/w/install-update.sh', '7', '/A/Sheet.app', '/A/.u/new/Sheet.app', '/A/.u/previous', '/A/.u', '/tmp/w', '/d/update.log', 'launch']);
  assert.equal(calls[0].options.detached, true);
  launchUpdate({ ...plan, platform: 'win32', script: 'C:\\w\\install-update.ps1' }, { pid: 7, log: 'C:\\d\\update.log', relaunch: false, spawnImpl });
  assert.equal(calls[1].command, 'powershell.exe');
  assert.deepEqual(calls[1].args.slice(-4), ['-Log', 'C:\\d\\update.log', '-Launch', 'skip']);
  assert.ok(calls[1].args.includes('-File'));
});

async function fakeApp(folder, version) {
  const mac = process.platform === 'darwin';
  const app = path.join(folder, mac ? 'Sheet.app' : 'Sheet-win32-x64');
  const resources = path.join(app, mac ? 'Contents/Resources/app' : 'resources/app');
  await fs.mkdir(resources, { recursive: true });
  if (mac) { await fs.mkdir(path.join(app, 'Contents/MacOS'), { recursive: true }); await fs.writeFile(path.join(app, 'Contents/MacOS/Sheet'), '#!/bin/sh\n', { mode: 0o755 }); }
  else await fs.writeFile(path.join(app, 'Sheet.exe'), 'exe');
  await fs.writeFile(path.join(resources, 'BUILD-INFO.json'), JSON.stringify({ version, standalone: true, platform: process.platform, arch: process.arch }));
  await fs.writeFile(path.join(resources, `only-in-${version}.txt`), version);
  return app;
}

function zip(app, output) {
  if (process.platform === 'darwin') execFileSync('ditto', ['-c', '-k', '--keepParent', app, output]);
  else execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory($env:SRC, $env:OUT, [System.IO.Compression.CompressionLevel]::Fastest, $true)'],
  { env: { ...process.env, SRC: app, OUT: output } });
}

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-updater-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const installed = await fakeApp(path.join(root, 'Applications'), '1.1.5');
  const archive = path.join(root, 'Sheet-1.2.0.zip');
  zip(await fakeApp(path.join(root, 'build'), '1.2.0'), archive);
  const workDir = path.join(root, 'work');
  await fs.mkdir(workDir);
  const executable = process.platform === 'darwin' ? path.join(installed, 'Contents/MacOS/Sheet') : path.join(installed, 'Sheet.exe');
  const resources = path.join(installed, process.platform === 'darwin' ? 'Contents/Resources/app' : 'resources/app');
  return { root, installed, archive, workDir, executable, resources };
}

const leftovers = async folder => (await fs.readdir(folder)).filter(name => name.startsWith('.sheet-update-'));

test('archives for another version are rejected without touching the installed app', { skip: !native }, async t => {
  const { installed, archive, workDir, executable, resources } = await setup(t);
  await assert.rejects(prepareUpdate({ archive, version: '1.3.0', workDir, executable }), /not Sheet 1\.3\.0/);
  await fs.writeFile(path.join(workDir, 'broken.zip'), 'not a zip');
  await assert.rejects(prepareUpdate({ archive: path.join(workDir, 'broken.zip'), version: '1.2.0', workDir, executable }), /could not be unpacked/);
  assert.deepEqual(await leftovers(path.dirname(installed)), []);
  assert.equal(JSON.parse(await fs.readFile(path.join(resources, 'BUILD-INFO.json'), 'utf8')).version, '1.1.5');
});

test('after Sheet exits, the verified version replaces the installed app in place', { skip: !native, timeout: 60_000 }, async t => {
  const { root, installed, archive, workDir, executable, resources } = await setup(t);
  const plan = await prepareUpdate({ archive, version: '1.2.0', workDir, executable });
  assert.equal(plan.target, installed);
  assert.equal(path.dirname(plan.staging), path.dirname(installed), 'the swap is a rename on the same volume');
  const running = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { stdio: 'ignore' });
  const exited = new Promise(resolve => running.once('exit', resolve));
  const log = path.join(root, 'update.log'), output = path.join(root, 'script-output.txt');
  // Keep the script's own output so a failure on CI shows why the swap did not happen.
  const outputFile = await fs.open(output, 'w');
  t.after(() => outputFile.close().catch(() => {}));
  const spawnImpl = (command, args, options) => spawn(command, args, { ...options, stdio: ['ignore', outputFile.fd, outputFile.fd] });
  launchUpdate(plan, { pid: running.pid, log, relaunch: false, spawnImpl });
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(JSON.parse(await fs.readFile(path.join(resources, 'BUILD-INFO.json'), 'utf8')).version, '1.1.5', 'nothing changes while Sheet runs');
  await exited;
  const finished = text => /installed|not installed|could not/.test(text);
  for (let i = 0; i < 450 && !finished(await fs.readFile(log, 'utf8').catch(() => '')); i++) await new Promise(resolve => setTimeout(resolve, 100));
  for (let i = 0; i < 100 && (await leftovers(path.dirname(installed))).length; i++) await new Promise(resolve => setTimeout(resolve, 100));
  const details = `log:\n${await fs.readFile(log, 'utf8').catch(() => '(none)')}\nscript output:\n${await fs.readFile(output, 'utf8').catch(() => '(none)')}`;
  assert.match(await fs.readFile(log, 'utf8').catch(() => ''), /installed \S/, details);
  assert.equal(JSON.parse(await fs.readFile(path.join(resources, 'BUILD-INFO.json'), 'utf8')).version, '1.2.0');
  await fs.access(path.join(resources, 'only-in-1.2.0.txt'));
  await assert.rejects(fs.access(path.join(resources, 'only-in-1.1.5.txt')), 'no files from the old version remain');
  assert.deepEqual(await leftovers(path.dirname(installed)), []);
  await assert.rejects(fs.access(workDir));
});
