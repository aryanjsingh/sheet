#!/usr/bin/env node
// Builds Sheet.app and installs it in ~/Applications:  npm run build:app
// The app is a thin Electron shell: it runs this project's code in place, so editing the code
// needs no rebuild. Rebuild only if you move this folder or update Electron.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { packager } from '@electron/packager';
import '../src/server/paths.mjs'; // use the project's own Chromium for rendering the icon
import { PROJECT_ROOT } from '../src/server/paths.mjs';

const build = path.join(PROJECT_ROOT, 'dist', 'build');
await fs.rm(build, { recursive: true, force: true });
await fs.mkdir(build, { recursive: true });

// 1. Icon: a dark squircle holding a folded sheet with a vermilion corner.
const iconSVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3A3531"/><stop offset="1" stop-color="#1B1A19"/></linearGradient>
    <linearGradient id="sheet" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#F7F3EE"/><stop offset="1" stop-color="#E6DFD6"/></linearGradient>
    <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="18" stdDeviation="22" flood-color="#000" flood-opacity="0.45"/></filter>
  </defs>
  <rect x="100" y="100" width="824" height="824" rx="185" fill="url(#bg)"/>
  <rect x="101" y="101" width="822" height="822" rx="184" fill="none" stroke="#FFFFFF" stroke-opacity="0.08" stroke-width="2"/>
  <g filter="url(#shadow)">
    <path d="M330 250h270l150 150v334a40 40 0 0 1-40 40H330a40 40 0 0 1-40-40V290a40 40 0 0 1 40-40Z" fill="url(#sheet)"/>
    <path d="M600 250v110a40 40 0 0 0 40 40h110Z" fill="#FF5A36"/>
  </g>
  <rect x="360" y="470" width="220" height="30" rx="15" fill="#242220"/>
  <rect x="360" y="535" width="300" height="22" rx="11" fill="#A39A90"/>
  <rect x="360" y="585" width="260" height="22" rx="11" fill="#A39A90"/>
  <rect x="360" y="635" width="170" height="22" rx="11" fill="#A39A90"/>
</svg>`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1024, height: 1024 } });
await page.setContent(`<body style="margin:0;background:transparent">${iconSVG}</body>`);
const png = path.join(build, 'icon-1024.png');
await page.screenshot({ path: png, omitBackground: true });
await browser.close();
const iconset = path.join(build, 'Sheet.iconset');
await fs.mkdir(iconset);
for (const size of [16, 32, 128, 256, 512]) for (const scale of [1, 2]) {
  const px = size * scale;
  execFileSync('sips', ['-z', String(px), String(px), png, '--out', path.join(iconset, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`)], { stdio: 'ignore' });
}
execFileSync('iconutil', ['-c', 'icns', iconset, '-o', path.join(build, 'Sheet.icns')]);

// 2. The app's own code: a loader that runs the Electron entry from this project folder.
const stub = path.join(build, 'app');
await fs.mkdir(stub);
await fs.writeFile(path.join(stub, 'package.json'), JSON.stringify({ name: 'sheet', productName: 'Sheet', version: '1.0.0', type: 'module', main: 'main.mjs' }, null, 2));
await fs.writeFile(path.join(stub, 'main.mjs'), `// Sheet.app loader: runs Sheet from ${PROJECT_ROOT}
import { app, dialog } from 'electron';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
const entry = ${JSON.stringify(path.join(PROJECT_ROOT, 'app', 'main.mjs'))};
if (!fs.existsSync(entry)) {
  app.whenReady().then(() => { dialog.showErrorBox('Sheet', 'Sheet\\'s project folder was not found at\\n' + ${JSON.stringify(PROJECT_ROOT)} + '\\n\\nRun "npm run build:app" from the folder\\'s new location.'); app.exit(1); });
} else await import(pathToFileURL(entry).href);
`);

// 3. Package with the project's Electron and install into ~/Applications.
const electronVersion = JSON.parse(await fs.readFile(path.join(PROJECT_ROOT, 'node_modules/electron/package.json'), 'utf8')).version;
// Packager wants Electron as a zip; make one from the project's own copy (no download).
const zipDir = path.join(PROJECT_ROOT, 'dist', 'electron-zip');
const zip = path.join(zipDir, `electron-v${electronVersion}-darwin-${process.arch}.zip`);
if (!(await fs.access(zip).then(() => true, () => false))) {
  await fs.mkdir(zipDir, { recursive: true });
  execFileSync('ditto', ['-c', '-k', '--norsrc', '--noextattr', '--noqtn', '.', zip], { cwd: path.join(PROJECT_ROOT, 'node_modules/electron/dist') });
}
const [out] = await packager({
  dir: stub, out: path.join(build, 'out'), name: 'Sheet', executableName: 'Sheet', appBundleId: 'dev.sheet.desktop', appCategoryType: 'public.app-category.graphics-design',
  icon: path.join(build, 'Sheet.icns'), electronVersion, electronZipDir: zipDir, overwrite: true, asar: false, platform: 'darwin', arch: process.arch,
  prune: false,
});
const built = path.join(out, 'Sheet.app');
execFileSync('codesign', ['--force', '--deep', '--sign', '-', built]); // ad-hoc signature so macOS runs it
const target = path.join(os.homedir(), 'Applications', 'Sheet.app');
await fs.mkdir(path.dirname(target), { recursive: true });
await fs.rm(target, { recursive: true, force: true });
execFileSync('ditto', [built, target]);
await fs.rm(path.join(build, 'out'), { recursive: true, force: true });
console.log(`Installed ${target}`);
