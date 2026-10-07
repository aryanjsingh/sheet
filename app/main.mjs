// Sheet desktop app (Electron). Opening the app starts Sheet — editor and MCP server on
// http://127.0.0.1:4317 — and quitting it stops both. Nothing runs when the app is closed.
import { app, BrowserWindow, Menu, shell, dialog, session, nativeTheme, clipboard } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { startSheet } from '../src/server/main.mjs';
import { sheetPaths, safeFileName } from '../src/server/paths.mjs';
import { prepareUpdate, launchUpdate } from './updater.mjs';

const PORT = 4317;
const ORIGIN = `http://127.0.0.1:${PORT}`;
app.setName('Sheet');
nativeTheme.themeSource = 'dark';

if (!app.requestSingleInstanceLock()) app.quit();

let win = null, sheet = null, paths = sheetPaths();

// Another Sheet (e.g. `npm start` in a terminal) may already be serving this port; then just show it.
async function runningSheet() {
  try {
    const r = await fetch(`${ORIGIN}/api/health`, { signal: AbortSignal.timeout(1500) });
    const body = r.ok ? await r.json() : null;
    return body?.app === 'sheet' ? body : null;
  } catch { return null; }
}

async function start() {
  const existing = await runningSheet();
  if (existing) { paths = sheetPaths(existing.data); return; }
  try {
    sheet = await startSheet({ port: PORT, installUpdate: app.isPackaged ? installUpdate : null });
    paths = sheet.paths;
  } catch (e) {
    dialog.showErrorBox('Sheet could not start', e.code === 'EADDRINUSE'
      ? `Port ${PORT} is used by another program. Close it and open Sheet again.`
      : e.stack || e.message);
    app.exit(1);
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 960, minHeight: 600,
    title: 'Sheet', backgroundColor: '#2C2C2C', show: false,
    ...(process.platform === 'win32'
      ? { titleBarStyle: 'hidden', titleBarOverlay: { color: '#2C2C2C', symbolColor: '#FFFFFF', height: 40 } }
      : { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 13 } }),
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, spellcheck: false },
  });
  const syncWindowControls = () => {
    if (!win) return;
    win.webContents.executeJavaScript(`
      document.documentElement.classList.add('in-app'${process.platform === 'win32' ? ", 'win'" : ''});
      document.documentElement.classList.toggle('mac-window-controls', ${process.platform === 'darwin' && !win.isFullScreen()});
    `).catch(() => {});
  };
  win.webContents.on('did-finish-load', syncWindowControls);
  win.on('enter-full-screen', syncWindowControls);
  win.on('leave-full-screen', syncWindowControls);
  win.loadURL(ORIGIN);
  win.once('ready-to-show', () => win.show());
  // Links to other sites open in the browser, never inside Sheet.
  win.webContents.setWindowOpenHandler(({ url }) => { if (!url.startsWith(ORIGIN)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(ORIGIN)) { e.preventDefault(); shell.openExternal(url); } });
  win.on('closed', () => { win = null; });
}

function toast(message, error = false) {
  win?.webContents.executeJavaScript(`window.sheetToast?.(${JSON.stringify(message)}, { error: ${error} })`).catch(() => {});
}

// Exports from the editor are saved straight into the data folder's Exports/.
function saveDownloadsToExports() {
  session.defaultSession.on('will-download', (_e, item) => {
    fs.mkdirSync(paths.exports, { recursive: true });
    const name = safeFileName(item.getFilename()), ext = path.extname(name), base = path.basename(name, ext);
    let target = path.join(paths.exports, name), n = 1;
    while (fs.existsSync(target)) target = path.join(paths.exports, `${base} ${++n}${ext}`);
    item.setSavePath(target);
    item.once('done', (_ev, state) => {
      toast(state === 'completed' ? `Saved to Sheet/Exports/${path.basename(target)}` : 'Download could not be saved. Try again.', state !== 'completed');
    });
  });
}

// Called by the server once the release archive is downloaded and verified. The swap
// script waits for this process to exit, replaces the app and opens the new version.
async function installUpdate({ archive, version, workDir }) {
  const plan = await prepareUpdate({ archive, version, workDir, executable: app.getPath('exe') });
  const marker = path.join(paths.system, 'update.json');
  fs.writeFileSync(marker, JSON.stringify({ version, from: app.getVersion() }));
  try { await launchUpdate(plan, { pid: process.pid, log: path.join(paths.system, 'update.log') }); }
  catch (error) {
    fs.rmSync(marker, { force: true });
    fs.rmSync(plan.staging, { recursive: true, force: true });
    throw error;
  }
  setTimeout(() => app.quit(), 400); // let the editor receive its answer first
}

// After an update restart, say whether the new version is the one now running.
function reportUpdate() {
  const file = path.join(paths.system || '', 'update.json');
  let pending;
  try { pending = JSON.parse(fs.readFileSync(file, 'utf8')); fs.rmSync(file, { force: true }); } catch { return; }
  if (pending?.version === app.getVersion()) {
    win?.webContents.once('did-finish-load', () => toast(`Sheet updated to ${pending.version}`));
  } else {
    dialog.showMessageBox({ type: 'warning', message: `Sheet ${pending?.version} could not be installed`,
      detail: `Sheet ${app.getVersion()} is still installed. Details are in ${path.join(paths.system, 'update.log')}.` }).catch(() => {});
  }
}

function buildMenu() {
  const mcpUrl = `${ORIGIN}/mcp`;
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ label: 'Sheet', submenu: [
      { role: 'about' },
      { label: 'Team…', click: () => win?.webContents.executeJavaScript("document.dispatchEvent(new Event('sheet:team'))") },
      { type: 'separator' }, { role: 'services' }, { type: 'separator' },
      { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' },
    ] }] : []),
    {
      label: 'File', submenu: [
        ...(process.platform === 'darwin' ? [] : [{ label: 'Team…', click: () => win?.webContents.executeJavaScript("document.dispatchEvent(new Event('sheet:team'))") }, { type: 'separator' }]),
        { label: process.platform === 'darwin' ? 'Show Files in Finder' : 'Show Files in Explorer', accelerator: 'Shift+CmdOrCtrl+O', click: () => shell.openPath(paths.root) },
        { label: process.platform === 'darwin' ? 'Show Exports in Finder' : 'Show Exports in Explorer', click: () => shell.openPath(paths.exports) },
        { type: 'separator' },
        { label: 'Copy MCP Address', click: () => clipboard.writeText(mcpUrl) },
        { label: 'Copy Claude Code Command', click: () => clipboard.writeText(`claude mcp add --transport http --scope user sheet ${mcpUrl}`) },
        { type: 'separator' },
        { label: 'New File', accelerator: 'CmdOrCtrl+T', click: () => win?.webContents.executeJavaScript("document.dispatchEvent(new Event('sheet:new-file'))") },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => win?.webContents.executeJavaScript("document.dispatchEvent(new Event('sheet:close-tab'))") },
        { role: 'close', label: 'Close Window', accelerator: 'Shift+CmdOrCtrl+W' },
        ...(process.platform === 'darwin' ? [] : [{ type: 'separator' }, { role: 'quit' }]),
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View', submenu: [
        { role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'togglefullscreen' },
      ],
    },
    ...(process.platform === 'darwin' ? [{ role: 'windowMenu' }] : []),
    { role: 'help', submenu: [...(process.platform === 'darwin' ? [] : [{ role: 'about' }, { type: 'separator' }]), { label: `MCP server: ${mcpUrl}`, enabled: false }, { label: 'Open the Sheet folder (~/Sheet)', click: () => shell.openPath(paths.root) }] },
  ]));
}

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on('activate', () => { if (!win && app.isReady()) createWindow(); });
app.on('window-all-closed', () => app.quit());

let quitting = false;
app.on('before-quit', e => {
  if (!sheet || quitting) return;
  e.preventDefault();
  quitting = true;
  sheet.stop().finally(() => app.exit(0));
});

// Not a top-level await: Electron holds the "ready" event until the entry module has finished loading.
app.whenReady().then(async () => {
  await start();
  buildMenu();
  saveDownloadsToExports();
  createWindow();
  reportUpdate();
});
