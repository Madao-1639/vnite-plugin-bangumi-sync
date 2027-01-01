'use strict'

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

function requireFresh(relPath) {
  const resolved = require.resolve(relPath)
  delete require.cache[resolved]
  return require(resolved)
}

const {
  BangumiClient,
  extractBangumiSubjectId,
  vniteStatusToBgmType,
  vniteScoreToBgmRate,
  normalizeTitle,
  parseBaseline,
  hasLocalChanged,
  decideSyncAction
} = requireFresh('./bangumi')
const { FileLogger } = requireFresh('./logger')

const CACHE_KEY_PUSHED = 'state.pushedState'
const CACHE_KEY_USERNAME = 'state.username'
const CACHE_KEY_BIND_NOT_FOUND = 'state.bindNotFound'
const CACHE_KEY_CONFIG_HASH = 'state.configHash'
const CACHE_KEY_CONFIG_UPDATED_AT = 'state.configUpdatedAt'
const BIND_NEGATIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const PLUGIN_ID = 'vnite-plugin-bangumi-sync'
const SYNCABLE_CONFIG_KEYS = [
  'enabled',
  'accessToken',
  'direction',
  'syncScore',
  'syncUnplayed',
  'autoBindSubjectId',
  'autoBindOnImport',
  'syncOnGameStop',
  'syncIntervalMinutes'
]

const IPC_GET_LOGS = 'bgm-sync:get-logs'
const IPC_TRIGGER_SYNC = 'bgm-sync:trigger-sync'
const IPC_TRIGGER_FULL_SYNC = 'bgm-sync:trigger-full-sync'
const IPC_CLEAR_LOGS = 'bgm-sync:clear-logs'
const IPC_REVEAL_LOG_FILE = 'bgm-sync:reveal-log-file'
const IPC_CLOSE_LOG_WINDOW = 'bgm-sync:close-log-window'
const IPC_EVENT_LOG_APPEND = 'bgm-sync:log-append'
const IPC_EVENT_SYNC_STATE = 'bgm-sync:sync-state'

const BGM_TYPE_LABEL = { 1: '想玩', 2: '玩过', 3: '在玩', 4: '搁置', 5: '抛弃' }

let pluginApi = null
let logger = null
let logWin = null
let logView = null
let unsubGameStopped = null
let unsubGameAdded = null
let unsubStatusChanged = null
let unsubCollectConfig = null
let unsubApplyConfig = null
let intervalTimer = null
let triggerWatcher = null
let isSyncing = false
let isBindingImport = false
const importBindQueue = []
const pendingStatusTimers = new Map()
let lastIntervalMinutes = null

function getElectron() {
  return require('electron')
}

function resolveLogFilePath() {
  try {
    const { app } = getElectron()
    return path.join(app.getPath('userData'), 'logs', 'vnite-plugin-bangumi-sync.log')
  } catch {
    return path.join(__dirname, 'vnite-plugin-bangumi-sync.log')
  }
}

function ensureLogger() {
  if (!logger) {
    logger = new FileLogger(resolveLogFilePath())
  }
  return logger
}

function getLogWebContents() {
  if (!logWin || logWin.isDestroyed()) return null
  if (logView) {
    try {
      return logView.webContents && !logView.webContents.isDestroyed() ? logView.webContents : null
    } catch {
      return null
    }
  }
  try {
    return logWin.webContents && !logWin.webContents.isDestroyed() ? logWin.webContents : null
  } catch {
    return null
  }
}

function writeLog(level, message) {
  const entry = ensureLogger().append(level, message)
  console.log(`[Bangumi-Sync] ${entry.raw}`)
  const wc = getLogWebContents()
  if (wc) {
    try {
      wc.send(IPC_EVENT_LOG_APPEND, entry)
    } catch {
      // ignore closed webContents
    }
  }
  return entry
}

function broadcastSyncState(syncing) {
  const wc = getLogWebContents()
  if (wc) {
    try {
      wc.send(IPC_EVENT_SYNC_STATE, Boolean(syncing))
    } catch {
      // ignore
    }
  }
}

const LOG_WIN_TITLE = 'Bangumi 同步日志查看器'
const LOG_WIN_BOUNDS = { width: 1040, height: 680, minWidth: 720, minHeight: 460 }
const LOG_WEB_PREFERENCES = {
  preload: path.join(__dirname, 'preload.js'),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: false
}

function openLogViewerWindow() {
  const electron = getElectron()
  const { BrowserWindow, BaseWindow, WebContentsView } = electron

  if (logWin && !logWin.isDestroyed()) {
    if (logWin.isMinimized()) logWin.restore()
    logWin.show()
    logWin.focus()
    return
  }

  const htmlPath = path.join(__dirname, 'log-viewer.html')

  // 用 BaseWindow + WebContentsView 而不是 BrowserWindow：
  // Vnite 的 ipcManager.send 只发给 BrowserWindow.getAllWindows()[0]，新开的窗口排在索引 0，
  // 会让主窗口收不到 db:doc-changed（配置开关不复原）。BaseWindow 不进 BrowserWindow 列表。
  if (typeof BaseWindow === 'function' && typeof WebContentsView === 'function') {
    const win = new BaseWindow({
      ...LOG_WIN_BOUNDS,
      show: false,
      title: LOG_WIN_TITLE,
      backgroundColor: '#14161f',
      autoHideMenuBar: true
    })
    if (typeof win.setTitle === 'function') {
      win.setTitle(LOG_WIN_TITLE)
    }
    if (typeof win.removeMenu === 'function') {
      win.removeMenu()
    }
    const view = new WebContentsView({ webPreferences: LOG_WEB_PREFERENCES })
    win.contentView.addChildView(view)
    logWin = win
    logView = view

    let fitTimer = null
    const fit = () => {
      if (win.isDestroyed()) return
      let width = LOG_WIN_BOUNDS.width
      let height = LOG_WIN_BOUNDS.height
      try {
        const cb = typeof win.getContentBounds === 'function' ? win.getContentBounds() : null
        if (cb && cb.width > 0 && cb.height > 0) {
          width = cb.width
          height = cb.height
        } else {
          const wb = win.getBounds()
          if (wb && wb.width > 0 && wb.height > 0) {
            width = wb.width
            height = wb.height
          }
        }
      } catch {
        // keep default size
      }
      try {
        view.setBounds({ x: 0, y: 0, width, height })
      } catch {
        // ignore resize during teardown
      }
    }
    fit()
    win.on('resize', fit)
    win.on('show', fit)
    win.on('maximize', fit)
    win.on('unmaximize', fit)
    view.webContents.once('did-finish-load', () => {
      fit()
      if (!win.isDestroyed()) win.show()
      fitTimer = setTimeout(() => {
        fitTimer = null
        fit()
      }, 300)
    })
    win.on('closed', () => {
      if (fitTimer) {
        clearTimeout(fitTimer)
        fitTimer = null
      }
      try {
        if (view.webContents && !view.webContents.isDestroyed()) view.webContents.destroy()
      } catch {
        // ignore
      }
      if (logView === view) logView = null
      if (logWin === win) logWin = null
    })
    view.webContents.loadFile(htmlPath).catch((err) => {
      console.error('[Bangumi-Sync] Failed to load log-viewer.html:', err)
    })
    return
  }

  // 回退：没有 BaseWindow/WebContentsView 的旧版 Electron
  const win = new BrowserWindow({
    ...LOG_WIN_BOUNDS,
    show: false,
    title: LOG_WIN_TITLE,
    backgroundColor: '#14161f',
    autoHideMenuBar: true,
    webPreferences: LOG_WEB_PREFERENCES
  })
  logWin = win
  logView = null

  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) {
      win.show()
    }
  })

  win.on('closed', () => {
    if (logWin === win) logWin = null
  })

  win.loadFile(htmlPath).catch((err) => {
    console.error('[Bangumi-Sync] Failed to load log-viewer.html:', err)
  })
}

function registerLogIpc() {
  const { ipcMain, shell } = getElectron()
  ipcMain.removeHandler(IPC_GET_LOGS)
  ipcMain.removeHandler(IPC_TRIGGER_SYNC)
  ipcMain.removeHandler(IPC_TRIGGER_FULL_SYNC)
  ipcMain.removeHandler(IPC_CLEAR_LOGS)
  ipcMain.removeHandler(IPC_REVEAL_LOG_FILE)
  ipcMain.removeHandler(IPC_CLOSE_LOG_WINDOW)

  ipcMain.handle(IPC_GET_LOGS, () => {
    const lg = ensureLogger()
    return {
      filePath: lg.filePath,
      isSyncing,
      entries: lg.readEntries()
    }
  })

  ipcMain.handle(IPC_TRIGGER_SYNC, () => {
    if (!isSyncing) {
      syncGames({ reason: 'manual', forceRecheck: false }).catch(() => {})
    }
    return true
  })

  ipcMain.handle(IPC_TRIGGER_FULL_SYNC, () => {
    if (!isSyncing) {
      syncGames({ reason: 'recheck', forceRecheck: true }).catch(() => {})
    }
    return true
  })

  ipcMain.handle(IPC_CLEAR_LOGS, () => {
    ensureLogger().clear()
    return true
  })

  ipcMain.handle(IPC_REVEAL_LOG_FILE, () => {
    const lg = ensureLogger()
    if (!fs.existsSync(lg.filePath)) return false
    shell.showItemInFolder(lg.filePath)
    return true
  })

  ipcMain.handle(IPC_CLOSE_LOG_WINDOW, () => {
    if (logWin && !logWin.isDestroyed()) {
      logWin.close()
    }
  })
}

function unregisterLogIpc() {
  try {
    const { ipcMain } = getElectron()
    ipcMain.removeHandler(IPC_GET_LOGS)
    ipcMain.removeHandler(IPC_TRIGGER_SYNC)
    ipcMain.removeHandler(IPC_TRIGGER_FULL_SYNC)
    ipcMain.removeHandler(IPC_CLEAR_LOGS)
    ipcMain.removeHandler(IPC_REVEAL_LOG_FILE)
    ipcMain.removeHandler(IPC_CLOSE_LOG_WINDOW)
  } catch {
    // ignore
  }
}

async function getConfig() {
  const db = pluginApi.PluginDB
  return {
    enabled: Boolean(await db.getValue('enabled', false)),
    accessToken: String(await db.getValue('accessToken', '')).trim(),
    direction: String(await db.getValue('direction', 'push')),
    syncScore: Boolean(await db.getValue('syncScore', true)),
    syncUnplayed: Boolean(await db.getValue('syncUnplayed', false)),
    autoBindSubjectId: Boolean(await db.getValue('autoBindSubjectId', false)),
    autoBindOnImport: Boolean(await db.getValue('autoBindOnImport', false)),
    syncOnGameStop: Boolean(await db.getValue('syncOnGameStop', true)),
    syncIntervalMinutes: Number(await db.getValue('syncIntervalMinutes', 30)) || 0,
    syncNow: Boolean(await db.getValue('syncNow', false)),
    openLogViewer: Boolean(await db.getValue('openLogViewer', false))
  }
}

function pickSyncableConfig(cfg) {
  const out = {}
  for (const key of SYNCABLE_CONFIG_KEYS) {
    out[key] = cfg[key]
  }
  return out
}

function hashSyncableConfig(data) {
  return crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex')
}

async function getTrackedSyncableConfig() {
  const cfg = await getConfig()
  const data = pickSyncableConfig(cfg)
  const digest = hashSyncableConfig(data)
  const prevDigest = await pluginApi.PluginDB.getValue(CACHE_KEY_CONFIG_HASH, '')
  let updatedAt = await pluginApi.PluginDB.getValue(CACHE_KEY_CONFIG_UPDATED_AT, '')

  if (digest !== prevDigest) {
    updatedAt = new Date().toISOString()
    await pluginApi.PluginDB.setValue(CACHE_KEY_CONFIG_HASH, digest)
    await pluginApi.PluginDB.setValue(CACHE_KEY_CONFIG_UPDATED_AT, updatedAt)
  } else if (!updatedAt) {
    updatedAt = new Date().toISOString()
    await pluginApi.PluginDB.setValue(CACHE_KEY_CONFIG_UPDATED_AT, updatedAt)
  }

  return { updatedAt, data }
}

async function applyRemoteSyncableConfig(remoteEntry) {
  if (!pluginApi || !remoteEntry || !remoteEntry.data || typeof remoteEntry.data !== 'object') {
    return false
  }
  const local = await getTrackedSyncableConfig()
  const localHasToken = Boolean(local.data.accessToken)
  const remoteHasToken = Boolean(remoteEntry.data.accessToken)
  const remoteTs = Date.parse(remoteEntry.updatedAt || '') || 0
  const localTs = Date.parse(local.updatedAt || '') || 0

  // Apply if: (1) local has no token yet while remote does, OR (2) remote timestamp is newer
  const shouldApply = (!localHasToken && remoteHasToken) || remoteTs > localTs
  if (!shouldApply) return false

  let changed = false
  const nextData = { ...local.data }
  for (const key of SYNCABLE_CONFIG_KEYS) {
    if (remoteEntry.data[key] === undefined) continue
    if (key === 'accessToken' && !remoteEntry.data[key] && localHasToken) continue
    if (nextData[key] !== remoteEntry.data[key]) {
      await pluginApi.PluginDB.setValue(key, remoteEntry.data[key])
      nextData[key] = remoteEntry.data[key]
      changed = true
    }
  }

  if (changed) {
    const appliedAt = remoteEntry.updatedAt || new Date().toISOString()
    await pluginApi.PluginDB.setValue(CACHE_KEY_CONFIG_HASH, hashSyncableConfig(nextData))
    await pluginApi.PluginDB.setValue(CACHE_KEY_CONFIG_UPDATED_AT, appliedAt)
    resetIntervalTimer(Number(nextData.syncIntervalMinutes) || 0)
    writeLog('SYNC', '↓ 已通过加密配置联动更新本机 Bangumi 同步配置')
  }
  return changed
}

function makeTitleKey(gameDoc) {
  return `${normalizeTitle(gameDoc?.metadata?.originalName)}|${normalizeTitle(gameDoc?.metadata?.name)}`
}

async function ensureSubjectId(client, gameId, gameDoc, autoBind, notFoundCache = null, forceRecheck = false) {
  const existing = extractBangumiSubjectId(gameDoc)
  if (existing) return existing
  if (!autoBind) return null

  const titleKey = makeTitleKey(gameDoc)
  if (!forceRecheck && notFoundCache && notFoundCache[gameId]) {
    const rec = notFoundCache[gameId]
    if (rec.titleKey === titleKey && Date.now() - rec.checkedAt < BIND_NEGATIVE_TTL_MS) {
      return null
    }
  }

  const matched = await client.findExactGameSubjectId(
    gameDoc?.metadata?.originalName,
    gameDoc?.metadata?.name
  )
  if (!matched) {
    if (notFoundCache) {
      notFoundCache[gameId] = { titleKey, checkedAt: Date.now() }
    }
    return null
  }

  if (notFoundCache && notFoundCache[gameId]) {
    delete notFoundCache[gameId]
  }

  const relatedSites = Array.isArray(gameDoc?.metadata?.relatedSites)
    ? [...gameDoc.metadata.relatedSites]
    : []
  relatedSites.push({ label: 'Bangumi', url: `https://bgm.tv/subject/${matched}` })
  await pluginApi.GameDB.setGameValue(gameId, 'metadata.relatedSites', relatedSites)
  return matched
}

async function resolveUsername(client) {
  let username = await pluginApi.PluginDB.getValue(CACHE_KEY_USERNAME, '')
  if (!username) {
    const me = await client.getMe()
    username = me.username
    await pluginApi.PluginDB.setValue(CACHE_KEY_USERNAME, username)
    writeLog('INFO', `已识别 Bangumi 账号: ${username}`)
  }
  return username
}

async function processImportBindQueue() {
  if (!pluginApi || isBindingImport) return
  isBindingImport = true
  try {
    let client = null
    let lastToken = ''
    const notFoundCache = (await pluginApi.PluginDB.getValue(CACHE_KEY_BIND_NOT_FOUND, {})) || {}
    let notFoundDirty = false

    while (importBindQueue.length > 0 && pluginApi) {
      const gameId = importBindQueue.shift()
      if (!gameId) continue

      const cfg = await getConfig()
      if (!cfg.autoBindOnImport || !cfg.accessToken) continue

      const gameDoc = await pluginApi.GameDB.getExistingGame(gameId)
      if (!gameDoc) continue
      if (extractBangumiSubjectId(gameDoc)) continue

      if (!client || lastToken !== cfg.accessToken) {
        client = new BangumiClient({ accessToken: cfg.accessToken })
        lastToken = cfg.accessToken
      }

      const title = gameDoc?.metadata?.name || gameDoc?.metadata?.originalName || gameId
      try {
        const subjectId = await ensureSubjectId(client, gameId, gameDoc, true, notFoundCache, true)
        if (subjectId) {
          notFoundDirty = true
          writeLog('SYNC', `+ 导入自动关联 [${title}] -> bgm.tv/subject/${subjectId}`)
        } else {
          notFoundDirty = true
          writeLog('INFO', `导入未匹配到精确 Bangumi 条目：[${title}]`)
        }
      } catch (err) {
        writeLog('WARN', `导入自动关联失败 [${title}]：${err.message || String(err)}`)
      }
    }

    if (notFoundDirty && pluginApi) {
      await pluginApi.PluginDB.setValue(CACHE_KEY_BIND_NOT_FOUND, notFoundCache).catch(() => {})
    }
  } finally {
    isBindingImport = false
  }
}

function enqueueImportBind(gameId) {
  if (!gameId || importBindQueue.includes(gameId)) return
  importBindQueue.push(gameId)
  setTimeout(() => {
    processImportBindQueue().catch(() => {})
  }, 1500)
}

function scheduleSingleGameSync(gameId, reason, delayMs = 1800) {
  if (!gameId) return
  if (pendingStatusTimers.has(gameId)) {
    clearTimeout(pendingStatusTimers.get(gameId))
  }
  const timer = setTimeout(() => {
    pendingStatusTimers.delete(gameId)
    syncGames({ reason, onlyGameId: gameId }).catch(() => {})
  }, delayMs)
  pendingStatusTimers.set(gameId, timer)
}

async function syncGames({ reason = 'manual', onlyGameId = null, forceRecheck = false } = {}) {
  if (!pluginApi || isSyncing) return
  const cfg = await getConfig()
  if (!cfg.enabled && reason !== 'manual' && reason !== 'recheck') return
  if (!cfg.accessToken) {
    if (reason === 'manual' || reason === 'recheck') {
      writeLog('ERROR', '请先在插件设置中填写 Bangumi 个人 Access Token')
    }
    return
  }

  isSyncing = true
  broadcastSyncState(true)
  const modeLabel = forceRecheck ? '全量核对' : (onlyGameId ? '单游戏增量' : '增量同步')
  writeLog('INFO', `=== 开始${modeLabel} (触发:${reason} / 方向:${cfg.direction}${onlyGameId ? ` / 游戏:${onlyGameId}` : ''}) ===`)

  let baselineCache = {}
  let notFoundCache = {}
  let cacheDirty = false
  let notFoundDirty = false
  let opsSinceCheckpoint = 0

  const persistCaches = async () => {
    if (!pluginApi) return
    if (cacheDirty) {
      await pluginApi.PluginDB.setValue(CACHE_KEY_PUSHED, baselineCache)
      cacheDirty = false
    }
    if (notFoundDirty) {
      await pluginApi.PluginDB.setValue(CACHE_KEY_BIND_NOT_FOUND, notFoundCache)
      notFoundDirty = false
    }
  }

  try {
    const client = new BangumiClient({ accessToken: cfg.accessToken })
    baselineCache = forceRecheck ? {} : ((await pluginApi.PluginDB.getValue(CACHE_KEY_PUSHED, {})) || {})
    notFoundCache = (await pluginApi.PluginDB.getValue(CACHE_KEY_BIND_NOT_FOUND, {})) || {}
    if (forceRecheck) cacheDirty = true

    let gamesMap = {}
    if (onlyGameId) {
      const one = await pluginApi.GameDB.getExistingGame(onlyGameId)
      if (one) gamesMap[onlyGameId] = one
    } else {
      gamesMap = await pluginApi.GameDB.getAllGames()
    }

    const entries = Object.entries(gamesMap || {}).filter(([id, doc]) => doc && !id.startsWith('_'))

    // Fast path check for push mode: determine if any uncached items need remote pre-alignment
    let needRemoteFullFetch = cfg.direction === 'pull' || cfg.direction === 'both'
    if (cfg.direction === 'push' && !onlyGameId) {
      let uncachedCandidates = 0
      for (const [gameId, gameDoc] of entries) {
        const sid = extractBangumiSubjectId(gameDoc)
        if (!sid) continue
        const localStatus = gameDoc.record?.playStatus || 'unplayed'
        if (localStatus === 'unplayed' && !cfg.syncUnplayed) continue
        const localType = vniteStatusToBgmType(localStatus)
        const localRate = cfg.syncScore ? vniteScoreToBgmRate(gameDoc.record?.score) : null
        const base = parseBaseline(baselineCache[gameId])
        if (!base || (forceRecheck && hasLocalChanged(localType, localRate, null))) {
          uncachedCandidates++
        }
      }
      if (uncachedCandidates > 0) {
        needRemoteFullFetch = true
      }
    }

    let remoteCollections = null
    let singleUsername = null

    if (onlyGameId) {
      // Single-game incremental path: query at most 1 subject, NEVER paginate whole library
      const [gameId, gameDoc] = entries[0] || []
      if (gameDoc) {
        const sid = extractBangumiSubjectId(gameDoc)
        const base = parseBaseline(baselineCache[gameId])
        const needSingleRemote =
          cfg.direction === 'pull' ||
          cfg.direction === 'both' ||
          (cfg.direction === 'push' && !base)
        if (sid && needSingleRemote) {
          try {
            singleUsername = await resolveUsername(client)
            const oneCol = await client.getSingleGameCollection(singleUsername, sid)
            remoteCollections = new Map()
            if (oneCol) remoteCollections.set(sid, oneCol)
          } catch (err) {
            if (cfg.direction === 'push') {
              writeLog('WARN', `未能预读远端单条收藏（将直接按本地推送）：${err.message || String(err)}`)
            } else {
              throw err
            }
          }
        }
      }
    } else if (needRemoteFullFetch) {
      try {
        const username = await resolveUsername(client)
        remoteCollections = await client.getAllGameCollections(username)
        writeLog('INFO', `已获取 Bangumi 游戏收藏快照: ${remoteCollections.size} 条（仅用于比对差异，已一致条目不写入）`)
      } catch (err) {
        if (cfg.direction === 'push') {
          writeLog('WARN', `未能读取远端收藏快照（将仅依本地基线增量推送）：${err.message || String(err)}`)
        } else {
          throw err
        }
      }
    }

    let pushed = 0
    let pulled = 0
    let aligned = 0
    let unchanged = 0
    let bound = 0
    let noBgmLink = 0

    for (const [gameId, gameDoc] of entries) {
      const title = gameDoc?.metadata?.name || gameDoc?.metadata?.originalName || gameId

      const hadId = Boolean(extractBangumiSubjectId(gameDoc))
      const hadNegBefore = Boolean(notFoundCache[gameId])
      const subjectId = await ensureSubjectId(client, gameId, gameDoc, cfg.autoBindSubjectId, notFoundCache, forceRecheck)
      if (Boolean(notFoundCache[gameId]) !== hadNegBefore) {
        notFoundDirty = true
      }

      if (!subjectId) {
        noBgmLink++
        continue
      }
      if (!hadId) {
        bound++
        writeLog('SYNC', `+ 自动绑定 [${title}] -> bgm.tv/subject/${subjectId}`)
      }

      const localStatus = gameDoc.record?.playStatus || 'unplayed'
      const localRawScore = gameDoc.record?.score
      const remoteCol = remoteCollections ? (remoteCollections.get(subjectId) || null) : null

      const decision = decideSyncAction({
        direction: cfg.direction,
        localStatus,
        localRawScore,
        syncScore: cfg.syncScore,
        syncUnplayed: cfg.syncUnplayed,
        remoteCol,
        baseline: baselineCache[gameId]
      })

      if (decision.action === 'skip') {
        unchanged++
        continue
      }

      if (decision.action === 'align') {
        const prev = JSON.stringify(parseBaseline(baselineCache[gameId]))
        const next = JSON.stringify(decision.nextBaseline)
        if (prev !== next) {
          baselineCache[gameId] = decision.nextBaseline
          cacheDirty = true
          aligned++
        } else {
          unchanged++
        }
        continue
      }

      if (decision.action === 'push') {
        await client.upsertCollection(subjectId, decision.payload)
        baselineCache[gameId] = decision.nextBaseline
        cacheDirty = true
        pushed++
        opsSinceCheckpoint++
        writeLog(
          'SYNC',
          `↑ 推送 [${title}] (#${subjectId}) -> ${BGM_TYPE_LABEL[decision.payload.type] || decision.payload.type}${decision.payload.rate ? ` ${decision.payload.rate}分` : ''}`
        )
      } else if (decision.action === 'pull') {
        if (decision.nextStatus) {
          await pluginApi.GameDB.setGameValue(gameId, 'record.playStatus', decision.nextStatus)
        }
        if (decision.nextScore !== null) {
          await pluginApi.GameDB.setGameValue(gameId, 'record.score', decision.nextScore)
        }
        baselineCache[gameId] = decision.nextBaseline
        cacheDirty = true
        pulled++
        opsSinceCheckpoint++
        writeLog(
          'SYNC',
          `↓ 拉取 [${title}] (#${subjectId}) -> ${decision.nextStatus || localStatus}${decision.nextScore !== null ? ` ${decision.nextScore}分` : ''}`
        )
      }

      // Checkpoint every 10 mutations so partial progress survives interruptions
      if (opsSinceCheckpoint >= 10) {
        await persistCaches()
        opsSinceCheckpoint = 0
      }
    }

    await persistCaches()
    writeLog(
      'OK',
      `完成（${modeLabel}）：推送 ${pushed} / 拉取 ${pulled} / 已一致对齐 ${aligned} / 未变更跳过 ${unchanged} / 自动绑定 ${bound} / 无BGM链接跳过 ${noBgmLink}`
    )
  } catch (err) {
    console.error('[Bangumi-Sync] Sync failed:', err)
    writeLog('ERROR', `同步失败：${err.message || String(err)}`)
  } finally {
    await persistCaches().catch(() => {})
    isSyncing = false
    broadcastSyncState(false)
  }
}

function resetIntervalTimer(minutes) {
  if (intervalTimer) {
    clearInterval(intervalTimer)
    intervalTimer = null
  }
  lastIntervalMinutes = minutes
  if (minutes > 0) {
    intervalTimer = setInterval(() => {
      syncGames({ reason: 'scheduled' }).catch(() => {})
    }, minutes * 60 * 1000)
  }
}

async function pollTriggers() {
  if (!pluginApi) return
  try {
    const cfg = await getConfig()
    if (cfg.syncIntervalMinutes !== lastIntervalMinutes) {
      resetIntervalTimer(cfg.syncIntervalMinutes)
    }
    if (cfg.openLogViewer) {
      await pluginApi.PluginDB.setValue('openLogViewer', false)
      setTimeout(() => {
        openLogViewerWindow()
      }, 250)
    }
    if (cfg.syncNow) {
      await pluginApi.PluginDB.setValue('syncNow', false)
      await syncGames({ reason: 'manual' })
    }
  } catch {
    // Ignore transient read errors
  }
}

module.exports = {
  async activate(api) {
    pluginApi = api
    console.log('[Bangumi-Sync] Activating plugin...')
    ensureLogger()
    registerLogIpc()

    const cfg = await getConfig()
    resetIntervalTimer(cfg.syncIntervalMinutes)

    unsubGameStopped = api.eventBus.on('game:stopped', async (data) => {
      const current = await getConfig()
      if (current.enabled && current.syncOnGameStop && data?.gameId) {
        scheduleSingleGameSync(data.gameId, 'game-stopped', 2500)
      }
    })

    unsubStatusChanged = api.eventBus.on('game:play-status-changed', async (data) => {
      const current = await getConfig()
      if (current.enabled && data?.gameId && (current.direction === 'push' || current.direction === 'both')) {
        scheduleSingleGameSync(data.gameId, 'status-changed', 1500)
      }
    })

    unsubGameAdded = api.eventBus.on('game:added', async (data) => {
      if (!data?.gameId) return
      const current = await getConfig()
      if (current.autoBindOnImport && current.accessToken) {
        enqueueImportBind(data.gameId)
      }
    })

    unsubCollectConfig = api.eventBus.on('vnite-sync:collect-plugin-configs', (data) => {
      if (typeof data?.provide !== 'function') return
      data.provide(PLUGIN_ID, async () => {
        const tracked = await getTrackedSyncableConfig()
        return {
          version: 1,
          updatedAt: tracked.updatedAt,
          data: tracked.data
        }
      })
    })

    unsubApplyConfig = api.eventBus.on('vnite-sync:apply-plugin-configs', (data) => {
      if (typeof data?.getConfig !== 'function' || typeof data?.report !== 'function') return
      const remoteEntry = data.getConfig(PLUGIN_ID)
      if (!remoteEntry) return
      data.report(PLUGIN_ID, applyRemoteSyncableConfig(remoteEntry))
    })

    triggerWatcher = setInterval(pollTriggers, 1200)
    console.log('[Bangumi-Sync] Activated.')
  },

  async deactivate() {
    if (unsubGameStopped) {
      unsubGameStopped()
      unsubGameStopped = null
    }
    if (unsubStatusChanged) {
      unsubStatusChanged()
      unsubStatusChanged = null
    }
    if (unsubGameAdded) {
      unsubGameAdded()
      unsubGameAdded = null
    }
    if (unsubCollectConfig) {
      unsubCollectConfig()
      unsubCollectConfig = null
    }
    if (unsubApplyConfig) {
      unsubApplyConfig()
      unsubApplyConfig = null
    }
    for (const t of pendingStatusTimers.values()) clearTimeout(t)
    pendingStatusTimers.clear()
    importBindQueue.length = 0
    if (intervalTimer) {
      clearInterval(intervalTimer)
      intervalTimer = null
    }
    if (triggerWatcher) {
      clearInterval(triggerWatcher)
      triggerWatcher = null
    }
    if (logView) {
      try {
        if (logView.webContents && !logView.webContents.isDestroyed()) {
          logView.webContents.destroy()
        }
      } catch {
        // ignore
      }
    }
    if (logWin && !logWin.isDestroyed()) {
      logWin.destroy()
    }
    logWin = null
    logView = null
    unregisterLogIpc()
    logger = null
    pluginApi = null
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(__dirname + path.sep)) {
        delete require.cache[key]
      }
    }
    console.log('[Bangumi-Sync] Deactivated.')
  }
}
