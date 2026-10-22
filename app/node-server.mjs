// Entry point of the Sheet server when the Rust (Tauri) shell in desktop/ starts it as a plain
// Node child. Same role as server-process.mjs, but messages are JSON lines: commands arrive on
// stdin, answers leave on stdout. Logs go to stderr so they never mix with answers.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { startSheet } from '../src/server/main.mjs';
import { prepareUpdate, launchUpdate } from './updater.mjs';

const send = message => process.stdout.write(JSON.stringify(message) + '\n');
console.log = console.info = console.error;

let sheet = null, stopping = null;
const stop = () => stopping ||= sheet.stop().catch(error => { stopping = null; throw error; });

// A standalone Sheet.app replaces itself: the swap script waits for the shell to exit, which it
// does after the final save once it receives 'quit'.
const shell = { exe: process.env.SHEET_SHELL_EXE, pid: Number(process.env.SHEET_SHELL_PID), version: process.env.SHEET_VERSION };
const installUpdate = process.env.SHEET_INSTALLABLE === '1' && shell.exe && shell.pid ? async ({ archive, version, workDir }) => {
  const plan = await prepareUpdate({ archive, version, workDir, executable: shell.exe });
  const marker = path.join(sheet.paths.system, 'update.json');
  fs.writeFileSync(marker, JSON.stringify({ version, from: shell.version }));
  try { await launchUpdate(plan, { pid: shell.pid, log: path.join(sheet.paths.system, 'update.log') }); }
  catch (error) {
    fs.rmSync(marker, { force: true });
    fs.rmSync(plan.staging, { recursive: true, force: true });
    throw error;
  }
  setTimeout(() => send({ type: 'quit' }), 400); // let the editor receive its answer first
} : null;

readline.createInterface({ input: process.stdin }).on('line', async line => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'cancelReload') { sheet?.cancelReload(); return; }
  if (!['prepareReload', 'stop'].includes(m.type)) return;
  if (!sheet) { send({ type: 'result', id: m.id, error: 'Sheet is still starting.' }); return; }
  try { await (m.type === 'stop' ? stop() : sheet.prepareReload(m.args)); send({ type: 'result', id: m.id }); }
  catch (error) { send({ type: 'result', id: m.id, error: error.message, code: error.code }); }
}).on('close', async () => {
  // The shell went away without asking (force quit, crash): save and exit rather than linger.
  if (sheet) await stop().catch(error => console.error(`Final save failed: ${error.message}`));
  process.exit(0);
});

try {
  sheet = await startSheet({ port: Number(process.env.SHEET_PORT || 4317), installUpdate });
  send({ type: 'ready', paths: sheet.paths });
} catch (error) {
  console.error(error.stack || error.message);
  send({ type: 'failed', message: error.message, code: error.code });
  process.exit(1);
}
