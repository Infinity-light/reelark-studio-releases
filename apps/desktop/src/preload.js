const { contextBridge, ipcRenderer } = require('electron')

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {}
  const listener = (_event, payload) => {
    callback(payload)
  }
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

contextBridge.exposeInMainWorld('reelArkDesktop', {
  isDesktop: true,
  platform: process.platform,
  version: process.env.REELARK_DESKTOP_VERSION || '1.1.0',
  appUrl: process.env.REELARK_APP_URL || 'https://reelark.entropyark.com/',
  openLocalFiles: (options = {}) => ipcRenderer.invoke('desktop:open-local-files', options),
  uploadStudioAsset: (options) => ipcRenderer.invoke('desktop:upload-studio-asset', options),
  exportFile: (options) => ipcRenderer.invoke('desktop:export-file', options),
  exportText: (options) => ipcRenderer.invoke('desktop:export-text', options),
  revealInFolder: (filePath) => ipcRenderer.invoke('desktop:reveal-in-folder', filePath),
  retryConnect: () => ipcRenderer.invoke('desktop:retry-connect'),
  getOfflineState: () => ipcRenderer.invoke('desktop:get-offline-state'),
  checkForUpdates: () => ipcRenderer.invoke('desktop:check-updates'),
  notify: (options) => ipcRenderer.invoke('desktop:notify', options),
  onNavigate: (callback) => subscribe('desktop:navigate', callback),
  onUpdateStatus: (callback) => subscribe('desktop:update-status', callback),
})
