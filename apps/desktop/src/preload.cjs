const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('reelArkDesktop', {
  isDesktop: true,
  platform: process.platform,
  version: process.env.REELARK_DESKTOP_VERSION || '1.0.0',
  appUrl: process.env.REELARK_APP_URL || 'https://reelark.entropyark.com/',
  openLocalFiles: (options = {}) => ipcRenderer.invoke('desktop:open-local-files', options),
  exportFile: (options) => ipcRenderer.invoke('desktop:export-file', options),
  exportText: (options) => ipcRenderer.invoke('desktop:export-text', options),
  revealInFolder: (filePath) => ipcRenderer.invoke('desktop:reveal-in-folder', filePath),
  retryConnect: () => ipcRenderer.invoke('desktop:retry-connect'),
})
