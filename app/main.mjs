// Sheet desktop app (Electron). Opening the app starts Sheet — editor and MCP server on
// http://127.0.0.1:4317 — and quitting it stops both. Nothing runs when the app is closed.
import { app, BrowserWindow, Menu, shell, dialog, session, nativeTheme, clipboard, ipcMain } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { startServerProcess } from './server-host.mjs';
import { sheetPaths, safeFileName, PROJECT_ROOT } from '../src/server/paths.mjs';
import { prepareUpdate, launchUpdate } from './updater.mjs';

const PORT = 4317;
const ORIGIN = `http://127.0.0.1:${PORT}`;
app.setName('Sheet');
nativeTheme.themeSource = 'dark';

if (!app.requestSingleInstanceLock()) app.quit();

let win = null, sheet = null, paths = sheetPaths(), reloading = false;

function readReloadState() {
  const marker = path.join(paths.system, 'reload.json');
  try {
    const state = JSON.parse(fs.readFileSync(marker, 'utf8'));
    fs.rmSync(marker, { force: true });
    return state?.version === 1 && Date.now() - state.requestedAt < 120_000 ? state : null;
  } catch { return null; }
}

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
    sheet = await startServerProcess({ port: PORT, installUpdate: app.isPackaged ? installUpdate : null, onCrash: recover });
    paths = sheet.paths;
  } catch (e) {
    dialog.showErrorBox('Sheet could not start', e.code === 'EADDRINUSE'
      ? `Port ${PORT} is used by another program. Close it and open Sheet again.`
      : e.message);
    app.exit(1);
  }
}

// The server runs in its own process; if it dies, start a new one and reload the editor on it.
async function recover(code) {
  sheet = null;
  if (quitting || reloading) return;
  console.error(`Sheet server exited unexpectedly (code ${code}); restarting it.`);
  await start();
  win?.webContents.reload();
}

function createWindow() {
  const restored = readReloadState();
  const bounds = restored?.bounds;
  const safeBounds = bounds && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(bounds[key]))
    ? { x: bounds.x, y: bounds.y, width: Math.max(960, bounds.width), height: Math.max(600, bounds.height) } : {};
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 960, minHeight: 600,
    ...safeBounds,
    title: 'Sheet', backgroundColor: '#171717', show: false,
    ...(process.platform === 'win32'
      ? { titleBarStyle: 'hidden', titleBarOverlay: { color: '#171717', symbolColor: '#FAFAFA', height: 52 } }
      : { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 19 } }),
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, spellcheck: false, preload: path.join(PROJECT_ROOT, 'app', 'preload.cjs') },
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
  win.once('ready-to-show', () => {
    if (restored?.maximized) win.maximize();
    if (restored?.fullscreen) win.setFullScreen(true);
    win.show();
    if (restored) toast('Sheet reloaded. Latest local changes are ready.');
  });
  // Links to other sites open in the browser, never inside Sheet. Compare whole origins:
  // a prefix test would also admit http://127.0.0.1:43170.
  const isEditor = url => { try { return new URL(url).origin === ORIGIN; } catch { return false; } };
  win.webContents.setWindowOpenHandler(({ url }) => { if (!isEditor(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!isEditor(url)) { e.preventDefault(); shell.openExternal(url); } });
  win.on('closed', () => { win = null; });
}

// Only the editor's main frame may reapply the fixed dark native chrome.
// Colors and dimensions stay fixed here; no renderer-supplied window options cross IPC.
function setTheme(event, theme) {
  if (!win || event.sender !== win.webContents || !event.senderFrame ||
      event.senderFrame !== win.webContents.mainFrame || event.senderFrame.origin !== ORIGIN) {
    throw Error('Theme changes are only available from the Sheet editor.');
  }
  if (theme !== 'dark') throw Error('Unknown Sheet theme. Only dark is supported.');
  const color = '#171717';
  nativeTheme.themeSource = 'dark';
  win.setBackgroundColor(color);
  if (process.platform === 'win32') win.setTitleBarOverlay({ color, symbolColor: '#FAFAFA', height: 52 });
  return { theme };
}

// A full process restart reloads native and server modules as well as editor assets.
// No arbitrary commands or renderer-supplied arguments cross this IPC boundary.
async function reloadApp(event) {
  if (!win || event.sender !== win.webContents || !event.senderFrame ||
      event.senderFrame !== win.webContents.mainFrame || event.senderFrame.origin !== ORIGIN) {
    throw Error('Reload is only available from the Sheet editor.');
  }
  if (reloading) return { status: 'restarting' };
  if (!sheet) throw Error('Sheet is connected to a server started separately. Stop that server, then reopen Sheet so Reload can restart the whole app.');
  reloading = true;
  const marker = path.join(paths.system, 'reload.json');
  try {
    await sheet.prepareReload();
    await Promise.all([session.defaultSession.clearCache(), session.defaultSession.clearCodeCaches({})]);
    session.defaultSession.flushStorageData();
    fs.writeFileSync(marker, JSON.stringify({ version: 1, requestedAt: Date.now(), bounds: win.getNormalBounds(),
      maximized: win.isMaximized(), fullscreen: win.isFullScreen() }));
    await sheet.stop();
    sheet = null;
    app.relaunch();
    // Let the caller receive its result before the old process exits.
    setTimeout(() => app.exit(0), 100);
    return { status: 'restarting' };
  } catch (error) {
    fs.rmSync(marker, { force: true });
    if (sheet) sheet.cancelReload();
    else await start();
    reloading = false;
    throw error;
  }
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
        { label: 'Present Boards', accelerator: 'CmdOrCtrl+Enter', click: () => win?.webContents.executeJavaScript("document.dispatchEvent(new Event('sheet:present'))") },
        { type: 'separator' },
        { label: 'Reload Sheet', accelerator: 'CmdOrCtrl+R', click: () => win?.webContents.executeJavaScript("document.dispatchEvent(new Event('sheet:reload'))") },
        { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'togglefullscreen' },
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
  if (reloading) { e.preventDefault(); return; }
  if (!sheet || quitting) return;
  e.preventDefault();
  quitting = true;
  sheet.stop().then(() => app.exit(0), error => {
    quitting = false;
    dialog.showErrorBox('Sheet could not finish saving', `${error.message}\n\nSheet stayed open to protect your work.`);
  });
});

// Not a top-level await: Electron holds the "ready" event until the entry module has finished loading.
app.whenReady().then(async () => {
  await start();
  ipcMain.handle('sheet:reload', reloadApp);
  ipcMain.handle('sheet:set-theme', setTheme);
  buildMenu();
  saveDownloadsToExports();
  createWindow();
  reportUpdate();
});
