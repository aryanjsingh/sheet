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
import { createIcon } from './app-icon.mjs';
import '../src/server/paths.mjs'; // use the project's own Chromium for rendering the icon
import { PROJECT_ROOT } from '../src/server/paths.mjs';

const build = path.join(PROJECT_ROOT, 'dist', 'build');
await fs.rm(build, { recursive: true, force: true });
await fs.mkdir(build, { recursive: true });

// 1. Render the shared app icon.
const icon = await createIcon(build, 'darwin', chromium);

// 2. The app's own code: a loader that runs the Electron entry from this project folder.
const { version } = JSON.parse(await fs.readFile(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
const stub = path.join(build, 'app');
await fs.mkdir(stub);
await fs.writeFile(path.join(stub, 'package.json'), JSON.stringify({ name: 'sheet', productName: 'Sheet', version, type: 'module', main: 'main.mjs' }, null, 2));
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
  icon, electronVersion, electronZipDir: zipDir, overwrite: true, asar: false, platform: 'darwin', arch: process.arch,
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
