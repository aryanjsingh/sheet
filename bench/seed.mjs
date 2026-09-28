// Builds the LocalCan benchmark into a running Sheet through MCP (default http://127.0.0.1:4317).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const { artboard, ops } = await import(`./${process.argv[2] || 'localcan-hero'}.mjs`);

const client = new Client({ name: 'sheet-seed', version: '1' });
await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', process.env.SHEET_URL || 'http://127.0.0.1:4317')));
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  if (r.isError) throw Error(`${name}: ${r.content[0].text}`);
  const text = r.content.filter(c => c.type === "text").at(-1).text;
  try { return JSON.parse(text); } catch { return text; }
};
const board = await call('create_artboard', { name: artboard.name, styles: artboard.styles });
const ids = { root: board.id };
for (const [key, parent, html] of ops) ids[key] = (await call('write_html', { targetNodeId: ids[parent], mode: 'insert-children', html })).createdNodes[0].id;
await call('update_styles', { updates: [{ nodeIds: [ids.root], styles: { height: 'fit-content' } }] });
await call('finish_working_on_nodes', {});
console.log('Built', ops.length, 'groups into artboard', board.id);
await client.close();
