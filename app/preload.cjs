// Expose narrow actions; Node and the IPC transport stay in the isolated world.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sheetDesktop', Object.freeze({
  reload: () => ipcRenderer.invoke('sheet:reload'),
  setTheme: theme => theme === 'dark'
    ? ipcRenderer.invoke('sheet:set-theme', 'dark')
    : Promise.reject(Error('Unknown Sheet theme. Only dark is supported.')),
}));
