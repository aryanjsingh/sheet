// Entry point of the utility process started by app/server-host.mjs.
import { startSheet } from '../src/server/main.mjs';

const parent = process.parentPort;
const installs = new Map();
let next = 0, sheet = null;
// Installing replaces the app bundle, which only the main process can do.
const installUpdate = process.env.SHEET_INSTALLABLE === '1' ? args => new Promise((resolve, reject) => {
  const id = ++next;
  installs.set(id, { resolve, reject });
  parent.postMessage({ type: 'install', id, args });
}) : null;

parent.on('message', async ({ data: m }) => {
  if (m.type === 'installed') {
    const pending = installs.get(m.id); installs.delete(m.id);
    if (m.error) pending?.reject(Error(m.error)); else pending?.resolve();
    return;
  }
  if (m.type === 'cancelReload') { sheet?.cancelReload(); return; }
  if (!['prepareReload', 'stop'].includes(m.type)) return;
  try { await sheet[m.type](m.args); parent.postMessage({ type: 'result', id: m.id }); }
  catch (error) { parent.postMessage({ type: 'result', id: m.id, error: error.message, code: error.code }); }
});

try {
  sheet = await startSheet({ port: Number(process.env.SHEET_PORT), installUpdate });
  parent.postMessage({ type: 'ready', paths: sheet.paths });
} catch (error) {
  console.error(error.stack || error.message);
  parent.postMessage({ type: 'failed', message: error.message, code: error.code });
}
