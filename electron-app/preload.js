// Preload script - runs before web content loads.
// Exposes the one call the first-run setup window needs.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('foxstream', {
  saveTmdbKey: (key) => ipcRenderer.invoke('foxstream:save-tmdb-key', key)
});
