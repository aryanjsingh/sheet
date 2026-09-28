// Replays bench/localcan-hero.mjs into Sheet through its real MCP server, screenshots the
// artboard, and pixel-diffs it against the reference render (test/fixtures/reference/<design>.png).
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const design = process.argv[2] || 'localcan-hero';
const { artboard, ops } = await import(`./${design}.mjs`);
const suffix = design === 'localcan-hero' ? '' : `-${design}`;

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const out = path.join(root, 'bench/out');
const port = 4319, url = `http://127.0.0.1:${port}`;
const data = await mkdtemp(path.join(tmpdir(), 'sheet-bench-'));

const server = spawn('node', ['src/server/main.mjs'], { cwd: root, env: { ...process.env, PORT: String(port), SHEET_DATA_DIR: data }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((resolve, reject) => {
  server.stdout.on('data', d => String(d).includes('running') && resolve());
  server.on('exit', code => reject(Error('Sheet server exited with ' + code)));
});

const client = new Client({ name: 'sheet-bench', version: '1' });
await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', url)));
const log = [];
async function call(name, args) {
  const start = performance.now();
  const result = await client.callTool({ name, arguments: args });
  log.push({ name, ms: Math.round(performance.now() - start), isError: !!result.isError });
  if (result.isError) throw Error(`${name}: ${result.content[0].text}`);
  const texts = result.content.filter(c => c.type === 'text').map(c => c.text);
  try { return JSON.parse(texts.at(-1)); } catch { return result; }
}

async function main() {
  const fileId = JSON.parse((await client.callTool({ name: 'get_basic_info', arguments: {} })).content[0].text).file.id;
  const board = await call('create_artboard', { fileId, name: artboard.name, styles: artboard.styles });
  const ids = { root: board.id };
  for (const [key, parent, html] of ops) {
    const result = await call('write_html', { fileId, targetNodeId: ids[parent], mode: 'insert-children', html });
    ids[key] = result.createdNodes[0].id;
    if (result.warnings) console.log(key, result.warnings);
  }
  await call('update_styles', { fileId, updates: [{ nodeIds: [ids.root], styles: { height: 'fit-content' } }] });
  // JSX: compare with the reference export of the same board (test/fixtures/reference/*.jsx).
  const jsx = {};
  const fixture = design === 'localcan-hero' ? 'localcan' : design;
  for (const format of ['inline-styles', 'tailwind']) {
    const referenceJsx = await readFile(path.join(root, `test/fixtures/reference/${fixture}.${format}.jsx`), 'utf8').catch(() => null);
    if (!referenceJsx) continue;
    const r = await client.callTool({ name: 'get_jsx', arguments: { fileId, nodeId: ids.root, format } });
    const sheetJsx = r.content.filter(c => c.type === 'text').at(-1).text;
    await writeFile(path.join(out, `sheet${suffix}.${format}.jsx`), sheetJsx);
    const pl = referenceJsx.split('\n'), fl = sheetJsx.split('\n');
    const differing = [];
    for (let i = 0; i < Math.max(pl.length, fl.length); i++) if (pl[i] !== fl[i]) differing.push(i + 1);
    jsx[format] = { lines: pl.length, differing: differing.length, first: differing.slice(0, 8) };
  }
  // Lossless PNG through export (get_screenshot returns JPEG).
  const exported = await call('export', { fileId, nodes: { [ids.root]: [{ format: 'png', scale: '1x' }] } });
  const sheetPng = await readFile(exported.exports[0].filePath);
  await writeFile(path.join(out, `sheet${suffix}.png`), sheetPng);
  const referencePath = path.join(root, 'test/fixtures/reference', `${design === 'localcan-hero' ? 'localcan' : design}.png`);
  if (!(await readFile(referencePath).then(() => true, () => false))) { console.log(JSON.stringify({ render: path.join(out, `render${suffix}.png`), note: 'no reference render' })); return; }

  const a = PNG.sync.read(await readFile(referencePath));
  const b = PNG.sync.read(sheetPng);
  const width = Math.min(a.width, b.width), height = Math.min(a.height, b.height);
  const crop = img => { const o = new PNG({ width, height }); PNG.bitblt(img, o, 0, 0, width, height, 0, 0); return o; };
  const diff = new PNG({ width, height });
  const mismatched = pixelmatch(crop(a).data, crop(b).data, diff.data, width, height, { threshold: 0.1 });
  await writeFile(path.join(out, `diff${suffix}.png`), PNG.sync.write(diff));
  const report = {
    reference: `${a.width}×${a.height}`, render: `${b.width}×${b.height}`,
    mismatchedPixels: mismatched, mismatchPercent: +(100 * mismatched / (width * height)).toFixed(3),
    calls: log.length, errors: log.filter(x => x.isError).length, totalMs: log.reduce((s, x) => s + x.ms, 0), jsx,
  };
  await writeFile(path.join(out, `report${suffix}.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
try {
  await main();
} finally {
  await client.close().catch(() => {});
  server.kill('SIGTERM');
}
