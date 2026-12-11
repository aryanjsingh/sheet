#!/usr/bin/env node
// Migrate legacy single-team files, logs, tombstones, and assets into a Supabase team workspace + Storage.
// Usage: node cloud/migrate-to-team.mjs <team-uuid> [source-data-dir]
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSupabase, validUuid } from './supabase.mjs';
import { validId, validAsset } from './protocol.mjs';

const teamId = process.argv[2];
const dataDir = path.resolve(process.argv[3] || process.env.SHEET_CLOUD_DATA || '/srv/sheet/data');

if (!validUuid(teamId)) {
  console.error('Usage: node cloud/migrate-to-team.mjs <team-uuid> [data-dir]');
  process.exit(1);
}
const sb = createSupabase();
if (!sb) {
  console.error('SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY must be set.');
  process.exit(1);
}

const mime = {
  png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', avif: 'image/avif', woff2: 'font/woff2', woff: 'font/woff',
  ttf: 'font/ttf', otf: 'font/otf',
};

const targetDir = path.join(dataDir, 'teams', teamId);
for (const sub of ['files', 'log', 'trash', 'assets']) {
  await fs.mkdir(path.join(targetDir, sub), { recursive: true });
}

let filesCopied = 0, assetsCopied = 0;

// 1. Tombstones
const tombSrc = path.join(dataDir, 'tombstones.json');
try {
  const bytes = await fs.readFile(tombSrc);
  await fs.writeFile(path.join(targetDir, 'tombstones.json'), bytes);
  await sb.storage.putObject(`teams/${teamId}/tombstones.json`, bytes, 'application/json');
} catch (e) {
  if (e.code !== 'ENOENT') throw e;
}

// 2. Design snapshots + logs
const filesSrc = path.join(dataDir, 'files');
for (const name of await fs.readdir(filesSrc).catch(() => [])) {
  if (!name.endsWith('.json') || !validId(name.slice(0, -5))) continue;
  const id = name.slice(0, -5);
  const bytes = await fs.readFile(path.join(filesSrc, name));
  await fs.writeFile(path.join(targetDir, 'files', name), bytes);
  await sb.storage.putObject(`teams/${teamId}/files/${name}`, bytes, 'application/json');
  const logSrc = path.join(dataDir, 'log', `${id}.jsonl`);
  try {
    const logBytes = await fs.readFile(logSrc);
    await fs.writeFile(path.join(targetDir, 'log', `${id}.jsonl`), logBytes);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  filesCopied++;
  if (filesCopied % 10 === 0) console.log(`Uploaded ${filesCopied} designs…`);
}

// 3. Assets
const assetsSrc = path.join(dataDir, 'assets');
for (const fileId of await fs.readdir(assetsSrc).catch(() => [])) {
  if (!validId(fileId)) continue;
  const subDir = path.join(assetsSrc, fileId);
  const stat = await fs.stat(subDir).catch(() => null);
  if (!stat?.isDirectory()) continue;
  await fs.mkdir(path.join(targetDir, 'assets', fileId), { recursive: true });
  for (const assetName of await fs.readdir(subDir)) {
    if (!validAsset(assetName)) continue;
    const bytes = await fs.readFile(path.join(subDir, assetName));
    const type = mime[path.extname(assetName).slice(1)] || 'application/octet-stream';
    await fs.writeFile(path.join(targetDir, 'assets', fileId, assetName), bytes);
    await sb.storage.putObject(`teams/${teamId}/assets/${fileId}/${assetName}`, bytes, type);
    assetsCopied++;
  }
}

console.log(`Done! Migrated ${filesCopied} designs and ${assetsCopied} assets into team ${teamId}.`);
