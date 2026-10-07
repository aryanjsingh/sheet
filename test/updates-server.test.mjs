import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startSheet } from '../src/server/main.mjs';

test('a checkout server refuses to install updates without contacting GitHub', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-updates-server-'));
  const sheet = await startSheet({ port: 4336, dataDir });
  t.after(async () => { await sheet.stop(); await fs.rm(dataDir, { recursive: true, force: true }); });
  const token = (await fs.readFile(path.join(dataDir, '.sheet', 'token'), 'utf8')).trim();
  const call = (url, method) => fetch(`${sheet.origin}${url}`, { method, headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await fetch(`${sheet.origin}/api/updates/install`, { method: 'POST' })).status, 401);
  assert.equal((await call('/api/updates/install', 'GET')).status, 405);
  const refused = await call('/api/updates/install', 'POST');
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, /git pull/);
  assert.equal((await call('/api/updates/download', 'POST')).status, 404, 'archives are no longer handed to the editor');
});
