const { app, BrowserWindow, Menu, Notification, clipboard, dialog, ipcMain, session, shell } = require('electron')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')
const path = require('node:path')
const { Readable, Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { pathToFileURL } = require('node:url')
const log = require('electron-log/main')
const windowStateKeeper = require('electron-window-state')
const { autoUpdater } = require('electron-updater')
const pkg = require('../package.json')

const DEFAULT_APP_URL = 'https://reelark.entropyark.com/'
const MAX_IMPORT_BYTES = 55 * 1024 * 1024
const MAX_EXPORT_BYTES = 500 * 1024 * 1024
const MAX_TEXT_EXPORT_BYTES = 10 * 1024 * 1024
const EXPORT_TIMEOUT_MS = 120 * 1000
const UPLOAD_TIMEOUT_MS = 120 * 1000
const SESSION_PARTITION = 'persist:reelark'
const LRU_LIMIT = 100
const ALLOWED_PERMISSIONS = new Set([
  'media',
  'notifications',
  'clipboard-read',
  'clipboard-sanitized-write',
])
const ALLOWED_STUDIO_ASSET_KINDS = new Set([
  'PRODUCT',
  'MODEL',
  'SCENE',
  'REFERENCE_VIDEO',
  'REFERENCE_AUDIO',
  'BENCHMARK_FRAME',
])
const OFFLINE_HTML_PATH = path.join(__dirname, 'offline.html')
const OFFLINE_FILE_URL = pathToFileURL(OFFLINE_HTML_PATH).href

log.initialize()
log.transports.file.level = 'info'

function createLruSet(maxSize) {
  const map = new Map()
  return {
    add(value) {
      if (map.has(value)) map.delete(value)
      map.set(value, Date.now())
      if (map.size > maxSize) {
        const oldestKey = map.keys().next().value
        if (oldestKey !== undefined) map.delete(oldestKey)
      }
    },
    has(value) {
      if (!map.has(value)) return false
      map.delete(value)
      map.set(value, Date.now())
      return true
    },
  }
}

function createLruMap(maxSize) {
  const map = new Map()
  return {
    set(key, value) {
      if (map.has(key)) map.delete(key)
      map.set(key, value)
      if (map.size > maxSize) {
        const oldestKey = map.keys().next().value
        if (oldestKey !== undefined) map.delete(oldestKey)
      }
    },
    get(key) {
      if (!map.has(key)) return undefined
      const val = map.get(key)
      map.delete(key)
      map.set(key, val)
      return val
    },
    delete(key) {
      map.delete(key)
    },
  }
}

const exportedPathWhitelist = createLruSet(LRU_LIMIT)
const pickedFileHandles = createLruMap(LRU_LIMIT)

function isLocalhostDevUrl(parsed) {
  return parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
}

function resolveTargetUrl() {
  // EL-01: In packaged builds, lock strictly to the canonical production URL and ignore CLI/env overrides.
  if (app.isPackaged) {
    return DEFAULT_APP_URL
  }
  const arg = process.argv.find((item) => item.startsWith('--app-url='))
  const raw = (arg ? arg.slice('--app-url='.length) : process.env.REELARK_APP_URL || DEFAULT_APP_URL).trim()
  try {
    const parsed = new URL(raw)
    if (parsed.origin === 'https://reelark.entropyark.com' || isLocalhostDevUrl(parsed)) {
      return parsed.toString()
    }
  } catch {
    // Fall back to canonical production URL
  }
  return DEFAULT_APP_URL
}

function resolveAppOrigin(urlStr) {
  try {
    return new URL(urlStr).origin
  } catch {
    return 'https://reelark.entropyark.com'
  }
}

function isSameOriginUrl(rawUrl, expectedOrigin) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false
  try {
    return new URL(rawUrl).origin === expectedOrigin
  } catch {
    return false
  }
}

function isOfflinePageUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false
  try {
    const parsed = new URL(rawUrl)
    const expected = new URL(OFFLINE_FILE_URL)
    return parsed.protocol === 'file:' && decodeURIComponent(parsed.pathname).toLowerCase() === decodeURIComponent(expected.pathname).toLowerCase()
  } catch {
    return false
  }
}

function isSafeExternalHttpsUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl || /[\r\n\0]/.test(rawUrl)) return false
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password
  } catch {
    return false
  }
}

function isAllowedExportUrl(rawUrl, expectedOrigin) {
  if (typeof rawUrl !== 'string' || !rawUrl || /[\r\n\0]/.test(rawUrl)) return false
  try {
    const parsed = new URL(rawUrl)
    if (parsed.username || parsed.password) return false
    if (parsed.origin === expectedOrigin) {
      return parsed.protocol === 'https:' || (!app.isPackaged && isLocalhostDevUrl(parsed))
    }
    if (parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    if (
      host === 'reelark.entropyark.com'
      || host === 'github.com'
      || host.endsWith('.githubusercontent.com')
      || host.endsWith('.aliyuncs.com')
    ) {
      return true
    }
    return false
  } catch {
    return false
  }
}

function sanitizeFileName(rawName, fallback) {
  const base = path.basename(String(rawName || fallback)).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim()
  return base && base !== '.' && base !== '..' ? base.slice(0, 140) : fallback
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

process.env.REELARK_DESKTOP_VERSION = pkg.version
const targetUrl = resolveTargetUrl()
const targetOrigin = resolveAppOrigin(targetUrl)
process.env.REELARK_APP_URL = targetUrl

if (process.platform === 'win32') {
  app.setAppUserModelId('com.entropyark.reelark')
}

let mainWindow = null
let lastKnownRoute = '/'
let crashTimestamps = []
let updateCheckInFlight = false

function assertTrustedSender(event, options = {}) {
  const allowOffline = Boolean(options.allowOffline)
  const frameUrl = event?.senderFrame?.url || event?.sender?.getURL?.() || ''
  if (mainWindow && !mainWindow.isDestroyed() && event?.sender !== mainWindow.webContents) {
    throw new Error('Untrusted IPC sender window')
  }
  if (isSameOriginUrl(frameUrl, targetOrigin)) {
    return
  }
  if (allowOffline && isOfflinePageUrl(frameUrl)) {
    return
  }
  log.warn(`Blocked untrusted IPC call from origin: ${frameUrl}`)
  throw new Error('Untrusted IPC sender origin')
}

function rememberRouteFromUrl(rawUrl) {
  if (!isSameOriginUrl(rawUrl, targetOrigin)) return
  try {
    const parsed = new URL(rawUrl)
    lastKnownRoute = `${parsed.pathname || '/'}${parsed.search || ''}`
  } catch {
    // Ignore malformed URL
  }
}

function navigateSpaOrLoad(routePath) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const safePath = typeof routePath === 'string' && routePath.startsWith('/') ? routePath : '/'
  lastKnownRoute = safePath
  const currentUrl = mainWindow.webContents.getURL()
  if (isSameOriginUrl(currentUrl, targetOrigin)) {
    mainWindow.webContents.send('desktop:navigate', safePath)
  } else {
    void mainWindow.loadURL(`${targetOrigin}${safePath}`)
  }
}

function emitUpdateStatus(status, detail) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const currentUrl = mainWindow.webContents.getURL()
  if (!isSameOriginUrl(currentUrl, targetOrigin)) return
  mainWindow.webContents.send('desktop:update-status', { status, detail })
}

async function checkForUpdates(interactive = false) {
  if (!app.isPackaged) {
    if (interactive && mainWindow && !mainWindow.isDestroyed()) {
      await dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: '检查更新',
        message: `当前运行开发模式（v${pkg.version}），仅正式安装版支持自动检查更新。`,
      })
    }
    return { status: 'dev-skipped', version: pkg.version }
  }
  if (updateCheckInFlight) return { status: 'checking', version: pkg.version }
  updateCheckInFlight = true
  try {
    const result = await autoUpdater.checkForUpdates()
    const latestVersion = result?.updateInfo?.version || pkg.version
    if (latestVersion === pkg.version) {
      emitUpdateStatus('up-to-date', `当前已是最新版本 v${pkg.version}`)
      if (interactive && mainWindow && !mainWindow.isDestroyed()) {
        await dialog.showMessageBox(mainWindow, {
          type: 'info',
          title: '已是最新版本',
          message: `舟影创作台 v${pkg.version} 已是最新版本。`,
        })
      }
      return { status: 'up-to-date', version: pkg.version }
    }
    emitUpdateStatus('available', `发现新版本 v${latestVersion}`)
    if (mainWindow && !mainWindow.isDestroyed()) {
      const choice = await dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: '发现舟影创作台新版本',
        message: `发现新版本 v${latestVersion}（当前 v${pkg.version}）`,
        detail: '是否立即前往下载并更新？',
        buttons: ['立即下载更新', '稍后再说'],
        defaultId: 0,
        cancelId: 1,
      })
      if (choice.response === 0) {
        void autoUpdater.downloadUpdate()
      }
    }
    return { status: 'available', version: latestVersion }
  } catch (err) {
    log.warn('Auto-update check failed:', err?.message || err)
    emitUpdateStatus('error', '检查更新暂时不可用')
    if (interactive && mainWindow && !mainWindow.isDestroyed()) {
      await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: '检查更新失败',
        message: '暂时无法连接更新服务器，请稍后在「客户端下载」页面查看最新版本。',
      })
    }
    return { status: 'error', error: String(err?.message || err) }
  } finally {
    updateCheckInFlight = false
  }
}

function configureAutoUpdater() {
  autoUpdater.logger = log
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = true

  autoUpdater.on('download-progress', (progress) => {
    if (mainWindow && !mainWindow.isDestroyed() && typeof progress?.percent === 'number') {
      mainWindow.setProgressBar(Math.max(0, Math.min(1, progress.percent / 100)))
    }
    emitUpdateStatus('downloading', `正在下载更新 ${Math.round(progress?.percent || 0)}%`)
  })

  autoUpdater.on('update-downloaded', async (info) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setProgressBar(-1)
    }
    emitUpdateStatus('downloaded', `新版本 v${info?.version || ''} 已就绪`)
    if (!mainWindow || mainWindow.isDestroyed()) return
    const choice = await dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: '更新已就绪',
      message: `舟影创作台 v${info?.version || ''} 已下载完成`,
      detail: '立即重启并安装更新，或等待下次退出应用时自动完成更新。',
      buttons: ['立即重启更新', '稍后更新'],
      defaultId: 0,
      cancelId: 1,
    })
    if (choice.response === 0) {
      autoUpdater.quitAndInstall()
    }
  })

  autoUpdater.on('error', (err) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setProgressBar(-1)
    }
    log.warn('Auto-updater error:', err?.message || err)
  })
}

function configureSessionSecurity() {
  const ses = session.fromPartition(SESSION_PARTITION)
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const requestingUrl = details?.requestingUrl || webContents?.getURL?.() || ''
    const allowed = ALLOWED_PERMISSIONS.has(permission) && isSameOriginUrl(requestingUrl, targetOrigin)
    if (!allowed) {
      log.warn(`Denied permission "${permission}" for ${requestingUrl}`)
    }
    callback(allowed)
  })
  ses.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    const origin = requestingOrigin || resolveAppOrigin(webContents?.getURL?.() || '')
    return ALLOWED_PERMISSIONS.has(permission) && origin === targetOrigin
  })
}

function createApplicationMenu() {
  const isMac = process.platform === 'darwin'
  const template = [
    ...(isMac
      ? [{
          label: pkg.productName,
          submenu: [
            { role: 'about', label: `关于 ${pkg.productName}` },
            { label: '检查更新…', click: () => { void checkForUpdates(true) } },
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
        { label: '舟影创作台', accelerator: 'CmdOrCtrl+1', click: () => navigateSpaOrLoad('/') },
        { label: '电商精图直出', accelerator: 'CmdOrCtrl+2', click: () => navigateSpaOrLoad('/ecommerce-image') },
        { label: '我的作品库', accelerator: 'CmdOrCtrl+3', click: () => navigateSpaOrLoad('/works') },
        { label: '账户与算力', accelerator: 'CmdOrCtrl+4', click: () => navigateSpaOrLoad('/account') },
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
        { label: '检查更新', click: () => { void checkForUpdates(true) } },
        { label: '客户端下载与版本说明', click: () => navigateSpaOrLoad('/download') },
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

function attachContextMenu(webContents) {
  webContents.on('context-menu', (_event, params) => {
    const items = []
    if (params.isEditable) {
      items.push(
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切', enabled: params.editFlags.canCut },
        { role: 'copy', label: '复制', enabled: params.editFlags.canCopy },
        { role: 'paste', label: '粘贴', enabled: params.editFlags.canPaste },
        { role: 'selectAll', label: '全选' },
      )
    } else if (params.selectionText) {
      items.push({ role: 'copy', label: '复制选中文字' })
    }
    if (params.linkURL && isSafeExternalHttpsUrl(params.linkURL)) {
      if (items.length) items.push({ type: 'separator' })
      items.push({
        label: '复制链接地址',
        click: () => clipboard.writeText(params.linkURL),
      })
    }
    if (params.mediaType === 'image' && params.srcURL && isAllowedExportUrl(params.srcURL, targetOrigin)) {
      if (items.length) items.push({ type: 'separator' })
      items.push({
        label: '复制图片地址',
        click: () => clipboard.writeText(params.srcURL),
      })
    }
    if (!items.length) return
    Menu.buildFromTemplate(items).popup({ window: mainWindow || undefined })
  })
}

function createMainWindow() {
  const iconPath = path.join(__dirname, '..', 'build', 'icon.png')
  const winState = windowStateKeeper({
    defaultWidth: 1440,
    defaultHeight: 900,
  })

  mainWindow = new BrowserWindow({
    x: winState.x,
    y: winState.y,
    width: winState.width,
    height: winState.height,
    minWidth: 1024,
    minHeight: 680,
    title: '舟影创作台 · ReelArk',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: '#f6f6f2',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      partition: SESSION_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      disableBlinkFeatures: 'Auxclick',
      webviewTag: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  })

  winState.manage(mainWindow)

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show()
      if (app.isPackaged) {
        setTimeout(() => { void checkForUpdates(false) }, 10_000)
      }
    }
  })

  // EL-01: Strict same-origin navigation lock
  mainWindow.webContents.on('will-navigate', (event, navUrl) => {
    if (isSameOriginUrl(navUrl, targetOrigin)) {
      rememberRouteFromUrl(navUrl)
      return
    }
    if (isOfflinePageUrl(navUrl)) {
      return
    }
    log.warn(`Blocked cross-origin navigation to: ${navUrl}`)
    event.preventDefault()
  })

  mainWindow.webContents.on('will-redirect', (event, navUrl) => {
    if (isSameOriginUrl(navUrl, targetOrigin)) {
      rememberRouteFromUrl(navUrl)
      return
    }
    log.warn(`Blocked cross-origin redirect to: ${navUrl}`)
    event.preventDefault()
  })

  mainWindow.webContents.on('did-navigate', (_event, navUrl) => {
    rememberRouteFromUrl(navUrl)
  })
  mainWindow.webContents.on('did-navigate-in-page', (_event, navUrl) => {
    rememberRouteFromUrl(navUrl)
  })

  // EL-01: Strict new URL(url).origin comparison in setWindowOpenHandler (blocks prefix-spoof .evil.com)
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSameOriginUrl(url, targetOrigin)) {
      void mainWindow.loadURL(url)
    } else if (isSafeExternalHttpsUrl(url)) {
      void shell.openExternal(url)
    } else {
      log.warn(`Blocked unsafe window.open target: ${url}`)
    }
    return { action: 'deny' }
  })

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, _errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return
    if (isOfflinePageUrl(validatedURL)) return
    rememberRouteFromUrl(validatedURL)
    void mainWindow.loadFile(OFFLINE_HTML_PATH)
  })

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    log.error('Renderer process gone:', details)
    const now = Date.now()
    crashTimestamps = crashTimestamps.filter((ts) => now - ts < 60_000)
    crashTimestamps.push(now)
    if (crashTimestamps.length <= 3 && mainWindow && !mainWindow.isDestroyed()) {
      void mainWindow.loadURL(`${targetOrigin}${lastKnownRoute}`)
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      void dialog.showMessageBox(mainWindow, {
        type: 'error',
        title: '页面渲染异常',
        message: '舟影创作台页面发生异常中断，请点击「视图 -> 刷新页面」或重启客户端。',
      })
    }
  })

  mainWindow.on('unresponsive', async () => {
    log.warn('Main window became unresponsive')
    if (!mainWindow || mainWindow.isDestroyed()) return
    const res = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: '页面暂时无响应',
      message: '舟影创作台当前响应较慢，是否立即重新加载当前页面？',
      buttons: ['继续等待', '重新加载'],
      defaultId: 0,
      cancelId: 0,
    })
    if (res.response === 1 && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.reload()
    }
  })

  attachContextMenu(mainWindow.webContents)

  void mainWindow.loadURL(targetUrl)

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

async function streamUploadFileToStudio({ filePath, fileName, mimeType, projectId, kind }) {
  const ses = session.fromPartition(SESSION_PARTITION)
  const cookies = await ses.cookies.get({ url: targetOrigin })
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ')

  const endpoint = new URL(`/api/ai/studio/projects/${encodeURIComponent(projectId)}/assets`, targetOrigin)
  const boundary = `----ReelArkDesktop${crypto.randomBytes(12).toString('hex')}`
  const safeName = sanitizeFileName(fileName, 'upload.bin').replace(/"/g, '_')
  const stat = await fs.promises.stat(filePath)
  if (stat.size <= 0 || stat.size > MAX_IMPORT_BYTES) {
    throw new Error(`文件 ${safeName} 超出 55MB 限制`)
  }

  const headPart = Buffer.from(
    `--${boundary}\r\n`
    + `Content-Disposition: form-data; name="kind"\r\n\r\n`
    + `${kind}\r\n`
    + `--${boundary}\r\n`
    + `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n`
    + `Content-Type: ${mimeType || 'application/octet-stream'}\r\n\r\n`,
    'utf8',
  )
  const tailPart = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
  const totalLength = headPart.length + stat.size + tailPart.length
  const transport = endpoint.protocol === 'https:' ? https : http

  return new Promise((resolve, reject) => {
    const req = transport.request(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(totalLength),
          ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        },
        timeout: UPLOAD_TIMEOUT_MS,
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json = null
          try {
            json = JSON.parse(text)
          } catch {
            // Non-JSON response
          }
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            if (json && typeof json.code !== 'undefined') {
              if (json.code !== 0) {
                reject(new Error(String(json.message || '素材上传失败')))
                return
              }
              resolve(json.data)
              return
            }
            resolve(json)
            return
          }
          const errMsg = Array.isArray(json?.message)
            ? json.message[0]
            : (json?.message || `上传失败（HTTP ${res.statusCode || 0}）`)
          reject(new Error(String(errMsg)))
        })
      },
    )

    req.on('timeout', () => {
      req.destroy(new Error('素材上传超时，请检查网络后重试'))
    })
    req.on('error', reject)

    req.write(headPart)
    const fileStream = fs.createReadStream(filePath)
    fileStream.on('error', (err) => {
      req.destroy(err)
    })
    fileStream.on('end', () => {
      req.end(tailPart)
    })
    fileStream.pipe(req, { end: false })
  })
}

function registerIpcHandlers() {
  ipcMain.handle('desktop:get-offline-state', async (event) => {
    assertTrustedSender(event, { allowOffline: true })
    return { lastRoute: lastKnownRoute, targetOrigin }
  })

  ipcMain.handle('desktop:retry-connect', async (event) => {
    assertTrustedSender(event, { allowOffline: true })
    if (!mainWindow || mainWindow.isDestroyed()) return false
    const ses = session.fromPartition(SESSION_PARTITION)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 6000)
    try {
      const probe = await ses.fetch(`${targetOrigin}/api/health`, {
        method: 'GET',
        signal: controller.signal,
      })
      if (!probe.ok) return false
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
    const restorePath = lastKnownRoute && lastKnownRoute.startsWith('/') ? lastKnownRoute : '/'
    await mainWindow.loadURL(`${targetOrigin}${restorePath}`)
    return true
  })

  // EL-03: Return lightweight file handles (ZERO Base64 over IPC)
  ipcMain.handle('desktop:open-local-files', async (event, options = {}) => {
    assertTrustedSender(event)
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
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMPORT_BYTES) {
        throw new Error(`文件 ${path.basename(filePath)} 超出 55MB 限制`)
      }
      const handleId = crypto.randomUUID()
      const name = path.basename(filePath)
      const mimeType = guessMimeType(filePath)
      pickedFileHandles.set(handleId, {
        filePath,
        name,
        mimeType,
        size: stat.size,
        expiresAt: Date.now() + 30 * 60_000,
      })
      output.push({ handleId, name, mimeType, size: stat.size })
    }
    return output
  })

  // EL-03: True disk-to-network streaming upload directly from main process
  ipcMain.handle('desktop:upload-studio-asset', async (event, options = {}) => {
    assertTrustedSender(event)
    const handleId = String(options.handleId || '')
    const projectId = String(options.projectId || '')
    const kind = String(options.kind || '')
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(projectId)) {
      throw new Error('无效的项目标识')
    }
    if (!ALLOWED_STUDIO_ASSET_KINDS.has(kind)) {
      throw new Error('不支持的素材类型')
    }
    const entry = pickedFileHandles.get(handleId)
    if (!entry || entry.expiresAt < Date.now()) {
      pickedFileHandles.delete(handleId)
      throw new Error('所选文件会话已过期，请重新选择文件')
    }
    return streamUploadFileToStudio({
      filePath: entry.filePath,
      fileName: entry.name,
      mimeType: entry.mimeType,
      projectId,
      kind,
    })
  })

  // EL-02: Whitelisted domain + streaming write + 500MB cap + 120s timeout + taskbar progress bar
  ipcMain.handle('desktop:export-file', async (event, options = {}) => {
    assertTrustedSender(event)
    const rawUrl = String(options.url || '')
    if (!isAllowedExportUrl(rawUrl, targetOrigin)) {
      log.warn(`Blocked export-file URL outside whitelist: ${rawUrl}`)
      return { saved: false, error: '无效或不受信任的导出文件地址' }
    }
    const suggestedName = sanitizeFileName(options.suggestedName, 'reelark-export.bin')
    const win = BrowserWindow.getFocusedWindow() || mainWindow
    const save = await dialog.showSaveDialog(win, {
      title: '导出作品到本地',
      defaultPath: path.join(app.getPath('downloads'), suggestedName),
    })
    if (save.canceled || !save.filePath) {
      return { canceled: true, saved: false }
    }

    const tempPath = `${save.filePath}.${crypto.randomBytes(4).toString('hex')}.part`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), EXPORT_TIMEOUT_MS)

    try {
      const ses = session.fromPartition(SESSION_PARTITION)
      let currentUrl = rawUrl
      let response = null
      for (let hop = 0; hop <= 3; hop += 1) {
        if (!isAllowedExportUrl(currentUrl, targetOrigin)) {
          log.warn(`Blocked export-file redirect outside whitelist: ${currentUrl}`)
          return { saved: false, error: '导出跳转地址不在安全白名单内' }
        }
        response = await ses.fetch(currentUrl, {
          credentials: isSameOriginUrl(currentUrl, targetOrigin) ? 'include' : 'omit',
          redirect: 'manual',
          signal: controller.signal,
        })
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location')
          await response.body?.cancel?.().catch(() => {})
          if (!location || hop === 3) {
            return { saved: false, error: '导出重定向无效或次数过多' }
          }
          currentUrl = new URL(location, currentUrl).toString()
          continue
        }
        break
      }
      if (!response || !response.ok || !response.body) {
        return { saved: false, error: `下载文件失败（HTTP ${response?.status || 0}）` }
      }
      const contentLength = Number(response.headers.get('content-length') || '0')
      if (Number.isFinite(contentLength) && contentLength > MAX_EXPORT_BYTES) {
        return { saved: false, error: '文件体积超出 500MB 导出上限' }
      }

      if (win && !win.isDestroyed()) {
        win.setProgressBar(contentLength > 0 ? 0.02 : 2)
      }

      let downloaded = 0
      const limiter = new Transform({
        transform(chunk, _encoding, callback) {
          downloaded += chunk.length
          if (downloaded > MAX_EXPORT_BYTES) {
            callback(new Error('EXPORT_SIZE_EXCEEDED'))
            return
          }
          if (win && !win.isDestroyed() && contentLength > 0) {
            win.setProgressBar(Math.min(0.99, downloaded / contentLength))
          }
          callback(null, chunk)
        },
      })

      await pipeline(
        Readable.fromWeb(response.body),
        limiter,
        fs.createWriteStream(tempPath),
      )

      await fs.promises.rename(tempPath, save.filePath)
      const resolvedPath = path.resolve(save.filePath)
      exportedPathWhitelist.add(resolvedPath)
      return { saved: true, filePath: resolvedPath }
    } catch (err) {
      await fs.promises.unlink(tempPath).catch(() => {})
      if (err?.name === 'AbortError') {
        return { saved: false, error: '导出超时（超过 120 秒），请检查网络后重试' }
      }
      if (String(err?.message) === 'EXPORT_SIZE_EXCEEDED') {
        return { saved: false, error: '文件体积超出 500MB 导出上限' }
      }
      return { saved: false, error: err?.message || '导出文件失败' }
    } finally {
      clearTimeout(timer)
      if (win && !win.isDestroyed()) {
        win.setProgressBar(-1)
      }
    }
  })

  ipcMain.handle('desktop:export-text', async (event, options = {}) => {
    assertTrustedSender(event)
    const content = String(options.content || '')
    if (Buffer.byteLength(content, 'utf8') > MAX_TEXT_EXPORT_BYTES) {
      return { saved: false, error: '脚本文档超出 10MB 导出上限' }
    }
    const suggestedName = sanitizeFileName(options.suggestedName, 'reelark-script.md')
    const win = BrowserWindow.getFocusedWindow() || mainWindow
    const save = await dialog.showSaveDialog(win, {
      title: '保存脚本到本地',
      defaultPath: path.join(app.getPath('downloads'), suggestedName),
    })
    if (save.canceled || !save.filePath) {
      return { canceled: true, saved: false }
    }
    await fs.promises.writeFile(save.filePath, content, 'utf8')
    const resolvedPath = path.resolve(save.filePath)
    exportedPathWhitelist.add(resolvedPath)
    return { saved: true, filePath: resolvedPath }
  })

  // EL-02: Strict LRU 100 exported-path whitelist (blocks arbitrary OS file reveal)
  ipcMain.handle('desktop:reveal-in-folder', async (event, filePath) => {
    assertTrustedSender(event)
    if (typeof filePath !== 'string' || !filePath) return false
    const resolvedPath = path.resolve(filePath)
    if (!exportedPathWhitelist.has(resolvedPath)) {
      log.warn(`Blocked reveal-in-folder outside exported whitelist: ${resolvedPath}`)
      return false
    }
    if (!fs.existsSync(resolvedPath)) return false
    shell.showItemInFolder(resolvedPath)
    return true
  })

  ipcMain.handle('desktop:check-updates', async (event) => {
    assertTrustedSender(event)
    return checkForUpdates(true)
  })

  ipcMain.handle('desktop:notify', async (event, options = {}) => {
    assertTrustedSender(event)
    if (!Notification.isSupported()) return false
    const title = String(options.title || '舟影创作台').slice(0, 80)
    const body = String(options.body || '').slice(0, 240)
    const notification = new Notification({ title, body })
    notification.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore()
        mainWindow.focus()
      }
    })
    notification.show()
    return true
  })
}

// Defense-in-depth for any created webContents
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-attach-webview', (event) => {
    event.preventDefault()
  })
  contents.on('will-navigate', (event, navUrl) => {
    if (!isSameOriginUrl(navUrl, targetOrigin) && !isOfflinePageUrl(navUrl)) {
      event.preventDefault()
    }
  })
})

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
    configureSessionSecurity()
    configureAutoUpdater()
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
