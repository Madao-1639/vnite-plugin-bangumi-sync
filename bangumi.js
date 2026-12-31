'use strict'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const BGM_SUBJECT_URL_RE = /https?:\/\/(?:bgm\.tv|bangumi\.tv|chii\.in)\/subject\/(\d+)/i

// Bangumi collection types:
// 1 = wish (想玩), 2 = collect (玩过), 3 = do (在玩), 4 = on_hold (搁置), 5 = dropped (抛弃)
const VNITE_TO_BGM_TYPE = {
  unplayed: 1,
  playing: 3,
  partial: 3,
  finished: 2,
  multiple: 2,
  shelved: 4
}

const BGM_TYPE_TO_VNITE = {
  1: 'unplayed',
  2: 'finished',
  3: 'playing',
  4: 'shelved',
  5: 'shelved'
}

function extractBangumiSubjectId(gameDoc) {
  const sites = gameDoc?.metadata?.relatedSites
  if (!Array.isArray(sites)) return null
  for (const site of sites) {
    if (!site || typeof site.url !== 'string') continue
    const match = site.url.match(BGM_SUBJECT_URL_RE)
    if (match) return Number(match[1])
  }
  return null
}

function vniteStatusToBgmType(status) {
  return VNITE_TO_BGM_TYPE[status] ?? null
}

function bgmTypeToVniteStatus(bgmType, currentVniteStatus) {
  if (bgmType === 2 && currentVniteStatus === 'multiple') return 'multiple'
  if (bgmType === 3 && currentVniteStatus === 'partial') return 'partial'
  return BGM_TYPE_TO_VNITE[bgmType] ?? null
}

function vniteScoreToBgmRate(score) {
  if (typeof score !== 'number' || !Number.isFinite(score) || score <= 0) return null
  return Math.max(1, Math.min(10, Math.round(score)))
}

function normalizeTitle(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replace(/[\s\u3000\-_:：·・!！?？「」『』()（）]+/g, '')
}

/**
 * Normalize legacy string baseline ("type|rate") or structured baseline object.
 */
function parseBaseline(entry) {
  if (!entry) return null
  if (typeof entry === 'string') {
    const [tStr, rStr] = entry.split('|')
    const t = Number(tStr)
    const r = Number(rStr)
    if (!Number.isFinite(t) || t <= 0) return null
    return {
      type: t,
      rate: Number.isFinite(r) && r > 0 ? r : null,
      remoteType: t,
      remoteRate: Number.isFinite(r) && r > 0 ? r : 0
    }
  }
  if (typeof entry === 'object' && typeof entry.type === 'number') {
    return {
      type: entry.type,
      rate: typeof entry.rate === 'number' && entry.rate > 0 ? entry.rate : null,
      remoteType: typeof entry.remoteType === 'number' ? entry.remoteType : entry.type,
      remoteRate: typeof entry.remoteRate === 'number' ? entry.remoteRate : (entry.rate || 0)
    }
  }
  return null
}

/**
 * Returns true if remote Bangumi collection already satisfies local desired state.
 * Note: when localRate is null (unscored or syncScore disabled), push never overwrites
 * remote score, so an existing remote score is NOT treated as a push mismatch.
 */
function remoteMatchesLocal(localType, localRate, remoteCol) {
  if (!remoteCol || !localType) return false
  if (remoteCol.type !== localType) return false
  if (localRate !== null && remoteCol.rate !== localRate) return false
  return true
}

function hasLocalChanged(localType, localRate, baseline) {
  if (!baseline) return true
  if (baseline.type !== localType) return true
  if (localRate !== null && baseline.rate !== localRate) return true
  return false
}

function hasRemoteChanged(remoteCol, baseline, syncScore) {
  if (!remoteCol) return false
  if (!baseline || baseline.remoteType == null) return true
  if (remoteCol.type !== baseline.remoteType) return true
  if (syncScore && remoteCol.rate > 0 && remoteCol.rate !== (baseline.remoteRate || 0)) {
    return true
  }
  return false
}

/**
 * Pure incremental sync decision engine for a single game.
 * Returns one of:
 * - { action: 'skip', reason }
 * - { action: 'align', nextBaseline } (already matches remote; cache without POST/DB write)
 * - { action: 'push', payload: { type, rate }, nextBaseline }
 * - { action: 'pull', nextStatus, nextScore, nextBaseline }
 */
function decideSyncAction({
  direction,
  localStatus,
  localRawScore,
  syncScore,
  syncUnplayed,
  remoteCol,
  baseline
}) {
  const localType = vniteStatusToBgmType(localStatus)
  const localRate = syncScore ? vniteScoreToBgmRate(localRawScore) : null
  const base = parseBaseline(baseline)

  if (direction === 'push') {
    if (localStatus === 'unplayed' && !syncUnplayed) {
      return { action: 'skip', reason: 'unplayed-disabled' }
    }
    if (!localType) {
      return { action: 'skip', reason: 'unmapped' }
    }
    if (base && !hasLocalChanged(localType, localRate, base)) {
      return { action: 'skip', reason: 'unchanged-cache' }
    }
    if (remoteCol && remoteMatchesLocal(localType, localRate, remoteCol)) {
      return {
        action: 'align',
        nextBaseline: {
          type: localType,
          rate: localRate,
          remoteType: remoteCol.type,
          remoteRate: remoteCol.rate || 0
        }
      }
    }
    const effectiveRemoteRate = localRate !== null ? localRate : (remoteCol?.rate || 0)
    return {
      action: 'push',
      payload: { type: localType, rate: localRate },
      nextBaseline: {
        type: localType,
        rate: localRate,
        remoteType: localType,
        remoteRate: effectiveRemoteRate
      }
    }
  }

  if (direction === 'pull') {
    if (!remoteCol) {
      return { action: 'skip', reason: 'no-remote' }
    }
    const mappedStatus = bgmTypeToVniteStatus(remoteCol.type, localStatus)
    const statusDiff = Boolean(mappedStatus && mappedStatus !== localStatus)
    const remoteRate = syncScore && remoteCol.rate > 0 ? remoteCol.rate : null
    const scoreDiff = Boolean(remoteRate !== null && Math.round(localRawScore || -1) !== remoteRate)

    const nextBaseline = {
      type: remoteCol.type,
      rate: remoteRate !== null ? remoteRate : localRate,
      remoteType: remoteCol.type,
      remoteRate: remoteCol.rate || 0
    }

    if (!statusDiff && !scoreDiff) {
      return { action: 'align', nextBaseline }
    }
    return {
      action: 'pull',
      nextStatus: statusDiff ? mappedStatus : null,
      nextScore: scoreDiff ? remoteRate : null,
      nextBaseline
    }
  }

  // direction === 'both'
  const localChanged = hasLocalChanged(localType, localRate, base)
  const remoteChanged = hasRemoteChanged(remoteCol, base, syncScore)

  // Check if already aligned on type & local score
  if (remoteCol && remoteMatchesLocal(localType, localRate, remoteCol)) {
    // Only pull remote score if local is unscored and remote has a score we haven't synced yet
    if (syncScore && localRate === null && remoteCol.rate > 0 && (!base || remoteChanged)) {
      return {
        action: 'pull',
        nextStatus: null,
        nextScore: remoteCol.rate,
        nextBaseline: {
          type: localType,
          rate: remoteCol.rate,
          remoteType: remoteCol.type,
          remoteRate: remoteCol.rate
        }
      }
    }
    return {
      action: 'align',
      nextBaseline: {
        type: localType,
        rate: localRate,
        remoteType: remoteCol.type,
        remoteRate: remoteCol.rate || 0
      }
    }
  }

  // Pull if remote exists and (remote changed while local didn't, OR initial sync for an unplayed local game)
  if (remoteCol && !localChanged && remoteChanged) {
    const mappedStatus = bgmTypeToVniteStatus(remoteCol.type, localStatus)
    const statusDiff = Boolean(mappedStatus && mappedStatus !== localStatus)
    const remoteRate = syncScore && remoteCol.rate > 0 ? remoteCol.rate : null
    const scoreDiff = Boolean(remoteRate !== null && Math.round(localRawScore || -1) !== remoteRate)
    const nextBaseline = {
      type: remoteCol.type,
      rate: remoteRate !== null ? remoteRate : localRate,
      remoteType: remoteCol.type,
      remoteRate: remoteCol.rate || 0
    }
    if (statusDiff || scoreDiff) {
      return {
        action: 'pull',
        nextStatus: statusDiff ? mappedStatus : null,
        nextScore: scoreDiff ? remoteRate : null,
        nextBaseline
      }
    }
    return { action: 'align', nextBaseline }
  }

  if (remoteCol && !base && localStatus === 'unplayed') {
    const mappedStatus = bgmTypeToVniteStatus(remoteCol.type, localStatus)
    const statusDiff = Boolean(mappedStatus && mappedStatus !== localStatus)
    const remoteRate = syncScore && remoteCol.rate > 0 ? remoteCol.rate : null
    const scoreDiff = Boolean(remoteRate !== null && Math.round(localRawScore || -1) !== remoteRate)
    const nextBaseline = {
      type: remoteCol.type,
      rate: remoteRate !== null ? remoteRate : localRate,
      remoteType: remoteCol.type,
      remoteRate: remoteCol.rate || 0
    }
    if (statusDiff || scoreDiff) {
      return {
        action: 'pull',
        nextStatus: statusDiff ? mappedStatus : null,
        nextScore: scoreDiff ? remoteRate : null,
        nextBaseline
      }
    }
    return { action: 'align', nextBaseline }
  }

  // Push only when local actually changed (or initial sync with non-unplayed / syncUnplayed)
  if (localType && (localStatus !== 'unplayed' || syncUnplayed) && (!base || localChanged)) {
    const effectiveRemoteRate = localRate !== null ? localRate : (remoteCol?.rate || 0)
    return {
      action: 'push',
      payload: { type: localType, rate: localRate },
      nextBaseline: {
        type: localType,
        rate: localRate,
        remoteType: localType,
        remoteRate: effectiveRemoteRate
      }
    }
  }

  return { action: 'skip', reason: 'unchanged' }
}

class BangumiClient {
  constructor({ accessToken, userAgent = 'vnite-plugin-bangumi-sync/1.0.2', minDelayMs = 350, maxRetries = 3 }) {
    if (!accessToken) throw new Error('Bangumi Access Token 不能为空')
    this.accessToken = accessToken.trim()
    this.userAgent = userAgent
    this.minDelayMs = minDelayMs
    this.maxRetries = maxRetries
    this.lastRequestAt = 0
  }

  async throttle() {
    const now = Date.now()
    const wait = this.lastRequestAt + this.minDelayMs - now
    if (wait > 0) await sleep(wait)
    this.lastRequestAt = Date.now()
  }

  async request(method, path, { body, allowStatuses = [] } = {}) {
    const url = path.startsWith('http') ? path : `https://api.bgm.tv/${path.replace(/^\/+/, '')}`
    let attempt = 0
    while (true) {
      attempt++
      await this.throttle()
      const headers = {
        Accept: 'application/json',
        Authorization: `Bearer ${this.accessToken}`,
        'User-Agent': this.userAgent
      }
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json'
      }
      const res = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined
      })

      if (res.ok || allowStatuses.includes(res.status)) {
        if (res.status === 204) return { status: 204, data: null }
        const text = await res.text()
        return { status: res.status, data: text ? JSON.parse(text) : null }
      }

      if ((res.status === 429 || res.status === 503 || res.status === 502) && attempt <= this.maxRetries) {
        await sleep(Math.min(12000, 1000 * Math.pow(2, attempt)))
        continue
      }

      const errText = await res.text().catch(() => '')
      const err = new Error(`Bangumi API ${method} ${path} failed: HTTP ${res.status} ${errText.slice(0, 200)}`)
      err.status = res.status
      throw err
    }
  }

  async getMe() {
    const { data } = await this.request('GET', 'v0/me')
    if (!data || !data.username) {
      throw new Error('无法获取 Bangumi 用户名，请检查 Token 是否勾选 read:user')
    }
    return data
  }

  async getSingleGameCollection(username, subjectId) {
    const { status, data } = await this.request(
      'GET',
      `v0/users/${encodeURIComponent(username)}/collections/${subjectId}`,
      { allowStatuses: [404] }
    )
    if (status === 404 || !data || typeof data.type !== 'number') return null
    return {
      subjectId: Number(data.subject_id || subjectId),
      type: data.type,
      rate: typeof data.rate === 'number' ? data.rate : 0,
      updatedAt: data.updated_at || ''
    }
  }

  async getAllGameCollections(username) {
    const map = new Map()
    const limit = 50
    let offset = 0
    let total = Infinity
    while (offset < total) {
      const { data } = await this.request(
        'GET',
        `v0/users/${encodeURIComponent(username)}/collections?subject_type=4&limit=${limit}&offset=${offset}`
      )
      const list = Array.isArray(data?.data) ? data.data : []
      total = typeof data?.total === 'number' ? data.total : list.length
      for (const item of list) {
        if (item && typeof item.subject_id === 'number') {
          map.set(item.subject_id, {
            subjectId: item.subject_id,
            type: item.type,
            rate: typeof item.rate === 'number' ? item.rate : 0,
            updatedAt: item.updated_at || ''
          })
        }
      }
      if (list.length < limit) break
      offset += limit
    }
    return map
  }

  async upsertCollection(subjectId, { type, rate }) {
    const payload = { type }
    if (typeof rate === 'number' && rate >= 1 && rate <= 10) {
      payload.rate = rate
    }
    await this.request('POST', `v0/users/-/collections/${subjectId}`, {
      body: payload,
      allowStatuses: [200, 202, 204]
    })
  }

  async findExactGameSubjectId(originalName, cnName) {
    const query = (originalName || cnName || '').trim()
    if (!query) return null
    const { status, data } = await this.request(
      'GET',
      `search/subject/${encodeURIComponent(query)}?type=4&max_results=10`,
      { allowStatuses: [404] }
    )
    if (status === 404 || !Array.isArray(data?.list)) return null

    const targets = new Set([normalizeTitle(originalName), normalizeTitle(cnName)].filter(Boolean))
    for (const item of data.list) {
      const n1 = normalizeTitle(item.name)
      const n2 = normalizeTitle(item.name_cn)
      if ((n1 && targets.has(n1)) || (n2 && targets.has(n2))) {
        return Number(item.id)
      }
    }
    return null
  }
}

module.exports = {
  BangumiClient,
  extractBangumiSubjectId,
  vniteStatusToBgmType,
  bgmTypeToVniteStatus,
  vniteScoreToBgmRate,
  normalizeTitle,
  parseBaseline,
  remoteMatchesLocal,
  hasLocalChanged,
  hasRemoteChanged,
  decideSyncAction
}
