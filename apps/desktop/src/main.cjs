const { app, BrowserWindow, Menu, dialog, ipcMain, session, shell } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const pkg = require('../package.json')

const DEFAULT_APP_URL = 'https://reelark.entropyark.com/'
const MAX_IMPORT_BYTES = 55 * 1024 * 1024
const SESSION_PARTITION = 'persist:reelark'

function resolveTargetUrl() {
  const arg = process.argv.find((item) => item.startsWith('--app-url='))
  const raw = (arg ? arg.slice('--app-url='.length) : process.env.REELARK_APP_URL || DEFAULT_APP_URL).trim()
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname))) {
      return parsed.toString()
    }
  } catch {
    // Fall back to canonical production URL
  }
  return DEFAULT_APP_URL
}

function resolveAppOrigin(targetUrl) {
  try {
    return new URL(targetUrl).origin
  } catch {
    return 'https://reelark.entropyark.com'
  }
}

function guessMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase()
  const map = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
  }
  return map[ext] || 'application/octet-stream'
}

function isAllowedRemoteUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'https:') return true
    if (parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname)) return true
    return false
  } catch {
    return false
  }
}

process.env.REELARK_DESKTOP_VERSION = pkg.version
const targetUrl = resolveTargetUrl()
const targetOrigin = resolveAppOrigin(targetUrl)
process.env.REELARK_APP_URL = targetUrl

let mainWindow = null

function createApplicationMenu() {
  const isMac = process.platform === 'darwin'
  const navigateTo = (routePath) => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    mainWindow.loadURL(`${targetOrigin}${routePath}`)
  }

  const template = [
    ...(isMac
      ? [{
          label: pkg.productName,
          submenu: [
            { role: 'about', label: `关于 ${pkg.productName}` },
            { type: 'separator' },
            { role: 'hide', label: '隐藏窗口' },
            { role: 'hideOthers', label: '隐藏其他' },
            { type: 'separator' },
            { role: 'quit', label: '退出' },
          ],
        }]
      : []),
    {
      label: '工作台',
      submenu: [
        { label: '舟影创作台', accelerator: 'CmdOrCtrl+1', click: () => navigateTo('/') },
        { label: '电商精图直出', accelerator: 'CmdOrCtrl+2', click: () => navigateTo('/ecommerce-image') },
        { label: '我的作品库', accelerator: 'CmdOrCtrl+3', click: () => navigateTo('/works') },
        { label: '账户与算力', accelerator: 'CmdOrCtrl+4', click: () => navigateTo('/account') },
        { type: 'separator' },
        ...(isMac ? [] : [{ role: 'quit', label: '退出舟影创作台' }]),
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '刷新页面' },
        { role: 'forceReload', label: '强制刷新' },
        { type: 'separator' },
        { role: 'resetZoom', label: '重置缩放' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '切换全屏' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        { label: '客户端下载与更新', click: () => navigateTo('/download') },
        {
          label: '关于舟影创作台',
          click: () => {
            if (!mainWindow || mainWindow.isDestroyed()) return
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: '关于舟影创作台（ReelArk）',
              message: `${pkg.productName} ReelArk v${pkg.version}`,
              detail: `连接服务：${targetOrigin}\n运行平台：${process.platform} (${process.arch})`,
            })
          },
        },
      ],
    },
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function createMainWindow() {
  const iconPath = path.join(__dirname, '..', 'build', 'icon.png')
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    title: '舟影创作台 · ReelArk',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: '#f6f6f2',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      partition: SESSION_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  })

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedRemoteUrl(url)) {
      if (url.startsWith(targetOrigin)) {
        mainWindow.loadURL(url)
      } else {
        void shell.openExternal(url)
      }
    }
    return { action: 'deny' }
  })

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, _errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return
    if (validatedURL && validatedURL.startsWith('file://')) return
    void mainWindow.loadFile(path.join(__dirname, 'offline.html'))
  })

  void mainWindow.loadURL(targetUrl)

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

function registerIpcHandlers() {
  ipcMain.handle('desktop:retry-connect', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return false
    await mainWindow.loadURL(targetUrl)
    return true
  })

  ipcMain.handle('desktop:open-local-files', async (_event, options = {}) => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow
    const accept = options.accept || 'all'
    const filters = accept === 'image'
      ? [{ name: '商品/人物/场景图片', extensions: ['jpg', 'jpeg', 'png', 'webp'] }]
      : accept === 'video'
        ? [{ name: '对标原视频', extensions: ['mp4', 'mov'] }]
        : accept === 'audio'
          ? [{ name: '声音样本', extensions: ['mp3', 'wav'] }]
          : [{ name: '支持的所有素材', extensions: ['jpg', 'jpeg', 'png', 'webp', 'mp4', 'mov', 'mp3', 'wav'] }]

    const result = await dialog.showOpenDialog(win, {
      title: options.title || '选择本地素材导入舟影创作台',
      properties: options.multiple === false ? ['openFile'] : ['openFile', 'multiSelections'],
      filters,
    })
    if (result.canceled || !result.filePaths.length) return []

    const output = []
    for (const filePath of result.filePaths.slice(0, 8)) {
      const stat = fs.statSync(filePath)
      if (stat.size <= 0 || stat.size > MAX_IMPORT_BYTES) {
        throw new Error(`文件 ${path.basename(filePath)} 超出 55MB 限制`)
      }
      const buffer = fs.readFileSync(filePath)
      output.push({
        name: path.basename(filePath),
        mimeType: guessMimeType(filePath),
        size: stat.size,
        dataBase64: buffer.toString('base64'),
      })
    }
    return output
  })

  ipcMain.handle('desktop:export-file', async (_event, options = {}) => {
    const rawUrl = String(options.url || '')
    if (!isAllowedRemoteUrl(rawUrl)) {
      return { saved: false, error: '无效的导出文件地址' }
    }
    const suggestedName = path.basename(String(options.suggestedName || 'reelark-export.bin'))
    const win = BrowserWindow.getFocusedWindow() || mainWindow
    const save = await dialog.showSaveDialog(win, {
      title: '导出作品到本地',
      defaultPath: path.join(app.getPath('downloads'), suggestedName),
    })
    if (save.canceled || !save.filePath) {
      return { canceled: true, saved: false }
    }

    const ses = session.fromPartition(SESSION_PARTITION)
    const response = await ses.fetch(rawUrl, { credentials: 'include' })
    if (!response.ok) {
      return { saved: false, error: `下载文件失败（HTTP ${response.status}）` }
    }
    const arrayBuffer = await response.arrayBuffer()
    fs.writeFileSync(save.filePath, Buffer.from(arrayBuffer))
    return { saved: true, filePath: save.filePath }
  })

  ipcMain.handle('desktop:export-text', async (_event, options = {}) => {
    const content = String(options.content || '')
    const suggestedName = path.basename(String(options.suggestedName || 'reelark-script.md'))
    const win = BrowserWindow.getFocusedWindow() || mainWindow
    const save = await dialog.showSaveDialog(win, {
      title: '保存脚本到本地',
      defaultPath: path.join(app.getPath('downloads'), suggestedName),
    })
    if (save.canceled || !save.filePath) {
      return { canceled: true, saved: false }
    }
    fs.writeFileSync(save.filePath, content, 'utf8')
    return { saved: true, filePath: save.filePath }
  })

  ipcMain.handle('desktop:reveal-in-folder', async (_event, filePath) => {
    if (typeof filePath !== 'string' || !filePath || !fs.existsSync(filePath)) return false
    shell.showItemInFolder(filePath)
    return true
  })
}

const singleLock = app.requestSingleInstanceLock()
if (!singleLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(() => {
    createApplicationMenu()
    registerIpcHandlers()
    createMainWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
