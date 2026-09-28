// Opens the editor in Chromium, reports console errors, and saves a screenshot.
import { chromium } from 'playwright';
const url = process.env.SHEET_URL || 'http://127.0.0.1:4317';
const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: 1512, height: 900 }, deviceScaleFactor: 2 });
const errors = [];
p.on('pageerror', e => errors.push('pageerror: ' + e.message));
p.on('console', m => m.type() === 'error' && errors.push('console: ' + m.text()));
await p.goto(url);
await p.waitForSelector('.board-content [data-id]', { timeout: 15000 });
await p.evaluate(() => document.fonts.ready);
await p.waitForTimeout(800);
await p.screenshot({ path: process.argv[2] || 'bench/out/editor.png' });
console.log(errors.length ? errors.join('\n') : 'no errors');
await b.close();
