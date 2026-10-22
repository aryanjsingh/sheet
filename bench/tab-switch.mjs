#!/usr/bin/env node
// Tab switching between two open designs: time from the switch to the next painted frame.
//   node bench/tab-switch.mjs <data folder with Designs/>   (uses port 4400)
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const data = path.resolve(process.argv[2] || '/tmp/sheet-lag');
const port = 4400, origin = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [path.join(root, 'src/server/main.mjs')], { env: { ...process.env, PORT: String(port), SHEET_DATA_DIR: data }, stdio: ['ignore', 'ignore', 'inherit'] });
try {
  for (let i = 0; i < 100; i++) { try { await fetch(`${origin}/api/health`); break; } catch { await new Promise(r => setTimeout(r, 200)); } }
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(origin);
  await page.waitForFunction(async () => (await import('/app/store.mjs')).store.files.length >= 2);
  const ids = await page.evaluate(async () => (await import('/app/store.mjs')).store.files.filter(f => !/untitled/i.test(f.name)).map(f => f.id));
  const sw = id => page.evaluate(async id => {
    const { ui, store } = await import('/app/store.mjs');
    performance.clearResourceTimings();
    const t0 = performance.now();
    await ui('open_file', { fileId: id });
    const t1 = performance.now();
    await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
    const t2 = performance.now();
    const net = performance.getEntriesByType('resource').filter(e => e.name.includes('/api/ui')).map(e => ({ ms: Math.round(e.duration), kb: Math.round(e.transferSize / 1024) }));
    return { file: store.file.name.slice(0, 24), call: Math.round(t1 - t0), paint: Math.round(t2 - t0), net, boards: document.querySelectorAll('#world .world-layer:not(.away) .board').length };
  }, id);
  console.log('first open', JSON.stringify(await sw(ids[0])));
  console.log('first open', JSON.stringify(await sw(ids[1])));
  await page.waitForTimeout(500);
  for (let i = 0; i < 4; i++) { console.log(JSON.stringify(await sw(ids[i % 2]))); await page.waitForTimeout(300); }
  await browser.close();
} finally { server.kill(); }
