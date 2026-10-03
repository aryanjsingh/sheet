// Sheet desktop app (Electron). Opening the app starts Sheet — editor and MCP server on
// http://127.0.0.1:4317 — and quitting it stops both. Nothing runs when the app is closed.
import { app, BrowserWindow, Menu, shell, dialog, session, nativeTheme, clipboard } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { startSheet } from '../src/server/main.mjs';
import { sheetPaths } from '../src/server/paths.mjs';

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
    sheet = await startSheet({ port: PORT });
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
    titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 13 },
    webPreferences: { contextIsolation: true, sandbox: true, spellcheck: false },
  });
  win.loadURL(ORIGIN);
  win.once('ready-to-show', () => win.show());
  // Links to other sites open in the browser, never inside Sheet.
  win.webContents.setWindowOpenHandler(({ url }) => { if (!url.startsWith(ORIGIN)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(ORIGIN)) { e.preventDefault(); shell.openExternal(url); } });
  win.on('closed', () => { win = null; });
}

// Exports from the editor are saved straight into the data folder's Exports/.
function saveDownloadsToExports() {
  session.defaultSession.on('will-download', (_e, item) => {
    fs.mkdirSync(paths.exports, { recursive: true });
    const ext = path.extname(item.getFilename()), base = path.basename(item.getFilename(), ext);
    let target = path.join(paths.exports, item.getFilename()), n = 1;
    while (fs.existsSync(target)) target = path.join(paths.exports, `${base} ${++n}${ext}`);
    item.setSavePath(target);
    item.once('done', (_ev, state) => { if (state === 'completed') win?.webContents.executeJavaScript(`window.sheetToast?.(${JSON.stringify(`Saved to Sheet/Exports/${path.basename(target)}`)})`).catch(() => {}); });
  });
}

function buildMenu() {
  const mcpUrl = `${ORIGIN}/mcp`;
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Sheet', submenu: [
      { role: 'about' },
      { label: 'Team…', click: () => win?.webContents.executeJavaScript("document.dispatchEvent(new Event('sheet:team'))") },
      { type: 'separator' }, { role: 'services' }, { type: 'separator' },
      { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' },
    ] },
    {
      label: 'File', submenu: [
        { label: 'Show Files in Finder', accelerator: 'Shift+CmdOrCtrl+O', click: () => shell.openPath(paths.root) },
        { label: 'Show Exports in Finder', click: () => shell.openPath(paths.exports) },
        { type: 'separator' },
        { label: 'Copy MCP Address', click: () => clipboard.writeText(mcpUrl) },
        { label: 'Copy Claude Code Command', click: () => clipboard.writeText(`claude mcp add --transport http --scope user sheet ${mcpUrl}`) },
        { type: 'separator' },
        { label: 'New File', accelerator: 'CmdOrCtrl+T', click: () => win?.webContents.executeJavaScript("document.dispatchEvent(new Event('sheet:new-file'))") },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => win?.webContents.executeJavaScript("document.dispatchEvent(new Event('sheet:close-tab'))") },
        { role: 'close', label: 'Close Window', accelerator: 'Shift+CmdOrCtrl+W' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View', submenu: [
        { role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
    { role: 'help', submenu: [{ label: `MCP server: ${mcpUrl}`, enabled: false }, { label: 'Open the Sheet folder (~/Sheet)', click: () => shell.openPath(paths.root) }] },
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
});
