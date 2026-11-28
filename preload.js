// Exposes a small, explicit bridge to the renderer (contextIsolation stays
// on, nodeIntegration stays off) — only these two native-dialog actions are
// reachable from the page, nothing else of Node/Electron.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('yuki', {
  pickFolder: () => ipcRenderer.invoke('yuki:pick-folder'),
  saveCsv: (defaultName, content) => ipcRenderer.invoke('yuki:save-csv', { defaultName, content })
})
