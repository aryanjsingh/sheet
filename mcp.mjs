// stdio → HTTP bridge for MCP clients that only launch stdio servers.
// Most clients can connect directly instead: http://127.0.0.1:4317/mcp
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { TOOLS } from './src/server/tools.mjs';
import { SERVER_INSTRUCTIONS } from './src/server/guide.mjs';

const url = new URL('/mcp', process.env.SHEET_URL || 'http://127.0.0.1:4317');
const offline = { isError: true, content: [{ type: 'text', text: `Sheet is not running at ${url.origin}. Start it with "npm start" in the sheet folder.` }] };

async function forward(name, args) {
  const client = new Client({ name: 'sheet-stdio-bridge', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(url));
    return await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 });
  } catch (e) {
    return /fetch failed|ECONNREFUSED/.test(String(e?.cause?.code || e.message)) ? offline : { isError: true, content: [{ type: 'text', text: e.message }] };
  } finally { await client.close().catch(() => {}); }
}

const server = new Server({ name: 'sheet', version: '1.0.0' }, { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
server.setRequestHandler(CallToolRequestSchema, async req => forward(req.params.name, req.params.arguments || {}));
await server.connect(new StdioServerTransport());
