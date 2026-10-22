#!/usr/bin/env node
// Everyday editor actions on large designs: time from the action to the next painted frame.
//   node bench/editor.mjs <data folder with Designs/> [--profile] [--webkit]   (uses port 4400; edits a copy)
//   --webkit runs in WebKit, the engine of the macOS app's system web view.
import { spawn } from 'node:child_process';
import { chromium, webkit } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = path.resolve(process.argv.slice(2).find(a => !a.startsWith('--')) || '/tmp/sheet-lag');
const profile = process.argv.includes('--profile') && !process.argv.includes('--webkit');
const engine = process.argv.includes('--webkit') ? webkit : chromium;
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-bench-'));
fs.cpSync(source, data, { recursive: true });
const port = 4400, origin = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [path.join(root, 'src/server/main.mjs')], { env: { ...process.env, PORT: String(port), SHEET_DATA_DIR: data }, stdio: ['ignore', 'ignore', 'inherit'] });
const results = [];
try {
  for (let i = 0; i < 100; i++) { try { await fetch(`${origin}/api/health`); break; } catch { await new Promise(r => setTimeout(r, 200)); } }
  const browser = await engine.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  let t0 = Date.now();
  await page.goto(origin);
  await page.waitForSelector('.world-layer:not(.away) .board-content [data-id]', { timeout: 60000 });
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0))));
  results.push({ action: 'load editor', ms: Date.now() - t0 });
  await page.evaluate(() => { window.__frame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0))); });
  const ids = await page.evaluate(async () => (await import('/app/store.mjs')).store.files.filter(f => !/untitled/i.test(f.name)).sort((a, b) => b.name.localeCompare(a.name)).map(f => f.id));
  let cdp;
  if (profile) { cdp = await page.context().newCDPSession(page); await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 200 }); }
  const time = async (action, fn, arg) => {
    const ms = await page.evaluate(fn, arg);
    results.push({ action, ms: Math.round(ms) });
  };
  for (const fileId of ids) {
    const name = await page.evaluate(async id => { const { ui, store } = await import('/app/store.mjs'); await ui('open_file', { fileId: id }); await window.__frame(); return store.file.name.slice(0, 14); }, fileId);
    await page.waitForTimeout(800);
    if (profile) await cdp.send('Profiler.start');
    await time(`${name}: select a layer`, async () => {
      const { select, page: pg } = await import('/app/store.mjs');
      const a = pg().children.find(c => c.children?.length > 1) || pg().children[0];
      const t = performance.now(); select([(a.children?.[1] || a).id]); await window.__frame(); return performance.now() - t;
    });
    await time(`${name}: change a color`, async () => {
      const { ui, store } = await import('/app/store.mjs');
      performance.clearResourceTimings();
      const t = performance.now(); await ui('update_styles', { updates: [{ nodeIds: [store.selection[0]], styles: { backgroundColor: '#FF3366' } }] }); await window.__frame();
      const ms = performance.now() - t;
      window.__server = performance.getEntriesByType('resource').filter(e => e.name.includes('/api/ui')).map(e => Math.round(e.responseEnd - e.startTime));
      return ms;
    });
    results.push({ action: `${name}: change a color, server round trip`, ms: (await page.evaluate(() => window.__server)).join('+') });
    await time(`${name}: undo`, async () => {
      const { ui } = await import('/app/store.mjs');
      const t = performance.now(); await ui('undo'); await window.__frame(); return performance.now() - t;
    });
    await time(`${name}: 30 pan steps (avg)`, async () => {
      const c = document.querySelector('#canvas'), t = performance.now();
      for (let i = 0; i < 30; i++) { c.dispatchEvent(new WheelEvent('wheel', { deltaX: 5, deltaY: 7, bubbles: true, cancelable: true, clientX: 700, clientY: 400 })); await window.__frame(); }
      return (performance.now() - t) / 30;
    });
    await time(`${name}: 30 zoom steps (avg)`, async () => {
      const c = document.querySelector('#canvas'), t = performance.now();
      for (let i = 0; i < 30; i++) { c.dispatchEvent(new WheelEvent('wheel', { deltaY: i < 15 ? -10 : 10, ctrlKey: true, bubbles: true, cancelable: true, clientX: 700, clientY: 400 })); await window.__frame(); }
      return (performance.now() - t) / 30;
    });
    await time(`${name}: 30 hover moves (avg)`, async () => {
      const c = document.querySelector('#canvas'), t = performance.now();
      const boards = [...document.querySelectorAll('.world-layer:not(.away) .board-content [data-id]')].slice(0, 400);
      for (let i = 0; i < 30; i++) { const el = boards[(i * 13) % boards.length]; const r = el.getBoundingClientRect(); el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: r.left + 1, clientY: r.top + 1 })); await window.__frame(); }
      return (performance.now() - t) / 30;
    });
    await time(`${name}: switch page`, async () => {
      const { ui, store } = await import('/app/store.mjs');
      const pages = store.file.pages; if (pages.length < 2) return 0;
      const next = pages.find(p => p.id !== store.file.activePageId);
      const t = performance.now(); await ui('set_active_page', { pageId: next.id }); await window.__frame(); return performance.now() - t;
    });
    await time(`${name}: switch page back`, async () => {
      const { ui, store } = await import('/app/store.mjs');
      const pages = store.file.pages; if (pages.length < 2) return 0;
      const t = performance.now(); await ui('set_active_page', { pageId: pages[0].id }); await window.__frame(); return performance.now() - t;
    });
    if (profile) {
      const { profile: p } = await cdp.send('Profiler.stop');
      const byId = new Map(p.nodes.map(n => [n.id, n])), parent = new Map();
      for (const n of p.nodes) for (const c of n.children || []) parent.set(c, n.id);
      const incl = new Map(), self = new Map();
      const key = n => { const f = byId.get(n).callFrame; return `${f.functionName || '(anon)'} ${f.url.split('/').pop()}:${f.lineNumber + 1}`; };
      p.samples.forEach((id, i) => { const dt = p.timeDeltas[i] || 0; self.set(key(id), (self.get(key(id)) || 0) + dt); const seen = new Set(); for (let n = id; n; n = parent.get(n)) { const k = key(n); if (!seen.has(k)) { seen.add(k); incl.set(k, (incl.get(k) || 0) + dt); } } });
      console.log(`--- ${name} self`); for (const [k, us] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log((us / 1000).toFixed(0).padStart(6), k);
      console.log(`--- ${name} inclusive`); for (const [k, us] of [...incl].filter(([k]) => /\.mjs/.test(k)).sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log((us / 1000).toFixed(0).padStart(6), k);
    }
  }
  const heap = await page.evaluate(() => performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null);
  results.push({ action: 'editor JS heap (MB)', ms: heap });
  for (const r of results) console.log(String(r.ms).padStart(7), ' ', r.action);
  if (errors.length) console.log('page errors:', errors);
  await browser.close();
} finally {
  const exited = new Promise(r => server.once('exit', r));
  server.kill();
  await exited;
  fs.rmSync(data, { recursive: true, force: true });
}
