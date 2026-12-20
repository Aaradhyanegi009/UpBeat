/**
 * UpBeat Windows Desktop Internal Microserver
 * Lightweight, zero-dependency Node.js HTTP server.
 * Serves the UpBeat frontend assets and proxies YouTube Music/Innertube,
 * LRCLIB lyrics, downloads, and high-performance audio streams directly on Windows.
 */

const http = require('http')
const fs = require('fs')
const path = require('path')
const { Readable } = require('stream')
const { URL } = require('url')

const DEFAULT_PORT = 48173
const PORT_FALLBACK_COUNT = 3
const VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/
const ALLOWED_INNERTUBE_ENDPOINTS = new Set(['search', 'browse', 'next', 'player', 'visitor_id'])
const ALLOWED_SERVICES = new Set(['music', 'youtube'])
const MAX_JSON_BODY_BYTES = 1024 * 1024 // 1 MB
const UPSTREAM_TIMEOUT_MS = 10000 // 10 seconds
const MAX_STREAM_CACHE_SIZE = 200
const STREAM_CHUNK_BYTES = 1024 * 1024 // 1 MB bounded Range windows
const WINDOW_CACHE_MAX_WINDOWS = 12 // 12 MB LRU window cache
const MAX_LYRICS_CACHE_SIZE = 500
const LYRICS_CACHE_HIT_TTL_MS = 6 * 60 * 60 * 1000 // 6 hours
const LYRICS_CACHE_MISS_TTL_MS = 5 * 60 * 1000 // 5 minutes
const MAX_SOCIAL_KEYS = 500
const CACHE_TTL_MS = 45 * 60 * 1000
const VISITOR_TTL_MS = 25 * 60 * 1000
const SAFE_VISITOR_ID_REGEX = /^[A-Za-z0-9_=%-]+$/
const SAFE_CLIENT_VERSION_REGEX = /^[A-Za-z0-9._-]+$/

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.m4a': 'audio/mp4',
  '.webm': 'audio/webm'
}

const VISIONOS_PLAYER_CLIENT = {
  clientName: 'VISIONOS',
  clientVersion: '1.02',
  deviceMake: 'Apple',
  deviceModel: 'RealityDevice17,1',
  osName: 'visionOS',
  osVersion: '26.5.23O471',
  hl: 'en',
  gl: 'US'
}

const ANDROID_PLAYER_CLIENT = {
  clientName: 'ANDROID',
  clientVersion: '20.10.38',
  osName: 'Android',
  osVersion: '14',
  androidSdkVersion: 34,
  hl: 'en',
  gl: 'US'
}

const IOS_PLAYER_CLIENT = {
  clientName: 'IOS',
  clientVersion: '20.10.4',
  deviceMake: 'Apple',
  deviceModel: 'iPhone16,2',
  osName: 'iPhone',
  osVersion: '18.3.2.22D82',
  hl: 'en',
  gl: 'US'
}

const ANDROID_VR_CLIENT = {
  clientName: 'ANDROID_VR',
  clientVersion: '1.60.19',
  osName: 'Android',
  osVersion: '14',
  androidSdkVersion: 34,
  hl: 'en',
  gl: 'US'
}

const VISIONOS_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'

const ANDROID_PLAYER_UA =
  'com.google.android.youtube/20.10.38 (Linux; U; Android 14; en_US; Pixel 8 Build/UQ1A.240205.004) gzip'

const IOS_PLAYER_UA =
  'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X; US)'

const ANDROID_VR_UA =
  'Mozilla/5.0 (Linux; Android 14; Quest 3 Build/UQ1A.240205.004) AppleWebKit/537.36 (KHTML, like Gecko) OculusBrowser/32.0.0.35.48.568434778 SamsungBrowser/4.0 Chrome/122.0.6261.119 Mobile VR Safari/537.36'

const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'

const streamCache = new Map()
const windowCache = new Map() // `${videoId}:${winStart}` -> { streamUrl, data }
const windowInflight = new Map() // `${videoId}:${winStart}` -> Promise
let visitorCache = { value: '', ts: 0 }
const socialMailbox = new Map()
const socialPresence = new Map()
const jamRooms = new Map()

function isAllowedCorsOrigin(origin) {
  if (!origin || typeof origin !== 'string') return false
  const trimmed = origin.trim()
  return (
    /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(trimmed) ||
    /^capacitor:\/\/localhost$/i.test(trimmed) ||
    /^file:\/\//i.test(trimmed)
  )
}

function applyCorsHeaders(req, res) {
  const origin = req.headers.origin
  let allowed = true
  if (origin) {
    if (isAllowedCorsOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
    } else {
      allowed = false
    }
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, HEAD, DELETE')
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type, Authorization, Accept, X-Goog-Visitor-Id')
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Range, Content-Length, Accept-Ranges, Content-Disposition'
  )
  return allowed
}

function sendJson(res, statusCode, payload, { closeConnection = false } = {}) {
  if (res.headersSent) return
  const headers = { 'Content-Type': 'application/json; charset=utf-8' }
  if (closeConnection || statusCode === 413) {
    headers.Connection = 'close'
  }
  res.writeHead(statusCode, headers)
  res.end(JSON.stringify(payload), () => {
    if (closeConnection || statusCode === 413) {
      try { res.socket?.destroySoon?.() } catch {}
    }
  })
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let totalBytes = 0
    let finished = false

    const fail = (statusCode, message) => {
      if (finished) return
      finished = true
      reject(Object.assign(new Error(message), { statusCode }))
    }

    req.on('data', (chunk) => {
      if (finished) return
      totalBytes += chunk.length
      if (totalBytes > maxBytes) {
        chunks.length = 0
        req.pause()
        fail(413, 'Payload exceeds maximum allowed size (1MB)')
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (finished) return
      finished = true
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        const parsed = JSON.parse(raw || '{}')
        resolve(parsed)
      } catch {
        reject(Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 }))
      }
    })

    req.on('error', (err) => {
      fail(400, err?.message || 'Request stream error')
    })
  })
}

function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tmpPath, JSON.stringify(data), 'utf8')
  fs.renameSync(tmpPath, filePath)
}

function shouldBypassStreamCache(searchParams) {
  const rawRetry = (searchParams.get('retry') || '').trim().toLowerCase()
  const isRetry = Boolean(rawRetry && rawRetry !== '0' && rawRetry !== 'false')
  return isRetry || searchParams.get('refresh') === '1'
}

function isCacheEntryExpired(entry) {
  if (!entry || !entry.streamUrl) return true
  if (Date.now() - entry.ts >= CACHE_TTL_MS) return true
  try {
    const u = new URL(entry.streamUrl)
    const exp = Number(u.searchParams.get('expire') || 0)
    if (exp > 0 && Date.now() / 1000 >= exp - 60) {
      return true
    }
  } catch {}
  return false
}

function setStreamCacheEntry(videoId, entry) {
  if (!videoId || !entry) return
  if (streamCache.has(videoId)) {
    streamCache.delete(videoId)
  }
  while (streamCache.size >= MAX_STREAM_CACHE_SIZE) {
    const oldestKey = streamCache.keys().next().value
    if (oldestKey === undefined) break
    streamCache.delete(oldestKey)
  }
  streamCache.set(videoId, entry)
}

function invalidateWindowCache(videoId) {
  if (!videoId) return
  const prefix = `${videoId}:`
  for (const key of windowCache.keys()) {
    if (key.startsWith(prefix)) {
      windowCache.delete(key)
    }
  }
}

function setWindowCacheEntry(key, streamUrl, data) {
  if (!key || !streamUrl || !data) return
  if (windowCache.has(key)) {
    windowCache.delete(key)
  }
  while (windowCache.size >= WINDOW_CACHE_MAX_WINDOWS) {
    const oldestKey = windowCache.keys().next().value
    if (oldestKey === undefined) break
    windowCache.delete(oldestKey)
  }
  windowCache.set(key, { streamUrl, data })
}

function parseByteRange(rangeHeader, totalSize) {
  let start = 0
  let end = totalSize > 0 ? totalSize - 1 : null
  if (!rangeHeader) {
    return { start, end, isPartial: false }
  }
  const raw = String(rangeHeader).trim()
  if (!raw.toLowerCase().startsWith('bytes=')) {
    throw new Error('Unsupported Range unit')
  }
  const spec = raw.slice(6).split(',')[0].trim()
  const dashIdx = spec.indexOf('-')
  if (dashIdx === -1) {
    throw new Error('Malformed byte range')
  }
  const startStr = spec.slice(0, dashIdx).trim()
  const endStr = spec.slice(dashIdx + 1).trim()
  if (!startStr && !endStr) {
    throw new Error('Empty byte range')
  }
  if (startStr) {
    if (!/^\d+$/.test(startStr)) throw new Error('Invalid range start')
    start = Number(startStr)
    if (endStr) {
      if (!/^\d+$/.test(endStr)) throw new Error('Invalid range end')
      end = Number(endStr)
    }
  } else {
    if (!/^\d+$/.test(endStr)) throw new Error('Invalid suffix byte range')
    const suffix = Number(endStr)
    if (suffix <= 0) throw new Error('Non-positive suffix byte range')
    if (totalSize > 0) {
      start = Math.max(0, totalSize - suffix)
      end = totalSize - 1
    } else {
      return { start: 0, end: null, isPartial: false }
    }
  }
  if (totalSize > 0) {
    if (start >= totalSize) throw new Error('Range start out of bounds')
    if (end === null || end >= totalSize) end = totalSize - 1
  }
  if (end !== null && end < start) {
    throw new Error('Range end precedes start')
  }
  return { start, end, isPartial: true }
}

function boundMapSize(map, maxKeys = MAX_SOCIAL_KEYS) {
  while (map.size > maxKeys) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

async function fetchWithTimeout(
  url,
  options = {},
  timeoutMs = UPSTREAM_TIMEOUT_MS,
  { abortAfterHeaders = false } = {}
) {
  const controller = new AbortController()
  const externalSignal = options.signal
  const onExternalAbort = () => controller.abort(externalSignal?.reason || new Error('Aborted'))
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason)
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }

  const timer = setTimeout(() => {
    controller.abort(new Error(`Upstream timeout after ${timeoutMs}ms`))
  }, timeoutMs)

  try {
    const resp = await fetch(url, { ...options, signal: controller.signal })
    if (abortAfterHeaders) {
      clearTimeout(timer)
    }
    return { resp, controller, cleanup: () => {
      clearTimeout(timer)
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
    } }
  } catch (err) {
    clearTimeout(timer)
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
    throw err
  }
}

function resetVisitorData() {
  visitorCache = { value: '', ts: 0 }
}

async function fetchVisitorData(forceRefresh = false) {
  if (forceRefresh) {
    resetVisitorData()
  } else if (visitorCache.value && Date.now() - visitorCache.ts < VISITOR_TTL_MS) {
    return visitorCache.value
  }

  let vidCleanup = () => {}
  try {
    const vidRes = await fetchWithTimeout(
      'https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': VISIONOS_UA,
          Origin: 'https://www.youtube.com',
          'X-Youtube-Client-Name': '101',
          'X-Youtube-Client-Version': VISIONOS_PLAYER_CLIENT.clientVersion
        },
        body: JSON.stringify({
          context: { client: VISIONOS_PLAYER_CLIENT }
        })
      },
      5000
    )
    vidCleanup = vidRes.cleanup
    if (vidRes.resp.ok) {
      const data = await vidRes.resp.json()
      const vd =
        typeof data?.responseContext?.visitorData === 'string'
          ? data.responseContext.visitorData.trim()
          : ''
      if (vd) {
        visitorCache = { value: vd, ts: Date.now() }
        return vd
      }
    }
  } catch {
    // Fall back to sw.js_data or empty string
  } finally {
    vidCleanup()
  }

  let swCleanup = () => {}
  try {
    const swRes = await fetchWithTimeout(
      'https://www.youtube.com/sw.js_data',
      {
        method: 'GET',
        headers: {
          'User-Agent': VISIONOS_UA,
          Origin: 'https://www.youtube.com'
        }
      },
      5000
    )
    swCleanup = swRes.cleanup
    if (swRes.resp.ok) {
      const text = await swRes.resp.text()
      const match = text.match(/Cgt[a-zA-Z0-9_-]{10,}/)
      if (match?.[0]) {
        visitorCache = { value: match[0], ts: Date.now() }
        return match[0]
      }
    }
  } catch {
    // Fail open
  } finally {
    swCleanup()
  }

  return ''
}

function pickBestAudioFormat(adaptiveFormats = [], progressiveFormats = []) {
  const adaptive = adaptiveFormats.filter((f) => f?.url && (f.mimeType || '').startsWith('audio/'))
  const progressive = progressiveFormats.filter((f) => f?.url)
  const nonHeM4a = adaptive
    .filter(
      (f) =>
        (f.mimeType || '').includes('audio/mp4') &&
        f.itag !== 139 &&
        f.itag !== 599 &&
        !(f.mimeType || '').includes('mp4a.40.5')
    )
    .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))

  return (
    nonHeM4a.find((f) => f.itag === 140) ||
    nonHeM4a.find((f) => (f.mimeType || '').includes('mp4a.40.2')) ||
    nonHeM4a[0] ||
    progressive.find((f) => f.itag === 18) ||
    progressive[0] ||
    adaptive.find((f) => f.itag === 251) ||
    adaptive.find(
      (f) => f.itag !== 139 && f.itag !== 599 && !(f.mimeType || '').includes('mp4a.40.5')
    ) ||
    adaptive[0] ||
    null
  )
}

function buildJioSaavnQuery(cleanTitle, cleanArtist) {
  const stripped = cleanTitle
    .replace(
      /(\(|\[)\s*(official\s*(music\s*)?video|official\s*audio|lyric(s)?(\s*video)?|audio|hd|4k|hq|visualizer|full\s*video|full\s*song)\s*(\)|\])/gi,
      ''
    )
    .trim()
  const searchTitle = stripped || cleanTitle
  let searchArtist = cleanArtist.replace(/\s*-\s*Topic$|VEVO$/i, '').trim()
  if (['jusa music', 'unknown artist', 'unknown'].includes(searchArtist.toLowerCase())) {
    searchArtist = ''
  }
  const query = (
    searchArtist && searchTitle.toLowerCase().includes(searchArtist.toLowerCase())
      ? searchTitle
      : `${searchTitle} ${searchArtist}`
  ).trim()
  return { query, searchTitle, searchArtist }
}

async function resolveJioSaavnFallback({ videoId, title = '', artist = '', expectedDuration = 0 }) {
  let cleanTitle = String(title || '').trim()
  let cleanArtist = String(artist || '').trim()

  if (!cleanTitle && videoId) {
    let oeCleanup = () => {}
    try {
      const oeRes = await fetchWithTimeout(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(
          `https://www.youtube.com/watch?v=${videoId}`
        )}&format=json`,
        {
          method: 'GET',
          headers: { 'User-Agent': VISIONOS_UA }
        },
        4500
      )
      oeCleanup = oeRes.cleanup
      if (oeRes.resp.ok) {
        const oeData = await oeRes.resp.json()
        cleanTitle = String(oeData?.title || '').trim()
        if (!cleanArtist) {
          cleanArtist = String(oeData?.author_name || '')
            .replace(/\s*-\s*Topic$/i, '')
            .trim()
        }
      }
    } catch {
      // Ignore oembed errors
    } finally {
      oeCleanup()
    }
  }

  if (!cleanTitle) return null

  const { query, searchTitle, searchArtist } = buildJioSaavnQuery(cleanTitle, cleanArtist)
  if (!query) return null

  const qLower = query.toLowerCase()
  const avoidWords = [
    'karaoke',
    'instrumental',
    'tribute',
    '8-bit',
    'lullaby',
    'ringtone',
    'nightcore',
    'slowed',
    'reverb',
    'sped up'
  ]
  const activeAvoid = avoidWords.filter((w) => !qLower.includes(w))
  const stopWords = new Set(['official', 'audio', 'video', 'lyrics', 'lyric', 'full'])
  const titleWords = (searchTitle.toLowerCase().match(/[a-z0-9]+/g) || []).filter(
    (w) => w.length > 2 && !stopWords.has(w)
  )
  const artistWords = (searchArtist.toLowerCase().match(/[a-z0-9]+/g) || []).filter(
    (w) => w.length > 2
  )
  const searchArtistFlat = searchArtist.toLowerCase().replace(/[^a-z0-9]/g, '')
  const expDur = Number(expectedDuration || 0)

  let srCleanup = () => {}
  try {
    const srRes = await fetchWithTimeout(
      `https://saavn.sumit.co/api/search/songs?query=${encodeURIComponent(query)}&limit=5`,
      {
        method: 'GET',
        headers: { 'User-Agent': VISIONOS_UA }
      },
      5000
    )
    srCleanup = srRes.cleanup
    if (!srRes.resp.ok) return null
    const srJson = await srRes.resp.json()
    const results = srJson?.data?.results || []

    for (const s of results) {
      const sName = String(s?.name || '').toLowerCase()
      const sLabel = String(s?.label || '').toLowerCase()
      const sArtists = (s?.artists?.primary || []).map((a) => a?.name || '').join(' ').toLowerCase()
      const combined = `${sName} ${sLabel} ${sArtists}`
      const combinedFlat = combined.replace(/[^a-z0-9]/g, '')

      if (activeAvoid.some((w) => combined.includes(w))) continue
      if (titleWords.length > 0 && !titleWords.slice(0, 2).every((w) => combined.includes(w))) {
        continue
      }
      if (
        artistWords.length > 0 &&
        !artistWords.some((w) => combined.includes(w)) &&
        !(searchArtistFlat.length > 2 && combinedFlat.includes(searchArtistFlat))
      ) {
        continue
      }

      const sDur = Number(s?.duration || 0)
      if (sDur < 65 && expDur > 75) continue
      if (expDur > 45 && Math.abs(sDur - expDur) > Math.max(45, expDur * 0.35)) continue

      const dlUrls = Array.isArray(s?.downloadUrl) ? s.downloadUrl : []
      const bestDl =
        dlUrls.find((d) => String(d?.quality || '').includes('320') && d?.url) ||
        [...dlUrls].reverse().find((d) => d?.url)
      if (bestDl?.url) {
        return {
          streamUrl: bestDl.url,
          userAgent: VISIONOS_UA,
          clientName: 'JIOSAAVN',
          isFallbackSource: true,
          mimeType: 'audio/mp4',
          contentLength: null,
          duration: sDur > 0 ? sDur : expDur,
          video_id: videoId,
          ts: Date.now()
        }
      }
    }
  } catch {
    // Ignore JioSaavn errors
  } finally {
    srCleanup()
  }

  return null
}

function buildInnertubeHeaders(req, host, payload, postBody) {
  const client =
    postBody?.context?.client && typeof postBody.context.client === 'object'
      ? postBody.context.client
      : {}
  const clientName = String(client.clientName || '').trim().toUpperCase()

  const rawHeaderVisitor = req.headers['x-goog-visitor-id']
  const headerVisitor = Array.isArray(rawHeaderVisitor) ? rawHeaderVisitor[0] : rawHeaderVisitor
  const rawVisitor = [headerVisitor, payload?.visitorData, postBody?.visitorData, client?.visitorData].find(
    (v) => typeof v === 'string' && SAFE_VISITOR_ID_REGEX.test(v.trim())
  )
  const visitorId = rawVisitor ? rawVisitor.trim() : ''

  if (clientName === 'VISIONOS') {
    const rawVersion = typeof client.clientVersion === 'string' ? client.clientVersion.trim() : ''
    const clientVersion = SAFE_CLIENT_VERSION_REGEX.test(rawVersion) ? rawVersion : '1.02'
    return {
      'Content-Type': 'application/json',
      'User-Agent': VISIONOS_UA,
      Origin: 'https://www.youtube.com',
      'X-Youtube-Client-Name': '101',
      'X-Youtube-Client-Version': clientVersion,
      ...(visitorId ? { 'X-Goog-Visitor-Id': visitorId } : {})
    }
  }

  if (clientName === 'ANDROID') {
    return {
      'Content-Type': 'application/json',
      'User-Agent': ANDROID_PLAYER_UA,
      Origin: host,
      ...(visitorId ? { 'X-Goog-Visitor-Id': visitorId } : {})
    }
  }

  if (clientName === 'IOS') {
    return {
      'Content-Type': 'application/json',
      'User-Agent': IOS_PLAYER_UA,
      Origin: host,
      ...(visitorId ? { 'X-Goog-Visitor-Id': visitorId } : {})
    }
  }

  return {
    'Content-Type': 'application/json',
    'User-Agent': DESKTOP_CHROME_UA,
    Origin: host,
    Referer: host,
    ...(visitorId ? { 'X-Goog-Visitor-Id': visitorId } : {})
  }
}

async function resolveStreamUrl(
  videoId,
  { bypassCache = false, skipClients = [], allowFallback = true, title = '', artist = '', expectedDuration = 0 } = {}
) {
  if (!videoId || !VIDEO_ID_REGEX.test(videoId)) return null

  const skipSet = new Set(Array.isArray(skipClients) ? skipClients : [])

  if (!bypassCache) {
    const cached = streamCache.get(videoId)
    if (cached && !isCacheEntryExpired(cached) && !skipSet.has(cached.clientName)) {
      // Refresh LRU position
      streamCache.delete(videoId)
      streamCache.set(videoId, cached)
      return cached
    }
    if (cached && isCacheEntryExpired(cached)) {
      streamCache.delete(videoId)
    }
  } else {
    streamCache.delete(videoId)
    invalidateWindowCache(videoId)
    resetVisitorData()
  }

  let visitorData = await fetchVisitorData(false)
  let metaTitle = String(title || '').trim()
  let metaArtist = String(artist || '').trim()
  let metaDuration = Number(expectedDuration || 0) || 0

  const clients = [
    {
      client: VISIONOS_PLAYER_CLIENT,
      userAgent: VISIONOS_UA,
      isVisionOs: true
    },
    {
      client: ANDROID_PLAYER_CLIENT,
      userAgent: ANDROID_PLAYER_UA
    },
    {
      client: IOS_PLAYER_CLIENT,
      userAgent: IOS_PLAYER_UA
    },
    {
      client: ANDROID_VR_CLIENT,
      userAgent: ANDROID_VR_UA
    }
  ]

  const callPlayer = async (spec, currentVisitor) => {
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': spec.userAgent
    }
    let clientPayload = spec.client
    if (spec.isVisionOs) {
      headers.Origin = 'https://www.youtube.com'
      headers['X-Youtube-Client-Name'] = '101'
      headers['X-Youtube-Client-Version'] = VISIONOS_PLAYER_CLIENT.clientVersion
      if (currentVisitor) {
        headers['X-Goog-Visitor-Id'] = currentVisitor
        clientPayload = { ...spec.client, visitorData: currentVisitor }
      }
    }

    let cleanup = () => {}
    try {
      const result = await fetchWithTimeout(
        'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            context: { client: clientPayload },
            videoId,
            contentCheckOk: true,
            racyCheckOk: true
          })
        },
        UPSTREAM_TIMEOUT_MS
      )
      cleanup = result.cleanup
      const resp = result.resp

      if (!resp.ok) return null
      const data = await resp.json()
      if (data?.videoDetails?.title && !metaTitle) metaTitle = String(data.videoDetails.title).trim()
      if (data?.videoDetails?.author && !metaArtist) metaArtist = String(data.videoDetails.author).trim()
      if (!metaDuration && Number(data?.videoDetails?.lengthSeconds || 0) > 0) {
        metaDuration = Number(data.videoDetails.lengthSeconds)
      }
      return data
    } finally {
      cleanup()
    }
  }

  for (const spec of clients) {
    if (skipSet.has(spec.client.clientName)) continue
    try {
      let data = await callPlayer(spec, visitorData)
      if (!data) continue

      if (spec.isVisionOs && data?.playabilityStatus?.status === 'LOGIN_REQUIRED') {
        const freshVisitor = await fetchVisitorData(true)
        if (freshVisitor || visitorData) {
          visitorData = freshVisitor
          data = await callPlayer(spec, visitorData)
          if (!data) continue
        }
      }

      if (data?.playabilityStatus?.status !== 'OK') continue

      const chosen = pickBestAudioFormat(
        data?.streamingData?.adaptiveFormats || [],
        data?.streamingData?.formats || []
      )

      if (chosen?.url) {
        const rawMime = chosen.mimeType ? chosen.mimeType.split(';')[0] : 'audio/mp4'
        const entry = {
          streamUrl: chosen.url,
          userAgent: spec.userAgent,
          clientName: spec.client.clientName,
          mimeType: rawMime.includes('mp4') ? 'audio/mp4' : rawMime,
          contentLength: chosen.contentLength ? Number(chosen.contentLength) : null,
          duration:
            Number(data?.videoDetails?.lengthSeconds || 0) ||
            Math.round((chosen.approxDurationMs || 0) / 1000),
          video_id: videoId,
          ts: Date.now()
        }
        setStreamCacheEntry(videoId, entry)
        return entry
      }
    } catch {
      // Try next player client
    }
  }

  if (!allowFallback) {
    return null
  }

  const fallback = await resolveJioSaavnFallback({
    videoId,
    title: metaTitle,
    artist: metaArtist,
    expectedDuration: metaDuration
  })
  if (fallback?.streamUrl) {
    setStreamCacheEntry(videoId, fallback)
    return fallback
  }

  return null
}

function sanitizeDownloadFilename(title, artist) {
  const cleanTitle = String(title || 'Track')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\\/*?:"<>|]/g, '')
    .trim() || 'Track'
  const cleanArtist = String(artist || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\\/*?:"<>|]/g, '')
    .trim()

  if (cleanArtist && !cleanTitle.toLowerCase().includes(cleanArtist.toLowerCase())) {
    return `${cleanArtist} - ${cleanTitle}.m4a`
  }
  return `${cleanTitle}.m4a`
}

function makeContentDisposition(filename) {
  const clean = String(filename || 'track.m4a').replace(/[\r\n]/g, '')
  const ascii = clean.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(clean)}`
}

async function readBoundedResponseBuffer(resp, maxBytes, truncateOnOverflow = false) {
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader()
    const chunks = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        const buf = Buffer.from(value)
        if (truncateOnOverflow && maxBytes > 0 && total + buf.length >= maxBytes) {
          const need = maxBytes - total
          if (need > 0) {
            chunks.push(buf.subarray(0, need))
            total += need
          }
          try { await reader.cancel() } catch {}
          break
        }
        chunks.push(buf)
        total += buf.length
      }
    } finally {
      try { reader.releaseLock() } catch {}
    }
    return Buffer.concat(chunks, total)
  }
  const ab = await resp.arrayBuffer()
  const buf = Buffer.from(ab)
  return truncateOnOverflow && maxBytes > 0 && buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf
}

function scheduleWindowPrefetch({
  videoId,
  nextWin,
  totalSize,
  stream,
  title,
  artist,
  expectedDuration
}) {
  if (totalSize <= 0 || nextWin < 0 || nextWin >= totalSize) return
  const nextKey = `${videoId}:${nextWin}`
  const cached = windowCache.get(nextKey)
  if (cached && cached.streamUrl === stream.streamUrl) return
  if (windowInflight.has(nextKey)) return
  getOrFetchAlignedWindow({
    videoId,
    winStart: nextWin,
    totalSize,
    stream,
    title,
    artist,
    expectedDuration,
    prefetchNext: false
  }).catch(() => {})
}

async function getOrFetchAlignedWindow({
  videoId,
  winStart,
  totalSize,
  stream,
  title = '',
  artist = '',
  expectedDuration = 0,
  prefetchNext = true
}) {
  const cacheKey = `${videoId}:${winStart}`
  const cached = windowCache.get(cacheKey)
  if (cached && cached.streamUrl === stream.streamUrl) {
    windowCache.delete(cacheKey)
    windowCache.set(cacheKey, cached)
    if (prefetchNext && winStart + STREAM_CHUNK_BYTES < totalSize) {
      scheduleWindowPrefetch({
        videoId,
        nextWin: winStart + STREAM_CHUNK_BYTES,
        totalSize,
        stream,
        title,
        artist,
        expectedDuration
      })
    }
    return { data: cached.data, stream, status: 200 }
  }

  let inflight = windowInflight.get(cacheKey)
  if (!inflight) {
    inflight = (async () => {
      const winEnd = Math.min(winStart + STREAM_CHUNK_BYTES - 1, totalSize - 1)
      const expectedWinLen = Math.max(0, winEnd - winStart + 1)
      let curStream = stream

      for (let attempt = 0; attempt < 2; attempt++) {
        let handle = null
        try {
          handle = await fetchWithTimeout(
            curStream.streamUrl,
            {
              method: 'GET',
              headers: {
                'User-Agent': curStream.userAgent || DESKTOP_CHROME_UA,
                Range: `bytes=${winStart}-${winEnd}`
              }
            },
            UPSTREAM_TIMEOUT_MS,
            { abortAfterHeaders: true }
          )
          const resp = handle.resp

          if (resp.status === 403 || resp.status === 410 || (resp.status === 200 && winStart > 0)) {
            try { await resp.body?.cancel?.() } catch {}
            handle.cleanup()
            if (attempt === 0) {
              const failedClient = curStream.clientName
              streamCache.delete(videoId)
              invalidateWindowCache(videoId)
              resetVisitorData()
              const fresh = await resolveStreamUrl(videoId, {
                bypassCache: true,
                skipClients: [failedClient].filter(Boolean),
                allowFallback: winStart === 0,
                title,
                artist,
                expectedDuration
              })
              if (!fresh?.streamUrl) {
                return { data: null, stream: curStream, status: 502 }
              }
              if (fresh.contentLength > 0 && totalSize > 0 && Number(fresh.contentLength) !== totalSize) {
                return { data: null, stream: curStream, status: 502, formatChanged: true }
              }
              curStream = fresh
              continue
            }
            streamCache.delete(videoId)
            invalidateWindowCache(videoId)
            resetVisitorData()
            return { data: null, stream: curStream, status: 502 }
          }

          if (!resp.ok) {
            try { await resp.body?.cancel?.() } catch {}
            handle.cleanup()
            return {
              data: null,
              stream: curStream,
              status: resp.status === 416 ? 416 : resp.status === 404 ? 404 : 502
            }
          }

          const cr = resp.status === 206 ? resp.headers.get('content-range') : null
          if (cr && cr.includes('/')) {
            const totalPart = cr.split('/').pop().trim()
            if (/^\d+$/.test(totalPart) && Number(totalPart) !== totalSize) {
              try { await resp.body?.cancel?.() } catch {}
              handle.cleanup()
              return { data: null, stream: curStream, status: 502, formatChanged: true }
            }
          }

          const data = await readBoundedResponseBuffer(
            resp,
            expectedWinLen,
            resp.status === 200
          )
          handle.cleanup()

          if (data.length === 0 || (expectedWinLen > 0 && data.length < expectedWinLen)) {
            if (attempt === 0) {
              const failedClient = curStream.clientName
              streamCache.delete(videoId)
              invalidateWindowCache(videoId)
              resetVisitorData()
              const fresh = await resolveStreamUrl(videoId, {
                bypassCache: true,
                skipClients: [failedClient].filter(Boolean),
                allowFallback: winStart === 0,
                title,
                artist,
                expectedDuration
              })
              if (!fresh?.streamUrl) {
                return { data: null, stream: curStream, status: 502 }
              }
              if (fresh.contentLength > 0 && totalSize > 0 && Number(fresh.contentLength) !== totalSize) {
                return { data: null, stream: curStream, status: 502, formatChanged: true }
              }
              curStream = fresh
              continue
            }
            return { data: null, stream: curStream, status: 502 }
          }

          setWindowCacheEntry(cacheKey, curStream.streamUrl, data)
          return { data, stream: curStream, status: 200 }
        } catch {
          handle?.cleanup?.()
          if (attempt === 0) {
            const failedClient = curStream.clientName
            streamCache.delete(videoId)
            invalidateWindowCache(videoId)
            resetVisitorData()
            const fresh = await resolveStreamUrl(videoId, {
              bypassCache: true,
              skipClients: [failedClient].filter(Boolean),
              allowFallback: winStart === 0,
              title,
              artist,
              expectedDuration
            })
            if (!fresh?.streamUrl) {
              return { data: null, stream: curStream, status: 502 }
            }
            if (fresh.contentLength > 0 && totalSize > 0 && Number(fresh.contentLength) !== totalSize) {
              return { data: null, stream: curStream, status: 502, formatChanged: true }
            }
            curStream = fresh
            continue
          }
          return { data: null, stream: curStream, status: 502 }
        }
      }
      return { data: null, stream: curStream, status: 502 }
    })().finally(() => {
      windowInflight.delete(cacheKey)
    })
    windowInflight.set(cacheKey, inflight)
  }

  const result = await inflight
  if (result?.data && prefetchNext && winStart + STREAM_CHUNK_BYTES < totalSize) {
    scheduleWindowPrefetch({
      videoId,
      nextWin: winStart + STREAM_CHUNK_BYTES,
      totalSize,
      stream: result.stream,
      title,
      artist,
      expectedDuration
    })
  }
  return result
}

function writeBufferWithBackpressure(res, buf, abortSignal) {
  return new Promise((resolve) => {
    if (!buf || buf.length === 0) {
      resolve(true)
      return
    }
    if (abortSignal?.aborted || res.destroyed || res.writableEnded) {
      resolve(false)
      return
    }
    let settled = false
    const done = (ok) => {
      if (settled) return
      settled = true
      res.removeListener('drain', onDrain)
      res.removeListener('close', onClose)
      res.removeListener('error', onClose)
      abortSignal?.removeEventListener?.('abort', onClose)
      resolve(ok)
    }
    const onDrain = () => done(true)
    const onClose = () => done(false)
    res.once('close', onClose)
    res.once('error', onClose)
    abortSignal?.addEventListener?.('abort', onClose, { once: true })
    const ok = res.write(buf)
    if (ok) {
      done(true)
    } else {
      res.once('drain', onDrain)
    }
  })
}

async function proxyUpstreamMedia({
  videoId,
  req,
  res,
  rangeHeader = null,
  extraHeaders = {},
  errorAsJson = false,
  bypassCache = false,
  title = '',
  artist = '',
  expectedDuration = 0
}) {
  const sendError = (statusCode, msg) => {
    if (res.headersSent) return
    if (errorAsJson) sendJson(res, statusCode, { error: msg })
    else {
      res.writeHead(statusCode, { 'Content-Type': 'text/plain' })
      res.end(msg)
    }
  }

  let rangeStart = 0
  if (rangeHeader) {
    const rm = /^bytes=(\d+)-/i.exec(String(rangeHeader).trim())
    if (rm) rangeStart = Number(rm[1]) || 0
  }

  let stream = await resolveStreamUrl(videoId, {
    bypassCache,
    allowFallback: rangeStart === 0,
    title,
    artist,
    expectedDuration
  })
  if (!stream?.streamUrl) {
    sendError(rangeStart > 0 ? 502 : 404, 'Stream not found')
    return
  }

  const clientAbortController = new AbortController()
  const abortUpstream = () => {
    if (!clientAbortController.signal.aborted) {
      clientAbortController.abort(new Error('Client disconnected'))
    }
  }
  req.on('aborted', abortUpstream)
  res.on('close', () => {
    if (!res.writableEnded) abortUpstream()
  })

  const totalSize = Number(stream.contentLength || 0)
  if (req.method === 'GET' && totalSize > 0) {
    let parsedRange
    try {
      parsedRange = parseByteRange(rangeHeader, totalSize)
    } catch {
      res.writeHead(416, {
        'Content-Range': `bytes */${totalSize}`,
        'Content-Type': 'text/plain'
      })
      res.end('Range Not Satisfiable')
      return
    }

    const { start, end, isPartial } = parsedRange
    const firstWinStart = Math.floor(start / STREAM_CHUNK_BYTES) * STREAM_CHUNK_BYTES
    const lastWinStart = Math.floor(end / STREAM_CHUNK_BYTES) * STREAM_CHUNK_BYTES
    const singleWindow = firstWinStart === lastWinStart

    const firstWin = await getOrFetchAlignedWindow({
      videoId,
      winStart: firstWinStart,
      totalSize,
      stream,
      title,
      artist,
      expectedDuration,
      prefetchNext: true
    })
    if (!firstWin?.data) {
      sendError(firstWin?.status || 502, 'Upstream audio error')
      return
    }

    let curStream = firstWin.stream
    const resHeaders = {
      'Content-Type': curStream.mimeType || 'audio/mp4',
      'Accept-Ranges': 'bytes',
      ...extraHeaders
    }
    if (isPartial) {
      resHeaders['Content-Range'] = `bytes ${start}-${end}/${totalSize}`
    }
    if (singleWindow) {
      resHeaders['Content-Length'] = String(end - start + 1)
    }

    res.writeHead(isPartial ? 206 : 200, resHeaders)

    let pos = start
    while (pos <= end) {
      if (clientAbortController.signal.aborted || res.destroyed || res.writableEnded) {
        return
      }
      const winStart = Math.floor(pos / STREAM_CHUNK_BYTES) * STREAM_CHUNK_BYTES
      let winResult = firstWin
      if (winStart !== firstWinStart) {
        winResult = await getOrFetchAlignedWindow({
          videoId,
          winStart,
          totalSize,
          stream: curStream,
          title,
          artist,
          expectedDuration,
          prefetchNext: true
        })
      }
      if (!winResult?.data || winResult.formatChanged) {
        res.destroy(new Error('Upstream audio stream interrupted'))
        return
      }
      curStream = winResult.stream
      const offset = pos - winStart
      const takeEnd = Math.min(winResult.data.length, end - winStart + 1)
      if (offset < 0 || takeEnd <= offset) {
        res.destroy(new Error('Upstream audio window truncated'))
        return
      }
      const slice = winResult.data.subarray(offset, takeEnd)
      for (let i = 0; i < slice.length; i += 65536) {
        const chunk = slice.subarray(i, Math.min(i + 65536, slice.length))
        const ok = await writeBufferWithBackpressure(res, chunk, clientAbortController.signal)
        if (!ok) return
      }
      pos += slice.length
    }
    if (!res.writableEnded && !res.destroyed) {
      res.end()
    }
    return
  }

  const openUpstream = async (targetStream) => {
    const upstreamHeaders = { 'User-Agent': targetStream.userAgent || DESKTOP_CHROME_UA }
    if (rangeHeader) {
      upstreamHeaders['Range'] = rangeHeader
    }
    return fetchWithTimeout(
      targetStream.streamUrl,
      {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: upstreamHeaders,
        signal: clientAbortController.signal
      },
      UPSTREAM_TIMEOUT_MS,
      { abortAfterHeaders: true }
    )
  }

  let handle = null
  try {
    handle = await openUpstream(stream)
    if (handle.resp.status === 403 || handle.resp.status === 410) {
      try { await handle.resp.body?.cancel?.() } catch {}
      handle.cleanup()
      const failedClient = stream.clientName
      streamCache.delete(videoId)
      invalidateWindowCache(videoId)
      resetVisitorData()

      stream = await resolveStreamUrl(videoId, {
        bypassCache: true,
        skipClients: [failedClient].filter(Boolean),
        allowFallback: rangeStart === 0,
        title,
        artist,
        expectedDuration
      })
      if (!stream?.streamUrl) {
        sendError(rangeStart > 0 ? 502 : 404, 'Audio stream expired and could not be refreshed')
        return
      }
      handle = await openUpstream(stream)
    }

    const upstreamResp = handle.resp
    if (upstreamResp.status === 403 || upstreamResp.status === 410) {
      streamCache.delete(videoId)
      resetVisitorData()
    }
    const resHeaders = {
      'Content-Type': upstreamResp.headers.get('content-type') || stream.mimeType || 'audio/mp4',
      'Accept-Ranges': 'bytes',
      ...extraHeaders
    }

    const cr = upstreamResp.headers.get('content-range')
    if (cr) resHeaders['Content-Range'] = cr
    const cl =
      upstreamResp.headers.get('content-length') ||
      (upstreamResp.status === 200 && stream.contentLength ? String(stream.contentLength) : '')
    if (cl) resHeaders['Content-Length'] = cl

    res.writeHead(upstreamResp.status, resHeaders)

    if (req.method === 'HEAD') {
      try { await upstreamResp.body?.cancel?.() } catch {}
      handle.cleanup()
      res.end()
      return
    }

    if (upstreamResp.body) {
      const nodeStream = Readable.fromWeb(upstreamResp.body)
      const onDisconnect = () => {
        nodeStream.destroy()
      }
      res.once('close', onDisconnect)
      nodeStream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain' })
        }
        if (!res.writableEnded) {
          res.end()
        }
      })
      nodeStream.on('end', () => {
        res.removeListener('close', onDisconnect)
        handle.cleanup()
      })
      nodeStream.on('close', () => {
        res.removeListener('close', onDisconnect)
        handle.cleanup()
      })
      nodeStream.pipe(res)
    } else {
      handle.cleanup()
      res.end()
    }
  } catch (err) {
    handle?.cleanup?.()
    if (clientAbortController.signal.aborted) {
      if (!res.writableEnded) res.end()
      return
    }
    if (!res.headersSent) {
      if (errorAsJson) {
        sendJson(res, 502, { error: 'Upstream audio error' })
      } else {
        res.writeHead(502, { 'Content-Type': 'text/plain' })
        res.end('Upstream audio error')
      }
    } else if (!res.writableEnded) {
      res.end()
    }
  }
}

function startServer(options = {}) {
  resetVisitorData()
  streamCache.clear()
  windowCache.clear()
  windowInflight.clear()
  const staticDir = path.resolve(options.staticDir || path.join(__dirname, '../frontend/dist'))
  const staticPrefix = staticDir.endsWith(path.sep) ? staticDir : `${staticDir}${path.sep}`
  const userDataDir = options.userDataDir || path.join(__dirname, 'userData')
  const version = options.version || '1.1.2'

  if (!fs.existsSync(userDataDir)) {
    try { fs.mkdirSync(userDataDir, { recursive: true }) } catch {}
  }

  const favoritesFile = path.join(userDataDir, 'favorites.json')
  const profileFile = path.join(userDataDir, 'profile.json')
  const lyricsCache = new Map()

  function getCachedLyrics(cacheKey) {
    const entry = lyricsCache.get(cacheKey)
    if (!entry) return null
    if (Date.now() >= entry.expiresAt) {
      lyricsCache.delete(cacheKey)
      return null
    }
    lyricsCache.delete(cacheKey)
    lyricsCache.set(cacheKey, entry)
    return entry.data.map((item) => (item && typeof item === 'object' ? { ...item } : item))
  }

  function setCachedLyrics(cacheKey, data, ttlMs) {
    const now = Date.now()
    if (lyricsCache.has(cacheKey)) {
      lyricsCache.delete(cacheKey)
    }
    if (lyricsCache.size >= MAX_LYRICS_CACHE_SIZE) {
      for (const [k, v] of lyricsCache.entries()) {
        if (now >= v.expiresAt) lyricsCache.delete(k)
      }
    }
    while (lyricsCache.size >= MAX_LYRICS_CACHE_SIZE) {
      const oldestKey = lyricsCache.keys().next().value
      if (oldestKey === undefined) break
      lyricsCache.delete(oldestKey)
    }
    const cloned = Array.isArray(data)
      ? data.map((item) => (item && typeof item === 'object' ? { ...item } : item))
      : []
    lyricsCache.set(cacheKey, { expiresAt: now + ttlMs, data: cloned })
  }

  const server = http.createServer(async (req, res) => {
    const corsAllowed = applyCorsHeaders(req, res)

    if (req.method === 'OPTIONS') {
      res.writeHead(corsAllowed ? 204 : 403)
      res.end()
      return
    }

    const parsedUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`)
    const pathname = parsedUrl.pathname

    // 1. /api/status
    if (pathname === '/api/status') {
      const addr = server.address()
      sendJson(res, 200, {
        ok: true,
        status: 'online',
        app: 'UpBeat',
        version,
        port: typeof addr === 'object' && addr ? addr.port : null,
        platform: process.platform,
        arch: process.arch,
        engine: 'upbeat-electron-microserver',
        capabilities: {
          audio: true,
          download: true,
          lyrics: true,
          innertube: true,
          favorites: true,
          profile: true,
          jam: true,
          curate: false
        }
      })
      return
    }

    // 2. /api/innertube (Strict endpoint allowlist proxy to music.youtube.com / youtube.com)
    if (pathname === '/api/innertube' && req.method === 'POST') {
      let cleanup = () => {}
      try {
        const payload = await readJsonBody(req, MAX_JSON_BODY_BYTES)
        const endpoint = String(payload?.endpoint || '').trim()
        const postBody = payload?.body ?? {}
        const service = String(payload?.service || 'music').trim()

        if (!ALLOWED_INNERTUBE_ENDPOINTS.has(endpoint)) {
          sendJson(res, 400, { error: 'Unsupported Innertube endpoint' })
          return
        }
        if (!ALLOWED_SERVICES.has(service)) {
          sendJson(res, 400, { error: 'Unsupported Innertube service' })
          return
        }
        if (!postBody || typeof postBody !== 'object' || Array.isArray(postBody)) {
          sendJson(res, 400, { error: 'Invalid Innertube request body' })
          return
        }

        const host = service === 'youtube' ? 'https://www.youtube.com' : 'https://music.youtube.com'
        const targetUrl = `${host}/youtubei/v1/${endpoint}?prettyPrint=false`

        const result = await fetchWithTimeout(
          targetUrl,
          {
            method: 'POST',
            headers: buildInnertubeHeaders(req, host, payload, postBody),
            body: JSON.stringify(postBody)
          },
          UPSTREAM_TIMEOUT_MS
        )
        cleanup = result.cleanup
        const data = await result.resp.text()
        res.writeHead(result.resp.status, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(data)
      } catch (err) {
        const code = err?.statusCode || 500
        sendJson(res, code, { error: err?.message || 'Innertube proxy error' })
      } finally {
        cleanup()
      }
      return
    }

    // 2b. /api/lyrics (LRCLIB /api/get duration-matched lookup + /api/search fallback with bounded TTL cache)
    if (pathname === '/api/lyrics' && req.method === 'GET') {
      const q = (parsedUrl.searchParams.get('q') || '').trim()
      const trackName = (parsedUrl.searchParams.get('track_name') || '').trim()
      const artistName = (parsedUrl.searchParams.get('artist_name') || '').trim()
      const rawDuration = Number(parsedUrl.searchParams.get('duration') || 0)
      const durInt = Number.isFinite(rawDuration) && rawDuration > 15 ? Math.round(rawDuration) : 0

      if (!q && !trackName && !artistName) {
        sendJson(res, 200, [])
        return
      }

      const cacheKey = JSON.stringify([q.toLowerCase(), trackName.toLowerCase(), artistName.toLowerCase(), durInt])
      const cached = getCachedLyrics(cacheKey)
      if (cached !== null) {
        sendJson(res, 200, cached)
        return
      }

      const lrclibHeaders = {
        'User-Agent': `UpBeat/${version} (https://upbeat.app)`
      }

      if (trackName && artistName) {
        const getParams = new URLSearchParams({
          track_name: trackName,
          artist_name: artistName
        })
        if (durInt > 15) {
          getParams.set('duration', String(durInt))
        }
        let getCleanup = () => {}
        try {
          const getResult = await fetchWithTimeout(
            `https://lrclib.net/api/get?${getParams.toString()}`,
            { method: 'GET', headers: lrclibHeaders },
            UPSTREAM_TIMEOUT_MS
          )
          getCleanup = getResult.cleanup
          if (getResult.resp.ok) {
            const getData = await getResult.resp.json()
            if (
              getData &&
              typeof getData === 'object' &&
              !Array.isArray(getData) &&
              (getData.syncedLyrics || getData.plainLyrics)
            ) {
              const wrapped = [getData]
              setCachedLyrics(cacheKey, wrapped, LYRICS_CACHE_HIT_TTL_MS)
              sendJson(res, 200, wrapped)
              return
            }
          }
        } catch {} finally {
          getCleanup()
        }
      }

      const searchParams = new URLSearchParams()
      if (q) searchParams.set('q', q)
      if (trackName) searchParams.set('track_name', trackName)
      if (artistName) searchParams.set('artist_name', artistName)

      let cleanup = () => {}
      try {
        const result = await fetchWithTimeout(
          `https://lrclib.net/api/search?${searchParams.toString()}`,
          {
            method: 'GET',
            headers: lrclibHeaders
          },
          UPSTREAM_TIMEOUT_MS
        )
        cleanup = result.cleanup
        if (result.resp.ok) {
          const lyricsData = await result.resp.json()
          const normalized = Array.isArray(lyricsData) ? lyricsData : []
          setCachedLyrics(
            cacheKey,
            normalized,
            normalized.length > 0 ? LYRICS_CACHE_HIT_TTL_MS : LYRICS_CACHE_MISS_TTL_MS
          )
          sendJson(res, 200, normalized)
          return
        }
        if (result.resp.status === 404) {
          setCachedLyrics(cacheKey, [], LYRICS_CACHE_MISS_TTL_MS)
        }
      } catch {} finally {
        cleanup()
      }
      sendJson(res, 200, [])
      return
    }

    // 3. /api/audio-info/:id or /api/audio-info?id=...
    if (pathname === '/api/audio-info' || pathname.startsWith('/api/audio-info/')) {
      let videoId = parsedUrl.searchParams.get('id') || parsedUrl.searchParams.get('video_id') || ''
      if (!videoId) {
        const parts = pathname.split('/').filter(Boolean)
        if (parts.length >= 3) videoId = parts[2]
      }
      videoId = String(videoId).trim()

      if (!VIDEO_ID_REGEX.test(videoId)) {
        sendJson(res, 400, { error: 'Missing or invalid video ID' })
        return
      }

      const bypassCache = shouldBypassStreamCache(parsedUrl.searchParams)
      const title = (parsedUrl.searchParams.get('title') || '').trim()
      const artist = (parsedUrl.searchParams.get('artist') || '').trim()
      const expectedDuration =
        Number(parsedUrl.searchParams.get('expected_duration') || parsedUrl.searchParams.get('duration') || 0) ||
        0

      const stream = await resolveStreamUrl(videoId, {
        bypassCache,
        title,
        artist,
        expectedDuration
      })
      if (stream) {
        const fwdParams = new URLSearchParams()
        for (const key of ['title', 'artist', 'expected_duration']) {
          const val = parsedUrl.searchParams.get(key)
          if (val) fwdParams.set(key, val)
        }
        const qs = fwdParams.toString() ? `?${fwdParams.toString()}` : ''
        sendJson(res, 200, {
          ok: true,
          video_id: videoId,
          duration: stream.duration,
          mimeType: stream.mimeType,
          contentLength: stream.contentLength,
          url: `/api/audio/${videoId}${qs}`
        })
      } else {
        sendJson(res, 404, { error: 'Audio stream unavailable' })
      }
      return
    }

    // 4. /api/audio/:id or /api/audio?id=... (GET/HEAD audio stream proxy with Range, ?retry=1 & 403 invalidation)
    if (
      (pathname === '/api/audio' || pathname.startsWith('/api/audio/')) &&
      (req.method === 'GET' || req.method === 'HEAD')
    ) {
      let videoId = parsedUrl.searchParams.get('id') || parsedUrl.searchParams.get('video_id') || ''
      if (!videoId && pathname.startsWith('/api/audio/')) {
        videoId = pathname.slice('/api/audio/'.length)
      }
      videoId = String(videoId).trim()
      if (!VIDEO_ID_REGEX.test(videoId)) {
        res.writeHead(400, { 'Content-Type': 'text/plain' })
        res.end('Invalid video ID')
        return
      }

      const bypassCache = shouldBypassStreamCache(parsedUrl.searchParams)
      const title = (parsedUrl.searchParams.get('title') || '').trim()
      const artist = (parsedUrl.searchParams.get('artist') || '').trim()
      const expectedDuration =
        Number(parsedUrl.searchParams.get('expected_duration') || parsedUrl.searchParams.get('duration') || 0) ||
        0

      await proxyUpstreamMedia({
        videoId,
        req,
        res,
        rangeHeader: req.headers.range || null,
        bypassCache,
        title,
        artist,
        expectedDuration
      })
      return
    }

    // 4b. /api/download/:id (GET/HEAD direct .m4a attachment parity route)
    if (pathname.startsWith('/api/download/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const videoId = pathname.slice('/api/download/'.length).trim()
      if (!VIDEO_ID_REGEX.test(videoId)) {
        sendJson(res, 400, { error: 'Invalid video ID' })
        return
      }

      const rawTitle = (parsedUrl.searchParams.get('title') || '').trim()
      const artist = (parsedUrl.searchParams.get('artist') || '').trim()
      const expectedDuration =
        Number(parsedUrl.searchParams.get('expected_duration') || parsedUrl.searchParams.get('duration') || 0) ||
        0
      const bypassCache = shouldBypassStreamCache(parsedUrl.searchParams)
      const filename = sanitizeDownloadFilename(rawTitle || 'Track', artist)

      await proxyUpstreamMedia({
        videoId,
        req,
        res,
        rangeHeader: req.headers.range || null,
        bypassCache,
        title: rawTitle,
        artist,
        expectedDuration,
        extraHeaders: {
          'Content-Disposition': makeContentDisposition(filename),
          'Cache-Control': 'public, max-age=3600'
        },
        errorAsJson: true
      })
      return
    }

    // 5. /api/favorites
    if (pathname === '/api/favorites') {
      if (req.method === 'GET') {
        let data = '[]'
        try {
          if (fs.existsSync(favoritesFile)) data = fs.readFileSync(favoritesFile, 'utf8')
        } catch {}
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(data || '[]')
        return
      }
      if (req.method === 'POST') {
        try {
          const parsed = await readJsonBody(req, MAX_JSON_BODY_BYTES)
          const valid =
            Array.isArray(parsed) ||
            (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.favorites))
          if (!valid) {
            sendJson(res, 400, { error: 'Favorites payload must be a JSON array or { favorites: [] }' })
            return
          }
          writeJsonAtomic(favoritesFile, parsed)
          sendJson(res, 200, { ok: true })
        } catch (err) {
          sendJson(res, err?.statusCode || 500, { error: err?.message || 'Failed to save favorites' })
        }
        return
      }
    }

    // 6. /api/profile
    if (pathname === '/api/profile') {
      if (req.method === 'GET') {
        let data = '{}'
        try {
          if (fs.existsSync(profileFile)) data = fs.readFileSync(profileFile, 'utf8')
        } catch {}
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(data || '{}')
        return
      }
      if (req.method === 'POST') {
        try {
          const parsed = await readJsonBody(req, MAX_JSON_BODY_BYTES)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            sendJson(res, 400, { error: 'Profile payload must be a JSON object' })
            return
          }
          writeJsonAtomic(profileFile, parsed)
          sendJson(res, 200, { ok: true })
        } catch (err) {
          sendJson(res, err?.statusCode || 500, { error: err?.message || 'Failed to save profile' })
        }
        return
      }
    }

    // 6b. /api/jam/social/send & /api/jam/social/poll & /api/social & /api/jam/room/*
    if (pathname === '/api/jam/social/send' && req.method === 'POST') {
      try {
        const payload = await readJsonBody(req, MAX_JSON_BODY_BYTES)
        const nowMs = Date.now()
        const target = String(payload.targetFriendCode || '').trim().toUpperCase()
        if (target) {
          const pkt = { ...(payload.packet || {}), _serverTs: nowMs }
          if (pkt.from && pkt.from.friendCode) {
            const sCode = String(pkt.from.friendCode).trim().toUpperCase()
            socialPresence.set(sCode, { ...pkt.from, lastSeen: nowMs })
            boundMapSize(socialPresence)
          }
          const box = socialMailbox.get(target) || []
          const cutoff = nowMs - 12 * 3600 * 1000
          const filtered = box.filter((m) => (m._serverTs || 0) > cutoff)
          if (!pkt._packetId || !filtered.some((m) => m._packetId === pkt._packetId)) {
            filtered.push(pkt)
            if (filtered.length > 150) filtered.splice(0, filtered.length - 150)
          }
          socialMailbox.set(target, filtered)
          boundMapSize(socialMailbox)
        }
        sendJson(res, 200, { ok: true, serverTs: nowMs })
      } catch (err) {
        sendJson(res, err?.statusCode === 413 ? 413 : 200, { ok: false, error: err?.message })
      }
      return
    }

    if (pathname === '/api/jam/social/poll' && req.method === 'POST') {
      try {
        const payload = await readJsonBody(req, MAX_JSON_BODY_BYTES)
        const nowMs = Date.now()
        const myCode = String(payload.friendCode || '').trim().toUpperCase()
        if (myCode && payload.summary && typeof payload.summary === 'object') {
          socialPresence.set(myCode, { ...payload.summary, friendCode: myCode, lastSeen: nowMs })
          boundMapSize(socialPresence)
        }
        const sinceTs = Number(payload.since || 0)
        const box = socialMailbox.get(myCode) || []
        const packets = box.filter((m) => (m._serverTs || 0) > sinceTs)
        const presenceList = []
        for (const fc of payload.friendCodes || []) {
          const cleanFc = String(fc || '').trim().toUpperCase()
          const pres = socialPresence.get(cleanFc)
          if (pres && nowMs - (pres.lastSeen || 0) < 45000) {
            presenceList.push({ ...pres, online: true })
          }
        }
        sendJson(res, 200, {
          ok: true,
          serverTs: nowMs,
          inbox: packets,
          packets,
          friends: presenceList,
          presence: presenceList
        })
      } catch (err) {
        sendJson(res, err?.statusCode === 413 ? 413 : 200, {
          ok: false,
          inbox: [],
          packets: [],
          friends: [],
          presence: []
        })
      }
      return
    }

    if (pathname === '/api/social' && req.method === 'GET') {
      const nowMs = Date.now()
      const myCode = String(parsedUrl.searchParams.get('id') || parsedUrl.searchParams.get('friendCode') || '')
        .trim()
        .toUpperCase()
      const sinceTs = Number(parsedUrl.searchParams.get('since') || 0)
      if (myCode && socialPresence.has(myCode)) {
        const cur = socialPresence.get(myCode)
        socialPresence.set(myCode, { ...cur, lastSeen: nowMs })
      }
      const box = socialMailbox.get(myCode) || []
      const cutoff = nowMs - 15 * 60 * 1000
      const validBox = box.filter((m) => (m._serverTs || 0) > cutoff)
      if (myCode) {
        socialMailbox.set(myCode, validBox)
        boundMapSize(socialMailbox)
      }
      const packets = validBox.filter((m) => (m._serverTs || 0) > sinceTs)

      const friendsParam = String(parsedUrl.searchParams.get('friends') || '')
      const friendCodes = friendsParam.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
      const presenceList = []
      for (const fc of friendCodes) {
        const pres = socialPresence.get(fc)
        if (pres && nowMs - (pres.lastSeen || 0) < 45000) {
          presenceList.push({ ...pres, friendCode: fc, online: true })
        }
      }
      sendJson(res, 200, {
        ok: true,
        serverTs: nowMs,
        inbox: packets,
        packets,
        friends: presenceList,
        presence: presenceList
      })
      return
    }

    if (pathname === '/api/social' && req.method === 'POST') {
      try {
        const payload = await readJsonBody(req, MAX_JSON_BODY_BYTES)
        const nowMs = Date.now()
        const action = payload.action || (payload.toId || payload.targetFriendCode ? 'push' : 'poll')
        if (action === 'push') {
          const target = String(payload.toId || payload.targetFriendCode || '').trim().toUpperCase()
          const pkt = { ...(payload.packet || {}), _serverTs: nowMs }
          if (pkt.from && pkt.from.friendCode) {
            const sCode = String(pkt.from.friendCode).trim().toUpperCase()
            socialPresence.set(sCode, { ...pkt.from, friendCode: sCode, lastSeen: nowMs })
            boundMapSize(socialPresence)
          }
          if (target) {
            const box = socialMailbox.get(target) || []
            const cutoff = nowMs - 15 * 60 * 1000
            const filtered = box.filter((m) => (m._serverTs || 0) > cutoff)
            const dedupId = pkt.msgId || pkt._packetId
            if (!dedupId || !filtered.some((m) => (m.msgId || m._packetId) === dedupId)) {
              filtered.push(pkt)
              if (filtered.length > 150) filtered.splice(0, filtered.length - 150)
            }
            socialMailbox.set(target, filtered)
            boundMapSize(socialMailbox)
          }
          sendJson(res, 200, { ok: true, serverTs: nowMs })
          return
        }
        const myCode = String(payload.id || payload.friendCode || '').trim().toUpperCase()
        const summary = payload.summary || payload.profile
        if (myCode && summary && typeof summary === 'object') {
          socialPresence.set(myCode, { ...summary, friendCode: myCode, lastSeen: nowMs })
          boundMapSize(socialPresence)
        }
        const sinceTs = Number(payload.since || 0)
        const box = socialMailbox.get(myCode) || []
        const packets = box.filter((m) => (m._serverTs || 0) > sinceTs)
        const presenceList = []
        for (const fc of payload.friends || payload.friendCodes || []) {
          const cleanFc = String(fc || '').trim().toUpperCase()
          const pres = socialPresence.get(cleanFc)
          if (pres && nowMs - (pres.lastSeen || 0) < 45000) {
            presenceList.push({ ...pres, friendCode: cleanFc, online: true })
          }
        }
        sendJson(res, 200, {
          ok: true,
          serverTs: nowMs,
          inbox: packets,
          packets,
          friends: presenceList,
          presence: presenceList
        })
      } catch (err) {
        sendJson(res, err?.statusCode === 413 ? 413 : 200, { ok: false, error: err?.message })
      }
      return
    }

    if (pathname === '/api/jam/room/send' && req.method === 'POST') {
      try {
        const payload = await readJsonBody(req, MAX_JSON_BODY_BYTES)
        const nowMs = Date.now()
        const room = String(payload.roomCode || '').trim().toUpperCase()
        if (room) {
          const pkt = { ...(payload.packet || {}), _serverTs: nowMs }
          const events = jamRooms.get(room) || []
          const cutoff = nowMs - 2 * 3600 * 1000
          const filtered = events.filter((e) => (e._serverTs || 0) > cutoff)
          if (!pkt._packetId || !filtered.some((e) => e._packetId === pkt._packetId)) {
            filtered.push(pkt)
            if (filtered.length > 200) filtered.splice(0, filtered.length - 200)
          }
          jamRooms.set(room, filtered)
          boundMapSize(jamRooms)
        }
        sendJson(res, 200, { ok: true, serverTs: nowMs })
      } catch (err) {
        sendJson(res, err?.statusCode === 413 ? 413 : 200, { ok: false, error: err?.message })
      }
      return
    }

    if (pathname === '/api/jam/room/poll' && req.method === 'GET') {
      const nowMs = Date.now()
      const room = String(parsedUrl.searchParams.get('roomCode') || '').trim().toUpperCase()
      const sinceTs = Number(parsedUrl.searchParams.get('since') || 0)
      const events = (jamRooms.get(room) || []).filter((e) => (e._serverTs || 0) > sinceTs)
      sendJson(res, 200, { ok: true, serverTs: nowMs, events, packets: events })
      return
    }

    // 7. Unknown /api/* routes MUST return 404 JSON rather than SPA index.html
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: 'API route not found', path: pathname })
      return
    }

    // 8. Static File Serving from staticDir (frontend/dist)
    if (req.method === 'GET' || req.method === 'HEAD') {
      let relativePath
      try {
        relativePath = decodeURIComponent(pathname).replace(/^\/+/, '')
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain' })
        res.end('Bad Request')
        return
      }
      if (!relativePath) relativePath = 'index.html'

      let filePath = path.resolve(staticDir, relativePath)

      // Strictly enforce staticDir boundary (prevent prefix & directory traversal)
      if (filePath !== staticDir && !filePath.startsWith(staticPrefix)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' })
        res.end('Forbidden')
        return
      }

      fs.stat(filePath, (err, stats) => {
        if (err || !stats.isFile()) {
          // SPA fallback: serve index.html for non-API navigation routes
          filePath = path.join(staticDir, 'index.html')
        }

        const ext = path.extname(filePath).toLowerCase()
        const mimeType = MIME_TYPES[ext] || 'application/octet-stream'

        res.writeHead(200, {
          'Content-Type': mimeType,
          'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable'
        })

        if (req.method === 'HEAD') {
          res.end()
          return
        }

        const readStream = fs.createReadStream(filePath)
        readStream.on('error', () => {
          if (!res.writableEnded) res.end()
        })
        readStream.pipe(res)
      })
      return
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('Not Found')
  })

  return new Promise((resolve, reject) => {
    const basePort = Number(options.preferredPort) || DEFAULT_PORT
    const portCandidates =
      Array.isArray(options.portCandidates) && options.portCandidates.length > 0
        ? options.portCandidates
        : Array.from({ length: PORT_FALLBACK_COUNT }, (_, idx) => basePort + idx)

    let attemptIdx = 0

    const tryNextPort = () => {
      if (attemptIdx >= portCandidates.length) {
        reject(
          new Error(
            `Unable to bind UpBeat desktop microserver on deterministic ports: ${portCandidates.join(', ')}`
          )
        )
        return
      }

      const port = portCandidates[attemptIdx++]
      const onError = (err) => {
        server.removeListener('listening', onListening)
        if (err?.code === 'EADDRINUSE') {
          if (attemptIdx < portCandidates.length) {
            console.warn(
              `[UpBeat Desktop Server] Port ${port} in use, trying next deterministic port ${portCandidates[attemptIdx]}...`
            )
          }
          tryNextPort()
        } else {
          reject(err)
        }
      }
      const onListening = () => {
        server.removeListener('error', onError)
        const actualPort = server.address().port
        console.log(`[UpBeat Desktop Server] Running on http://127.0.0.1:${actualPort}`)
        resolve({ server, port: actualPort, url: `http://127.0.0.1:${actualPort}` })
      }

      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, '127.0.0.1')
    }

    tryNextPort()
  })
}

module.exports = {
  startServer,
  resolveStreamUrl,
  DEFAULT_PORT,
  ALLOWED_INNERTUBE_ENDPOINTS,
  isAllowedCorsOrigin,
  MAX_LYRICS_CACHE_SIZE,
  LYRICS_CACHE_HIT_TTL_MS,
  LYRICS_CACHE_MISS_TTL_MS
}
