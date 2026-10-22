// Runs the Sheet server in an Electron utility process. Document work on large files would
// otherwise block the main process, which also delivers the window's input; and a server
// crash would close the whole app instead of being restarted.
import { utilityProcess } from 'electron';
import path from 'node:path';
import { PROJECT_ROOT } from '../src/server/paths.mjs';

export function startServerProcess({ port, installUpdate = null, onCrash = () => {} }) {
  return new Promise((resolve, reject) => {
    const child = utilityProcess.fork(path.join(PROJECT_ROOT, 'app', 'server-process.mjs'), [], {
      serviceName: 'Sheet Server', stdio: 'inherit',
      env: { ...process.env, SHEET_PORT: String(port), SHEET_INSTALLABLE: installUpdate ? '1' : '' },
    });
    const calls = new Map();
    let next = 0, started = false, stopping = false;
    const call = (type, args) => new Promise((ok, fail) => { const id = ++next; calls.set(id, { ok, fail }); child.postMessage({ type, id, args }); });
    const exited = new Promise(done => child.once('exit', done));
    const server = {
      paths: null,
      prepareReload: options => call('prepareReload', options),
      cancelReload: () => child.postMessage({ type: 'cancelReload' }),
      async stop() {
        stopping = true;
        // A failed final save leaves the server running and usable, as in-process.
        try { await call('stop'); } catch (error) { stopping = false; throw error; }
        child.kill();
        await exited;
      },
    };
    child.on('message', async m => {
      if (m.type === 'ready') { started = true; server.paths = m.paths; resolve(server); }
      else if (m.type === 'failed') reject(Object.assign(Error(m.message), { code: m.code }));
      else if (m.type === 'result') {
        const pending = calls.get(m.id); calls.delete(m.id);
        if (m.error) pending?.fail(Object.assign(Error(m.error), { code: m.code })); else pending?.ok(m.value);
      } else if (m.type === 'install') {
        try { await installUpdate(m.args); child.postMessage({ type: 'installed', id: m.id }); }
        catch (error) { child.postMessage({ type: 'installed', id: m.id, error: error.message }); }
      }
    });
    child.on('exit', code => {
      for (const pending of calls.values()) pending.fail(Error('The Sheet server stopped.'));
      calls.clear();
      if (!started) reject(Error(`The Sheet server exited while starting (code ${code}).`));
      else if (!stopping) onCrash(code);
    });
  });
}
