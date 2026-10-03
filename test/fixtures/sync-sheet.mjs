import { startSheet } from '../../src/server/main.mjs';
// Integration fixtures must never reach the internet, including font warming.
const request = globalThis.fetch;
globalThis.fetch = (url, options) => {
  if (!['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) throw Error('Only localhost is allowed in sync tests');
  return request(url, options);
};
const sheet = await startSheet({ port: Number(process.env.TEST_PORT), dataDir: process.env.TEST_DATA });
process.send({ origin: sheet.origin });
process.on('message', async m => { if (m === 'stop') { await sheet.stop(); process.exit(0); } });
