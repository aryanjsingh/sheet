// Usage: TEAM_KEY=… node cloud/live-check.mjs
// Two throwaway local Sheets against the deployed cloud: create, edit from both sides, measure latency, delete.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fork } from 'node:child_process';
import { once } from 'node:events';

const server = process.env.SHEET_CLOUD_URL || 'https://sheet.152-67-10-79.sslip.io', key = process.env.TEAM_KEY;
if (!key) { console.error('Set TEAM_KEY first'); process.exit(1); }
const pause = ms => new Promise(r => setTimeout(r, ms));
async function freePort() { const s = net.createServer(); s.listen(0, '127.0.0.1'); await once(s, 'listening'); const p = s.address().port; await new Promise(r => s.close(r)); return p; }
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-live-')), kids = [];
async function laptop(name) {
  const data = path.join(dir, name);
  await fs.mkdir(path.join(data, '.sheet'), { recursive: true });
  await fs.writeFile(path.join(data, '.sheet/cloud.json'), JSON.stringify({ server, teamKey: key, name: `Live check ${name}`, deviceId: `d_live${name}`, site: `live${name}`, color: '#0D99FF' }), { mode: 0o600 });
  const child = fork(new URL('../test/fixtures/sync-sheet.mjs', import.meta.url), [], { env: { ...process.env, TEST_PORT: String(await freePort()), TEST_DATA: data }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  kids.push(child);
  const origin = (await once(child, 'message'))[0].origin;
  const token = (await fetch(`${origin}/api/bootstrap`).then(r => r.json())).token;
  const api = async (route, body) => { const r = await fetch(origin + route, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }); const d = await r.json(); if (!r.ok) throw Error(d.error); return d; };
  return { api, ui: (op, args) => api('/api/ui', { op, args }), team: () => api('/api/team') };
}
const until = async (label, fn, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) { console.log(`✓ ${label} (${Date.now() - t} ms)`); return; } await pause(25); } throw Error(`✗ ${label}`); };
try {
  const a = await laptop('a'), b = await laptop('b');
  await until('both laptops online over HTTPS', async () => (await a.team()).status === 'online' && (await b.team()).status === 'online');
  // A fresh laptop first downloads every team file; edits queue behind that.
  const teamFiles = (await fetch(`${server}/health`).then(r => r.json())).files;
  await until(`both laptops downloaded the ${teamFiles} team files`, async () => (await a.api('/api/bootstrap')).files.length >= teamFiles && (await b.api('/api/bootstrap')).files.length >= teamFiles, 180000);
  const id = (await a.ui('create_file', { name: 'Live sync check (safe to delete)' })).result.id;
  await until('new file appears on the other laptop', async () => (await b.api('/api/bootstrap')).files.some(f => f.id === id));
  const board = (await a.ui('create_artboard', { fileId: id, name: 'Live board', styles: { width: '300px', height: '200px' } })).result;
  const boardId = board.id || board.nodeId;
  const file = async side => (await side.ui('open_file', { fileId: id })).snapshot.file;
  await until('an artboard made on A shows on B', async () => (await file(b)).pages[0].children.some(n => n.id === boardId));
  await b.ui('rename_nodes', { fileId: id, updates: [{ nodeId: boardId, name: 'Renamed on B' }] });
  await until('a rename made on B shows on A', async () => (await file(a)).pages[0].children.find(n => n.id === boardId)?.name === 'Renamed on B');
  const ms = [];
  for (let i = 0; i < 10; i++) {
    const start = Date.now(), want = String(0.5 + i / 20);
    await a.ui('update_styles', { fileId: id, updates: [{ nodeIds: [boardId], styles: { opacity: want } }] });
    while ((await file(b)).pages[0].children.find(n => n.id === boardId)?.styles.opacity !== want) await pause(5);
    ms.push(Date.now() - start);
  }
  ms.sort((x, y) => x - y);
  console.log(`✓ edit on A visible on B: median ${ms[5]} ms, worst ${ms[9]} ms (10 edits)`);
  await a.ui('delete_file', { fileId: id });
  await until('the delete reaches B', async () => !(await b.api('/api/bootstrap')).files.some(f => f.id === id));
} finally {
  for (const c of kids) { c.send('stop'); await once(c, 'exit').catch(() => {}); }
  await fs.rm(dir, { recursive: true, force: true });
}
