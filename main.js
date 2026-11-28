// Electron main process. Starts the existing Express server (server.js) as
// an in-process HTTP listener on loopback, points a native window at it,
// and shuts everything down — including any in-flight ffmpeg/yt-dlp child
// processes — the moment the window closes. Nothing keeps running once the
// app is closed.

const { app: electronApp, BrowserWindow, shell, ipcMain, dialog } = require('electron')
const path = require('path')
const fs = require('fs')

// Route the server's working data (uploads/, mp3s_* temp folders) to a
// writable per-user folder — the installed app's own directory (e.g.
// Program Files) usually isn't writable. Must be set BEFORE requiring
// server.js, since server.js reads it once at module load.
process.env.YUKI_WORK_DIR = path.join(electronApp.getPath('userData'), 'data')

const PORT = 47893
const { app: expressApp, killAllChildren } = require('./server.js')

let mainWindow = null
let httpServer = null

function createWindow () {
  mainWindow = new BrowserWindow({
    width: 1040,
    height: 760,
    minWidth: 820,
    minHeight: 600,
    backgroundColor: '#0b0d12',
    title: "Yuki Tunes",
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js')
    },
    show: false
  })

  mainWindow.once('ready-to-show', () => mainWindow.show())
  mainWindow.loadURL(`http://127.0.0.1:${PORT}/`)

  // open "Source code" / external links in the real browser, not in-app
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })
}

ipcMain.handle('yuki:pick-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose a destination folder',
    properties: ['openDirectory', 'createDirectory']
  })
  if (result.canceled || !result.filePaths.length) return null
  return result.filePaths[0]
})

ipcMain.handle('yuki:save-csv', async (event, { defaultName, content }) => {
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Save playlist CSV',
    defaultPath: defaultName || 'playlist.csv',
    filters: [{ name: 'CSV files', extensions: ['csv'] }]
  })
  if (result.canceled || !result.filePath) return null
  await fs.promises.writeFile(result.filePath, content, 'utf8')
  return result.filePath
})

electronApp.whenReady().then(() => {
  httpServer = expressApp.listen(PORT, '127.0.0.1', () => {
    createWindow()
  })

  electronApp.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

function shutdown () {
  console.log('Shutting down — stopping server and any active downloads...')
  killAllChildren()
  if (httpServer) httpServer.close()
}

electronApp.on('window-all-closed', () => {
  shutdown()
  electronApp.quit()
})

electronApp.on('before-quit', shutdown)
