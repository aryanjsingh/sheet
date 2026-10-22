// End-to-end: real server, real MCP agent, real browser input. Run with `npm run verify`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rustRuntime = process.env.SHEET_RUST_SERVER;
const shots = path.join(root, rustRuntime ? 'bench/out/e2e-rust' : 'bench/out/e2e');
await mkdir(shots, { recursive: true });
const port = Number(process.env.SHEET_TEST_PORT || 4321), url = `http://127.0.0.1:${port}`;
const data = await mkdtemp(path.join(tmpdir(), 'sheet-e2e-'));
const results = [];
const pass = name => { results.push(name); console.log(`  ✓ ${name}`); };

const server = spawn(rustRuntime || 'node', rustRuntime
  ? ['--port', String(port), '--data-dir', data, '--assets-dir', process.env.SHEET_RUST_ASSETS || path.join(root, 'rust/ui/dist')]
  : ['src/server/main.mjs'], { cwd: root, env: { ...process.env, PORT: String(port), SHEET_DATA_DIR: data }, stdio: ['ignore', 'pipe', 'inherit'] });
server.stdout.resume();
const startupDeadline = Date.now() + 30000;
while (true) {
  if (server.exitCode !== null) throw Error(`server exited ${server.exitCode}`);
  const ready = await fetch(`${url}/api/health`).then(r => r.ok, () => false);
  if (ready) break;
  if (Date.now() >= startupDeadline) { server.kill(); throw Error('Server startup timed out'); }
  await new Promise(resolve => setTimeout(resolve, 100));
}

const agent = new Client({ name: 'e2e-agent', version: '1' });
await agent.connect(new StreamableHTTPClientTransport(new URL('/mcp', url)));
const call = async (name, args = {}) => {
  const r = await agent.callTool({ name, arguments: args });
  if (r.isError) throw Error(`${name}: ${r.content[0].text}`);
  const text = r.content.filter(c => c.type === 'text').at(-1)?.text;
  try { return JSON.parse(text); } catch { return text ?? r; }
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1512, height: 900 }, deviceScaleFactor: 2 });
const errors = [];
page.on('pageerror', e => errors.push(e.message));
page.on('console', m => m.type() === 'error' && errors.push(m.text()));
const node = async id => (await call('get_node_info', { nodeId: id }));
const styles = async id => (await call('get_computed_styles', { nodeIds: [id] })).styles[id];
const boxOf = async sel => page.locator(sel).first().boundingBox();

try {
  console.log('MCP');
  const tools = await agent.listTools();
  assert.equal(tools.tools.length, 35);
  pass('35 tools over streamable HTTP');
  const guide = await call('get_guide', { topic: 'sheet-mcp-instructions' });
  assert.match(guide, /Review Checkpoints — MANDATORY/);
  pass('guide served');
  const stdio = new Client({ name: 'e2e-stdio', version: '1' });
  await stdio.connect(new StdioClientTransport({ command: rustRuntime ? (process.env.SHEET_RUST_MCP || path.join(path.dirname(rustRuntime), 'sheet-mcp')) : 'node', args: rustRuntime ? ['--url', url] : [path.join(root, 'mcp.mjs')], env: { ...process.env, SHEET_URL: url } }));
  assert.equal((await stdio.listTools()).tools.length, 35);
  const viaStdio = await stdio.callTool({ name: 'list_files', arguments: {} });
  assert.ok(!viaStdio.isError);
  await stdio.close();
  pass('stdio bridge forwards to the running server');

  const board = await call('create_artboard', { name: 'Landing', styles: { width: '1200px', height: '800px', backgroundColor: '#FFFFFF', padding: '64px', gap: '24px' } });
  const hero = await call('write_html', { targetNodeId: board.id, mode: 'insert-children', html: '<div layer-name="Hero" style="display:flex;flex-direction:column;gap:12px"><div layer-name="Title" style="font-family:Inter;font-size:56px;font-weight:700;letter-spacing:-0.03em;color:#111111">Quiet tools</div><div layer-name="Body" style="font-family:Inter;font-size:18px;color:#555555">for loud ideas.</div></div>' });
  const [heroId, titleId, bodyId] = hero.createdNodes.map(n => n.id);
  const row = await call('write_html', { targetNodeId: board.id, mode: 'insert-children', html: '<div layer-name="Row" style="display:flex;gap:16px"><div layer-name="A" style="width:120px;height:80px;background:#E8E8E8"></div><div layer-name="B" style="width:120px;height:80px;background:#D0D0D0"></div><div layer-name="C" style="width:120px;height:80px;background:#B8B8B8"></div></div>' });
  const [rowId, aId, bId, cId] = row.createdNodes.map(n => n.id);
  const info = await node(titleId);
  assert.equal(info.component, 'Text');
  assert.ok(info.width > 300 && Number.isInteger(info.width), `hug text snaps to whole px (${info.width})`);
  pass('agent builds layers; node info has real measured geometry');
  const shot = await agent.callTool({ name: 'get_screenshot', arguments: { nodeId: board.id } });
  const png = Buffer.from(shot.content.find(c => c.type === 'image').data, 'base64');
  // Screenshots are JPEG: read the width from the start-of-frame marker.
  const sof = [...png.keys()].find(i => png[i] === 0xFF && (png[i + 1] === 0xC0 || png[i + 1] === 0xC2));
  assert.equal(shot.content.find(c => c.type === 'image').mimeType, 'image/jpeg');
  assert.equal(png.readUInt16BE(sof + 7), 1200);
  pass('screenshot is a real 1200px Chromium capture (JPEG)');

  console.log('Editor');
  await page.goto(url);
  await page.waitForSelector(`[data-id="${titleId}"]`);
  await page.evaluate(() => document.fonts.ready);
  assert.ok(await page.locator(`.board.working`).count(), 'agent working indicator visible');
  pass('agent edits appear live with a working indicator');
  await call('finish_working_on_nodes');
  await page.waitForFunction(() => !document.querySelector('.board.working'));
  pass('finish_working_on_nodes clears the indicator');

  // Click selects the top-level layer; double-click drills into the text.
  let b = await boxOf(`[data-id="${titleId}"]`);
  await page.mouse.click(b.x + 20, b.y + b.height / 2);
  await page.waitForFunction(id => document.querySelector(`#layers [data-layer="${id}"]`)?.classList.contains('selected') && document.querySelector('#inspector [data-section="flex"]'), heroId);
  pass('click selects the top-level layer (Hero)');
  await page.mouse.dblclick(b.x + 20, b.y + b.height / 2);
  await page.waitForSelector('#inspector [data-font-family]');
  pass('double-click drills in to the Text layer and shows Typography');
  await page.keyboard.press('Escape'); // leave inline edit mode if the second click entered it
  await page.locator('#layers [data-layer="' + titleId + '"]').click();
  const size = page.locator('#inspector input[data-key="fontSize"]');
  await size.fill('64');
  await size.press('Enter');
  await page.waitForFunction(id => document.querySelector(`[data-id="${id}"]`)?.style.fontSize === '64px', titleId);
  assert.equal((await styles(titleId)).fontSize, '64px');
  pass('inspector edit updates the canvas and the agent sees it');

  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await page.waitForFunction(id => document.querySelector(`[data-id="${id}"]`)?.style.fontSize === '56px', titleId);
  pass('undo restores the previous value');

  b = await boxOf(`[data-id="${titleId}"]`);
  await page.mouse.dblclick(b.x + 10, b.y + b.height / 2);
  await page.waitForSelector(`[data-id="${titleId}"][contenteditable="plaintext-only"]`);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
  await page.keyboard.type('Calm software');
  await page.keyboard.press('Escape');
  await page.waitForFunction(async () => true);
  await new Promise(r => setTimeout(r, 300));
  assert.equal((await node(titleId)).textContent, 'Calm software');
  pass('inline text editing on the canvas');
  await page.screenshot({ path: path.join(shots, '1-text-selected.png') });

  // Reorder a flex child by dragging it past its sibling.
  await page.locator(`[data-id="${aId}"]`).click({ modifiers: ['ControlOrMeta'] });
  const a = await boxOf(`[data-id="${aId}"]`), c = await boxOf(`[data-id="${cId}"]`);
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(c.x + c.width * 0.8, c.y + c.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForFunction(([row, id]) => document.querySelector(`[data-id="${row}"]`).lastElementChild?.dataset.id === id, [rowId, aId]);
  pass('dragging a flex child reorders it');

  // Artboard move by dragging its label.
  const label = await boxOf(`[data-board-label="${board.id}"]`);
  await page.mouse.move(label.x + 10, label.y + label.height / 2);
  await page.mouse.down();
  await page.mouse.move(label.x + 110, label.y + label.height / 2 + 40, { steps: 6 });
  await page.mouse.up();
  await new Promise(r => setTimeout(r, 300));
  const moved = await styles(board.id);
  assert.notEqual(moved.left, `${board.worldX}px`);
  pass('artboards move by dragging their name');

  // Resize via handle.
  await page.locator(`[data-id="${bId}"]`).click({ modifiers: ['ControlOrMeta'] }); // ⌘-click selects the deepest layer
  const bb = await boxOf(`[data-id="${bId}"]`);
  await page.mouse.move(bb.x + bb.width, bb.y + bb.height);
  await page.mouse.down();
  await page.mouse.move(bb.x + bb.width + 40, bb.y + bb.height + 20, { steps: 5 });
  await page.mouse.up();
  await new Promise(r => setTimeout(r, 300));
  const resized = await styles(bId);
  assert.ok(parseFloat(resized.width) > 120 && parseFloat(resized.height) > 80, JSON.stringify(resized));
  pass('resize handles set width and height');

  // Draw a rectangle, then delete it.
  await page.keyboard.press('r');
  const art = await boxOf(`[data-id="${board.id}"]`);
  await page.mouse.move(art.x + art.width - 200, art.y + art.height - 150);
  await page.mouse.down();
  await page.mouse.move(art.x + art.width - 100, art.y + art.height - 80, { steps: 4 });
  await page.mouse.up();
  await page.waitForFunction(id => { const el = document.querySelector(`[data-id="${id}"]`); return [...el.children].some(c => c.style.position === 'absolute'); }, board.id);
  const drawnId = await page.evaluate(id => [...document.querySelector(`[data-id="${id}"]`).children].find(c => c.style.position === 'absolute').dataset.id, board.id);
  await page.waitForFunction(id => document.querySelector(`#layers [data-layer="${id}"]`)?.classList.contains('selected'), drawnId);
  await page.keyboard.press('Backspace');
  await page.waitForFunction(id => !document.querySelector(`[data-id="${id}"]`), drawnId);
  pass('rectangle tool draws; Backspace deletes');

  // Duplicate, group, rename via layers.
  await page.locator(`[data-id="${bodyId}"]`).click({ modifiers: ['ControlOrMeta'] });
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+d' : 'Control+d');
  await page.waitForFunction(id => document.querySelector(`[data-id="${id}"]`)?.parentElement.children.length === 3, bodyId);
  pass('⌘D duplicates');
  const layerRow = page.locator(`#layers [data-layer="${heroId}"] .name`);
  await layerRow.dblclick();
  await page.keyboard.type('Intro');
  await page.keyboard.press('Enter');
  await page.waitForFunction(id => document.querySelector(`#layers [data-layer="${id}"] .name`)?.textContent === 'Intro', heroId);
  pass('rename from the layers panel');

  // Paste HTML dialog.
  await page.locator(`#layers [data-layer="${board.id}"]`).click();
  await page.locator('#rail [data-tool="insert"]').click();
  await page.locator('.menu').getByText('HTML or SVG…').click();
  await page.locator('#html-in').fill('<div layer-name="Pasted" style="font-family:Inter;font-size:20px;color:#224CDE">Pasted from HTML</div>');
  await page.locator('#dialog').getByRole('button', { name: 'Insert' }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('.board-content [data-id]')].some(e => e.textContent === 'Pasted from HTML'));
  pass('Paste HTML creates editable layers');

  // Auto layout controls.
  await page.locator(`#layers [data-layer="${rowId}"]`).click();
  await page.locator('#inspector [data-dir="column"]').click();
  await page.waitForFunction(id => getComputedStyle(document.querySelector(`[data-id="${id}"]`)).flexDirection === 'column', rowId);
  const gap = page.locator('#inspector input[data-key="gap"]');
  await gap.fill('32'); await gap.press('Enter');
  await page.waitForFunction(id => document.querySelector(`[data-id="${id}"]`).style.gap === '32px', rowId);
  pass('auto layout direction and gap from the inspector');
  await page.screenshot({ path: path.join(shots, '2-auto-layout.png') });

  // Wrap in flex (⇧A) puts the selection in a new auto-layout frame.
  await page.locator(`#layers [data-layer="${aId}"]`).click();
  await page.keyboard.press('Shift+A');
  await page.waitForFunction(([a, row]) => { const p = document.querySelector(`[data-id="${a}"]`)?.parentElement; return p && p.dataset.id !== row && getComputedStyle(p).display === 'flex'; }, [aId, rowId]);
  pass('Wrap in flex (⇧A) wraps the layer in an auto-layout frame');

  // Pen tool: three clicks and Enter make an SVG path layer.
  const pb = await boxOf(`[data-id="${board.id}"]`);
  await page.keyboard.press('p');
  const py = pb.y + pb.height * 0.85;
  await page.mouse.click(pb.x + pb.width * 0.5, py);
  await page.mouse.move(pb.x + pb.width * 0.6, py - 40); await page.mouse.down(); await page.mouse.move(pb.x + pb.width * 0.65, py - 60, { steps: 4 }); await page.mouse.up();
  await page.mouse.click(pb.x + pb.width * 0.7, py);
  await page.keyboard.press('Enter');
  await page.waitForFunction(id => [...document.querySelector(`[data-id="${id}"]`).querySelectorAll('svg path')].some(p => /C/.test(p.getAttribute('d'))), board.id);
  pass('pen tool draws a curved SVG path');

  // Export presets saved on a layer drive export "nodes-with-exports-only".
  await page.locator(`#layers [data-layer="${rowId}"]`).click();
  await page.locator('#inspector [data-add-export]').click();
  await page.waitForSelector('#inspector [data-export-scale="0"]');
  const saved = await call('export', { nodes: 'nodes-with-exports-only' });
  assert.equal(saved.exports.length, 1);
  await rm(saved.exports[0].filePath, { force: true });
  pass('export presets are saved on the layer and used by the agent export');

  // Theme tokens.
  await page.locator('[data-left-tab="theme"]').click();
  await page.locator('#add-token').click();
  await page.locator('#tk-name').fill('--color-ink');
  await page.locator('#tk-value').fill('#111111');
  await page.getByRole('button', { name: 'Create' }).click();
  await page.waitForSelector('[data-token="--color-ink"]');
  assert.equal((await call('get_tokens')).tokens[0].name, '--color-ink');
  await page.locator('[data-left-tab="design"]').click();
  pass('design tokens created in the Theme tab are visible to the agent');

  // Export.
  const res = await page.evaluate(async ({ fileId, nodeId }) => { const t = (await (await fetch('/api/bootstrap')).json()).token; const r = await fetch(`/api/export?fileId=${fileId}&nodeId=${nodeId}&format=png&scale=1x`, { headers: { Authorization: `Bearer ${t}` } }); return { status: r.status, type: r.headers.get('content-type'), size: (await r.arrayBuffer()).byteLength }; }, { fileId: (await call('get_basic_info')).url.match(/file=([^&]+)/)[1], nodeId: board.id });
  assert.deepEqual([res.status, res.type], [200, 'image/png']);
  pass('export downloads a PNG');

  // Connect dialog, zoom, shortcuts.
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
  await page.locator('#connect-agent').click();
  assert.match(await page.locator('#dialog').textContent(), /claude mcp add --transport http sheet/);
  await page.keyboard.press('Escape');
  pass('Connect your agent shows real setup commands');
  await page.keyboard.press('Shift+Digit1');
  pass('zoom to fit');
  await page.screenshot({ path: path.join(shots, '3-page.png') });

  // Security: foreign origins and missing tokens are rejected.
  assert.equal((await fetch(`${url}/api/bootstrap`, { headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await fetch(`${url}/api/ui`, { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await fetch(`${url}/mcp`, { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  pass('cross-origin requests and missing tokens are rejected');

  assert.deepEqual(errors, []);
  pass('no browser errors');
  console.log(`\n${results.length} checks passed`);
} catch (e) {
  await page.screenshot({ path: path.join(shots, 'failure.png') }).catch(() => {});
  console.error('\nFAILED:', e.message, errors.length ? `\nBrowser errors:\n${errors.join('\n')}` : '');
  process.exitCode = 1;
} finally {
  await browser.close();
  await agent.close().catch(() => {});
  server.kill('SIGTERM');
}
