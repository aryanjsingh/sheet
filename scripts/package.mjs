#!/usr/bin/env node
// Standalone release for this machine. No project checkout or Node install is needed to run it.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createIcon } from './app-icon.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = (command, args, options = {}) => execFileSync(command, args, { stdio: 'inherit', ...options });

export function targetFor(args, platform = process.platform, hostArch = process.arch) {
  if (!['darwin', 'win32'].includes(platform)) throw Error('Packaging requires macOS or Windows.');
  if (args.length && (args.length !== 2 || args[0] !== '--arch')) throw Error('Usage: node scripts/package.mjs [--arch arm64|x64]');
  const arch = args[1] || hostArch;
  if (!['arm64', 'x64'].includes(arch)) throw Error('Architecture must be arm64 or x64.');
  // Browser and ffmpeg installers choose the host; mixing architectures produces a broken app.
  if (arch !== hostArch) throw Error(`Build ${arch} on a ${arch} host (this Node runtime is ${hostArch}).`);
  if (platform === 'win32' && arch !== 'x64') throw Error('Windows releases require an x64 host.');
  return { platform, arch };
}

export async function stageApp(project, stage, { platform, arch, commit }) {
  const pkg = JSON.parse(await fs.readFile(path.join(project, 'package.json'), 'utf8'));
  await fs.rm(stage, { recursive: true, force: true });
  await fs.mkdir(stage, { recursive: true });
  for (const dir of ['app', 'src', 'public']) await fs.cp(path.join(project, dir), path.join(stage, dir), { recursive: true });
  await fs.mkdir(path.join(stage, 'cloud'));
  await fs.copyFile(path.join(project, 'cloud/protocol.mjs'), path.join(stage, 'cloud/protocol.mjs'));
  await fs.copyFile(path.join(project, 'package-lock.json'), path.join(stage, 'package-lock.json'));
  await fs.writeFile(path.join(stage, 'package.json'), JSON.stringify({
    name: pkg.name, productName: 'Sheet', version: pkg.version, repository: pkg.repository, type: 'module', main: 'app/main.mjs', dependencies: pkg.dependencies,
  }, null, 2) + '\n');
  await fs.writeFile(path.join(stage, 'BUILD-INFO.json'), JSON.stringify({
    repository: pkg.repository?.url || pkg.repository, commit, version: pkg.version, standalone: true, platform, arch,
  }, null, 2) + '\n');
  return pkg;
}

async function npmCLI() {
  // Invoke npm through Node: Windows cannot exec npm.cmd directly without a shell.
  const candidates = [process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    candidates.push(path.join(dir, 'node_modules/npm/bin/npm-cli.js'));
    if (process.platform !== 'win32') candidates.push(await fs.realpath(path.join(dir, 'npm')).catch(() => null));
  }
  for (const file of candidates.filter(Boolean)) if (await fs.access(file).then(() => true, () => false)) return file;
  throw Error('npm was not found. Install Node 22+ with npm to package Sheet.');
}

function zipWindows(source, output) {
  // ZipFile includes hidden files too, including the bundled browser and npm metadata.
  run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory($env:SHEET_ZIP_SOURCE, $env:SHEET_ZIP_OUTPUT, [System.IO.Compression.CompressionLevel]::Optimal, $true)'],
  { env: { ...process.env, SHEET_ZIP_SOURCE: source, SHEET_ZIP_OUTPUT: output } });
}

async function packageApp() {
  const target = targetFor(process.argv.slice(2));
  const dist = path.join(root, 'dist'), stage = path.join(dist, 'stage');
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const pkg = await stageApp(root, stage, { ...target, commit });
  const npm = await npmCLI();
  const env = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: path.join(stage, '.browsers'), npm_config_arch: target.arch, npm_config_platform: target.platform };
  delete env.FFMPEG_BIN; // the stage must carry its own encoder, even if development uses an override
  run(process.execPath, [npm, 'ci', '--omit=dev'], { cwd: stage, env });
  run(process.execPath, [npm, 'exec', '--', 'playwright', 'install', '--only-shell', 'chromium'], { cwd: stage, env });
  const require = createRequire(path.join(stage, 'package.json'));
  const binary = path.join(stage, 'node_modules/ffmpeg-static', target.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  if (!(await fs.stat(binary).then(s => s.isFile() && s.size > 0, () => false))) {
    run(process.execPath, [require.resolve('ffmpeg-static/install.js')], { cwd: stage, env });
  }
  if (!(await fs.stat(binary)).size) throw Error('ffmpeg installation produced an empty binary.');
  run(binary, ['-version'], { cwd: stage }); // check executability, not just existence

  // The staged Playwright resolves its browser independently of the development checkout.
  process.env.PLAYWRIGHT_BROWSERS_PATH = env.PLAYWRIGHT_BROWSERS_PATH;
  const { chromium } = await import(pathToFileURL(path.join(stage, 'node_modules/playwright/index.mjs')).href);
  const icon = await createIcon(path.join(dist, 'release-icon'), target.platform, chromium);
  const { packager } = await import('@electron/packager');
  const electronVersion = JSON.parse(await fs.readFile(path.join(root, 'node_modules/electron/package.json'), 'utf8')).version;
  const [out] = await packager({
    dir: stage, out: path.join(dist, 'packaged'), name: 'Sheet', executableName: 'Sheet', appBundleId: 'dev.sheet.desktop',
    appCategoryType: 'public.app-category.graphics-design', icon, electronVersion, ...target,
    overwrite: true, asar: false, prune: false,
    ignore: () => false, // keep the runtime lockfile and browser; stage contains only app inputs
  });
  const app = target.platform === 'darwin' ? path.join(out, 'Sheet.app') : out;
  const release = path.join(dist, 'release');
  await fs.mkdir(release, { recursive: true });
  const output = path.join(release, `Sheet-${pkg.version}-${target.platform === 'darwin' ? 'mac' : 'win'}-${target.arch}.zip`);
  await fs.rm(output, { force: true });
  if (target.platform === 'darwin') {
    run('codesign', ['--force', '--deep', '-s', '-', app]);
    run('ditto', ['-c', '-k', '--keepParent', app, output]);
  } else zipWindows(app, output);
  console.log(`${output} (${((await fs.stat(output)).size / 1024 / 1024).toFixed(1)} MB)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await packageApp().catch(e => { console.error(e.message); process.exitCode = 1; });
}
