// Stress: two laptops edit the same frame at the same moment, many times. Run with node test/sync-stress.mjs [rounds].
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { startCloud } from '../cloud/server.mjs';

const rounds = Number(process.argv[2] || 40), key = 'stress-test-key-'.repeat(4);
const pause = ms => new Promise(r => setTimeout(r, ms));
const canon = v => JSON.stringify(v, (k, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x).replace(/127\.0\.0\.1:\d+\/file-assets/g, 'ASSET');
async function freePort() { const s = net.createServer(); s.listen(0, '127.0.0.1'); await once(s, 'listening'); const p = s.address().port; await new Promise(r => s.close(r)); return p; }
const dir = await fs.mkdtemp(path.resolve('.sync-stress-'));
const children = [];
let cloud;
try {
  const port = await freePort();
  cloud = await startCloud({ port, dataDir: path.join(dir, 'cloud'), key, logger: () => {} });
  async function laptop(name) {
    const data = path.join(dir, name);
    await fs.mkdir(path.join(data, '.sheet'), { recursive: true });
    await fs.writeFile(path.join(data, '.sheet/cloud.json'), JSON.stringify({ server: `http://127.0.0.1:${port}`, teamKey: key, name, deviceId: `d_${name}`, site: name, color: '#F24822' }));
    const child = fork(new URL('./fixtures/sync-sheet.mjs', import.meta.url), [], { env: { ...process.env, TEST_PORT: String(await freePort()), TEST_DATA: data }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    children.push(child);
    const origin = (await once(child, 'message'))[0].origin;
    const token = (await fetch(`${origin}/api/bootstrap`).then(r => r.json())).token;
    const api = async (route, body) => { const r = await fetch(origin + route, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }); const d = await r.json(); if (!r.ok) throw Error(d.error); return d; };
    return { api, ui: (op, args) => api('/api/ui', { op, args }), team: () => api('/api/team'), file: async id => (await api('/api/ui', { op: 'open_file', args: { fileId: id } })).snapshot.file };
  }
  const a = await laptop('aaa'), b = await laptop('bbb');
  const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await pause(20); } throw Error('did not settle'); };
  await until(async () => (await a.team()).status === 'online' && (await b.team()).status === 'online');
  const id = (await a.ui('create_file', { name: 'Stress' })).result.id;
  await until(async () => (await b.api('/api/bootstrap')).files?.some(f => f.id === id) ?? false);
  const board = (await a.ui('create_artboard', { fileId: id, name: 'Board', styles: { width: '400px', height: '400px' } })).result;
  await a.ui('write_html', { fileId: id, targetNodeId: board.id || board.nodeId, mode: 'insert-children', html: `<div style="display:flex;flex-wrap:wrap"><div style="width:4px;height:4px"></div></div>` });
  const frameOf = f => f.pages[0].children[0]?.children[0];
  await until(async () => !!frameOf(await b.file(id)));
  const frameId = frameOf(await a.file(id)).id;
  const settled = async () => !(await a.team()).pending && !(await b.team()).pending && canon((await a.file(id)).pages) === canon((await b.file(id)).pages);
  for (let r = 1; r <= rounds; r++) {
    const kids = frameOf(await a.file(id)).children.map(n => n.id);
    const pick = () => kids[Math.floor(Math.random() * kids.length)];
    const op = (side, tag) => {
      const roll = Math.random();
      if (!kids.length || roll < 0.45) return side.ui('write_html', { fileId: id, targetNodeId: frameId, mode: 'insert-children', html: `<div style="width:${4 + r % 9}px;height:6px"></div>` });
      if (roll < 0.7) return side.ui('update_styles', { fileId: id, updates: [{ nodeIds: [pick()], styles: { backgroundColor: `#${tag}${tag}${(r % 10)}${(r % 10)}00` } }] }).catch(() => {});
      if (roll < 0.85) return side.ui('rename_nodes', { fileId: id, updates: [{ nodeId: pick(), name: `${tag}${r}` }] }).catch(() => {});
      return side.ui('delete_nodes', { fileId: id, nodeIds: [pick()] }).catch(() => {});
    };
    await Promise.all([op(a, 'A'), op(b, 'B'), pause(Math.random() * 15).then(() => op(a, 'A')), op(b, 'B')]);
    try { await until(settled); }
    catch {
      const fa = frameOf(await a.file(id)), fb = frameOf(await b.file(id));
      console.error(`round ${r} diverged\nA ${fa.children.map(n => n.id).join(' ')}\nB ${fb.children.map(n => n.id).join(' ')}`);
      process.exitCode = 1; break;
    }
  }
  if (!process.exitCode) console.log(`sync stress passed: ${rounds} rounds of simultaneous edits converged (${frameOf(await a.file(id)).children.length} layers)`);
} finally {
  for (const c of children) { c.send('stop'); await once(c, 'exit').catch(() => {}); }
  await cloud?.stop();
  await fs.rm(dir, { recursive: true, force: true });
}
