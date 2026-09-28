#!/usr/bin/env node
// Print a layer's inline-styles JSX from the running Sheet server.
//   node scripts/export-jsx.mjs <layer name or id> [--file <fileId>] [--tailwind] > board.jsx
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const argv = process.argv.slice(2);
const flag = name => { const i = argv.indexOf(name); return i >= 0 ? argv.splice(i, 2)[1] : undefined; };
const tailwind = argv.includes('--tailwind') && argv.splice(argv.indexOf('--tailwind'), 1);
const fileId = flag('--file');
const target = argv[0];
if (!target) { console.error('Usage: node scripts/export-jsx.mjs <layer name or id> [--file <fileId>] [--tailwind]'); process.exit(2); }

const url = process.env.SHEET_URL || `http://127.0.0.1:${process.env.PORT || 4317}/mcp`;
const client = new Client({ name: 'sheet-export-jsx', version: '1.0.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(url)));
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: { ...(fileId ? { fileId } : {}), ...args } });
  const text = r.content.filter(c => c.type === 'text').map(c => c.text);
  if (r.isError) throw Error(text.join('\n'));
  return text.at(-1);
};
try {
  let nodeId = /^[0-9A-Z]+-\d+$/.test(target) ? target : null;
  if (!nodeId) {
    const info = JSON.parse(await call('get_basic_info', {}));
    const exact = [];
    for (const board of info.artboards || []) {
      if (board.name === target) exact.push({ id: board.id });
      const tree = JSON.parse(await call('get_tree_summary', { nodeId: board.id, depth: 50 }));
      const text = typeof tree === 'string' ? tree : tree.summary || JSON.stringify(tree);
      for (const m of text.matchAll(/"((?:[^"\\]|\\.)*)" \(([0-9A-Z]+-\d+)\)/g)) if (m[1] === target && m[2] !== board.id) exact.push({ id: m[2] });
    }
    if (exact.length !== 1) throw Error(exact.length ? `${exact.length} layers are named "${target}"; pass an id instead: ${exact.map(m => m.id).join(', ')}` : `No layer named "${target}"`);
    nodeId = exact[0].id;
  }
  process.stdout.write(`${await call('get_jsx', { nodeId, format: tailwind ? 'tailwind' : 'inline-styles' })}\n`);
} catch (e) { console.error(e.message); process.exitCode = 1; }
finally { await client.close(); }
