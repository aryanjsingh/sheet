#!/usr/bin/env node
// Standalone release for this machine. No project checkout or Node install is needed to run it.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createIcon } from './app-icon.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = (command, args, options = {}) => execFileSync(command, args, { stdio: 'inherit', ...options });

const USAGE = 'Usage: node scripts/package.mjs [--arch arm64|x64] [--shell electron|tauri]';
// The Node runtime the Rust (Tauri) app carries; Electron builds use Electron's own.
const NODE_MAJOR = 24;

export function targetFor(args, platform = process.platform, hostArch = process.arch) {
  if (!['darwin', 'win32'].includes(platform)) throw Error('Packaging requires macOS or Windows.');
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = { '--arch': 'arch', '--shell': 'shell' }[args[i]];
    if (!name || args[i + 1] === undefined || name in options) throw Error(USAGE);
    options[name] = args[i + 1];
  }
  // Releases ship the Rust (Tauri) app; --shell electron still builds the older Electron app.
  const arch = options.arch || hostArch, shell = options.shell || 'tauri';
  if (!['electron', 'tauri'].includes(shell)) throw Error('Shell must be electron or tauri.');
  if (!['arm64', 'x64'].includes(arch)) throw Error('Architecture must be arm64 or x64.');
  // Browser and ffmpeg installers choose the host; mixing architectures produces a broken app.
  if (arch !== hostArch) throw Error(`Build ${arch} on a ${arch} host (this Node runtime is ${hostArch}).`);
  if (platform === 'win32' && arch !== 'x64') throw Error('Windows releases require an x64 host.');
  return { platform, arch, shell };
}

export async function stageApp(project, stage, { platform, arch, commit, shell = 'tauri' }) {
  const pkg = JSON.parse(await fs.readFile(path.join(project, 'package.json'), 'utf8'));
  await fs.rm(stage, { recursive: true, force: true });
  await fs.mkdir(stage, { recursive: true });
  for (const dir of ['app', 'src', 'public', 'third-party']) await fs.cp(path.join(project, dir), path.join(stage, dir), { recursive: true });
  await fs.mkdir(path.join(stage, 'cloud'));
  await fs.copyFile(path.join(project, 'cloud/protocol.mjs'), path.join(stage, 'cloud/protocol.mjs'));
  await fs.copyFile(path.join(project, 'package-lock.json'), path.join(stage, 'package-lock.json'));
  await fs.writeFile(path.join(stage, 'package.json'), JSON.stringify({
    name: pkg.name, productName: 'Sheet', version: pkg.version, repository: pkg.repository, type: 'module', main: 'app/main.mjs', dependencies: pkg.dependencies,
  }, null, 2) + '\n');
  await fs.writeFile(path.join(stage, 'BUILD-INFO.json'), JSON.stringify({
    repository: pkg.repository?.url || pkg.repository, commit, version: pkg.version, standalone: true, platform, arch, shell,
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

// An official Node build (no Homebrew libraries), checked against nodejs.org's published checksum.
async function nodeRuntime(platform, arch, cache) {
  let version = process.env.SHEET_NODE_VERSION;
  if (!version) {
    const releases = await fetch('https://nodejs.org/dist/index.json', { signal: AbortSignal.timeout(30000) }).then(r => r.json());
    version = releases.find(r => r.lts && r.version.startsWith(`v${NODE_MAJOR}.`))?.version;
    if (!version) throw Error(`No Node ${NODE_MAJOR} LTS release was found on nodejs.org.`);
  }
  const os = platform === 'win32' ? 'win' : 'darwin', archive = platform === 'win32' ? 'zip' : 'tar.gz';
  const name = `node-${version}-${os}-${arch}`, tarball = path.join(cache, `${name}.${archive}`);
  await fs.mkdir(cache, { recursive: true });
  const sums = await fetch(`https://nodejs.org/dist/${version}/SHASUMS256.txt`, { signal: AbortSignal.timeout(30000) }).then(r => r.ok ? r.text() : Promise.reject(Error(`Node ${version} checksums are unavailable.`)));
  const expected = sums.split('\n').find(line => line.endsWith(`  ${name}.${archive}`))?.split(' ')[0];
  if (!expected) throw Error(`Node ${version} has no build for ${os}-${arch}.`);
  const digest = file => fs.readFile(file).then(bytes => createHash('sha256').update(bytes).digest('hex'), () => null);
  if (await digest(tarball) !== expected) {
    const response = await fetch(`https://nodejs.org/dist/${version}/${name}.${archive}`, { signal: AbortSignal.timeout(600000) });
    if (!response.ok) throw Error(`Node ${version} could not be downloaded (HTTP ${response.status}).`);
    await fs.writeFile(tarball, Buffer.from(await response.arrayBuffer()));
    if (await digest(tarball) !== expected) throw Error(`The Node ${version} download did not match its published checksum.`);
  }
  await fs.rm(path.join(cache, name), { recursive: true, force: true });
  // Windows' own tar (bsdtar, not Git's GNU tar) also reads zip archives.
  const binary = platform === 'win32' ? 'node.exe' : 'bin/node';
  const tar = platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  run(tar, ['-xf', tarball, '-C', cache, `${name}/${binary}`, `${name}/LICENSE`]);
  return { version, binary: path.join(cache, name, binary), license: path.join(cache, name, 'LICENSE') };
}

export function infoPlist({ version }) {
  const entries = {
    CFBundleName: 'Sheet', CFBundleDisplayName: 'Sheet', CFBundleIdentifier: 'dev.sheet.desktop', CFBundleExecutable: 'Sheet',
    CFBundleIconFile: 'Sheet.icns', CFBundlePackageType: 'APPL', CFBundleShortVersionString: version, CFBundleVersion: version,
    CFBundleInfoDictionaryVersion: '6.0', LSMinimumSystemVersion: '12.0', LSApplicationCategoryType: 'public.app-category.graphics-design',
    NSHighResolutionCapable: true, NSSupportsAutomaticGraphicsSwitching: true,
  };
  const value = v => v === true ? '<true/>' : `<string>${String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;')}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${Object.entries(entries).map(([k, v]) => `  <key>${k}</key>${value(v)}`).join('\n')}
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict>
</plist>
`;
}

// The Rust shell plus the app code and Node, in the layout the updater expects from any release
// (see bundledLayout). The Windows icon is built into Sheet.exe from desktop/icons/icon.ico.
async function tauriApp({ stage, out, version, platform, arch, icon, cache }) {
  run('cargo', ['build', '--release', '--locked'], { cwd: path.join(root, 'desktop') });
  const node = await nodeRuntime(platform, arch, cache);
  const layout = bundledLayout(platform, out, arch);
  await fs.rm(layout.app, { recursive: true, force: true });
  await fs.mkdir(path.dirname(layout.shell), { recursive: true });
  await fs.mkdir(path.dirname(layout.node), { recursive: true });
  await fs.copyFile(path.join(root, 'desktop/target/release', platform === 'win32' ? 'sheet-desktop.exe' : 'sheet-desktop'), layout.shell);
  await fs.rename(stage, layout.code);
  await fs.copyFile(node.binary, layout.node);
  await fs.copyFile(node.license, path.join(path.dirname(layout.node), 'LICENSE'));
  if (platform === 'darwin') {
    await fs.chmod(layout.shell, 0o755);
    await fs.chmod(layout.node, 0o755);
    await fs.copyFile(icon, path.join(layout.resources, 'Sheet.icns'));
    await fs.writeFile(path.join(layout.app, 'Contents/Info.plist'), infoPlist({ version }));
    await fs.writeFile(path.join(layout.app, 'Contents/PkgInfo'), 'APPL????');
  }
  run(layout.node, ['-e', 'process.exit(0)']); // check executability for this arch
  console.log(`Bundled Node ${node.version}`);
  return layout.app;
}

// Where a Rust app keeps its parts. desktop/src/platform.rs finds them the same way.
export function bundledLayout(platform, out, arch) {
  if (platform === 'win32') {
    const app = path.join(out, `Sheet-win32-${arch}`), resources = path.join(app, 'resources');
    return { app, resources, shell: path.join(app, 'Sheet.exe'), code: path.join(resources, 'app'), node: path.join(resources, 'node', 'node.exe') };
  }
  const app = path.join(out, 'Sheet.app'), resources = path.join(app, 'Contents', 'Resources');
  return { app, resources, shell: path.join(app, 'Contents', 'MacOS', 'Sheet'), code: path.join(resources, 'app'), node: path.join(resources, 'node', 'bin', 'node') };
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
  const app = target.shell === 'tauri'
    ? await tauriApp({ stage, out: path.join(dist, 'packaged'), version: pkg.version, platform: target.platform, arch: target.arch, icon, cache: path.join(dist, 'node-runtime') })
    : await electronApp({ stage, dist, icon, target });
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

async function electronApp({ stage, dist, icon, target }) {
  const { packager } = await import('@electron/packager');
  const electronVersion = JSON.parse(await fs.readFile(path.join(root, 'node_modules/electron/package.json'), 'utf8')).version;
  const [out] = await packager({
    dir: stage, out: path.join(dist, 'packaged'), name: 'Sheet', executableName: 'Sheet', appBundleId: 'dev.sheet.desktop',
    appCategoryType: 'public.app-category.graphics-design', icon, electronVersion, platform: target.platform, arch: target.arch,
    overwrite: true, asar: false, prune: false,
    ignore: () => false, // keep the runtime lockfile and browser; stage contains only app inputs
  });
  return target.platform === 'darwin' ? path.join(out, 'Sheet.app') : out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await packageApp().catch(e => { console.error(e.message); process.exitCode = 1; });
}
