// Expose one fixed action; Node and the IPC transport stay in the isolated world.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sheetDesktop', Object.freeze({
  reload: () => ipcRenderer.invoke('sheet:reload'),
}));
