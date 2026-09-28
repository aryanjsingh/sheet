#!/usr/bin/env node
// Call a Sheet MCP tool from the shell (for agents without an MCP connection).
//   node scripts/mcp-call.mjs --instructions        server instructions (what an MCP client sees on connect)
//   node scripts/mcp-call.mjs --tools                every tool with its description and input schema
//   node scripts/mcp-call.mjs <tool> '<json args>'   call a tool; images are saved to files and their paths printed
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const url = process.env.SHEET_URL || `http://127.0.0.1:${process.env.PORT || 4317}/mcp`;
const client = new Client({ name: 'sheet-cli', version: '1.0.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(url)));
const [name, raw] = process.argv.slice(2);
try {
  if (name === '--instructions') console.log(client.getInstructions());
  else if (name === '--tools') for (const t of (await client.listTools()).tools) console.log(`## ${t.name}\n${t.description}\ninputSchema: ${JSON.stringify(t.inputSchema)}\n`);
  else {
    const r = await client.callTool({ name, arguments: raw ? JSON.parse(raw) : {} });
    const dir = process.env.SHEET_SHOTS || path.join(os.tmpdir(), 'sheet-mcp-images');
    await fs.mkdir(dir, { recursive: true });
    for (const c of r.content) {
      if (c.type === 'text') console.log(c.text);
      else if (c.type === 'image') {
        const file = path.join(dir, `${name}-${Date.now()}.${c.mimeType.split('/')[1].replace('jpeg', 'jpg')}`);
        await fs.writeFile(file, Buffer.from(c.data, 'base64'));
        console.log(`[image saved: ${file} — open it with the Read tool to see it]`);
      }
    }
    if (r.isError) process.exitCode = 1;
  }
} catch (e) { console.error(e.message); process.exitCode = 1; }
finally { await client.close(); }
