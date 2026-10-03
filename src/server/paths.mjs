// Where Sheet keeps your data: one folder you can open in Finder (default ~/Sheet).
//   Designs/   one .json per design file
//   Assets/    images used in designs, per file
//   Exports/   PNG / PDF / video exports
//   Backups/   a daily copy of Designs (last 14 days)
//   .sheet/    internal: editor token, font cache, open-file state
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_DATA_DIR = path.join(os.homedir(), 'Sheet'); // not ~/Documents, which needs a macOS permission prompt

// Headless Chromium lives inside the project (see npm run setup), not in ~/Library/Caches.
const localBrowsers = path.join(PROJECT_ROOT, '.browsers');
if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
  try { await fs.access(localBrowsers); process.env.PLAYWRIGHT_BROWSERS_PATH = localBrowsers; } catch {}
}

// Exports must also be valid Windows names, including device names such as CON.png.
export function safeFileName(name) {
  const safe = String(name).replace(/[/\\:*?"<>|\x00-\x1f]+/g, '-').slice(0, 120).replace(/[. ]+$/, '') || 'Untitled';
  return /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[. ]|$)/i.test(safe) ? `_${safe}` : safe;
}

export function sheetPaths(dataDir = process.env.SHEET_DATA_DIR || DEFAULT_DATA_DIR) {
  return {
    root: dataDir,
    designs: path.join(dataDir, 'Designs'),
    assets: path.join(dataDir, 'Assets'),
    exports: path.join(dataDir, 'Exports'),
    backups: path.join(dataDir, 'Backups'),
    system: path.join(dataDir, '.sheet'),
  };
}

const README = `This folder holds everything Sheet saves.

Designs/   your design files, one .json each (named after the design)
Assets/    images used in your designs
Exports/   PNG, JPG, PDF and video exports
Backups/   a copy of Designs from each of the last 14 days you opened Sheet

To restore a backup, quit Sheet and copy files from Backups/<date>/ into Designs/.
The hidden .sheet/ folder is Sheet's own state (safe to leave alone).
`;

export async function prepareDataDir(paths) {
  for (const dir of [paths.designs, paths.assets, paths.exports, paths.backups, paths.system]) await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(paths.root, 'README.txt'), README).catch(() => {});
  await dailyBackup(paths);
}

async function dailyBackup(paths) {
  const d = new Date(), today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const target = path.join(paths.backups, today);
  const designs = (await fs.readdir(paths.designs)).filter(n => n.endsWith('.json'));
  if (designs.length && !(await exists(target))) await fs.cp(paths.designs, target, { recursive: true });
  const days = (await fs.readdir(paths.backups)).filter(n => /^\d{4}-\d{2}-\d{2}$/.test(n)).sort();
  for (const day of days.slice(0, Math.max(0, days.length - 14))) await fs.rm(path.join(paths.backups, day), { recursive: true, force: true });
}

const exists = p => fs.access(p).then(() => true, () => false);
