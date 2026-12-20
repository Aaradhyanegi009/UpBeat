/**
 * Audio stream resolution across Mac backend proxy, VISIONOS/visitorData Innertube, and JioSaavn fallback.
 */
import { apiUrl, callInnertube, getApiBase, getNativeLocalAudioBase, hasBackend, isNativeApp, nativeHttpRequest } from "./platformConfig.js"
import { parseYtmSongs, ytmSearchRaw } from "./innertubeClient.js"

/** Parse "m:ss", "h:mm:ss", or numeric seconds into whole seconds. */
export function parseDurationText(str) {
  if (!str) return 0
  if (typeof str === "number" && isFinite(str) && str > 0) return Math.round(str)
  if (typeof str !== "string" || str === "--:--") return 0
  const clean = str.trim()
  if (/^\d+$/.test(clean)) return parseInt(clean, 10)
  const parts = clean.split(":").map(Number)
  if (parts.some((n) => isNaN(n))) return 0
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  return 0
}

// ---------------------------------------------------------------------------
// Direct audio stream resolution (VISIONOS + visitorData primary, ANDROID/IOS + JioSaavn fallbacks)
// ---------------------------------------------------------------------------

const VISIONOS_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'

const ANDROID_UA =
  'com.google.android.youtube/20.10.38 (Linux; U; Android 14; en_US; Pixel 8 Build/UQ1A.240205.004) gzip'

const IOS_UA =
  'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X; US)'

const VISIONOS_PLAYER_CLIENT = {
  clientName: 'VISIONOS',
  clientVersion: '1.02',
  deviceMake: 'Apple',
  deviceModel: 'RealityDevice17,1',
  userAgent: VISIONOS_UA,
  osName: 'visionOS',
  osVersion: '26.5.23O471',
  hl: 'en',
  gl: 'US'
}

const ANDROID_VR_PLAYER_CLIENT = {
  clientName: 'ANDROID_VR',
  clientVersion: '1.60.19',
  osName: 'Android',
  osVersion: '14',
  androidSdkVersion: 34,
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

const streamCache = new Map()
const STREAM_CACHE_TTL_MS = 25 * 60 * 1000
const VISITOR_DATA_TTL_MS = 25 * 60 * 1000
const prewarmedSet = new Set()
const prewarmedInFlight = new Map()
const sourceInFlight = new Map()
const standaloneInFlight = new Map()
const streamEpoch = new Map()
let cachedVisitorData = ''
let cachedVisitorExpiresAt = 0

function computeEntryExpiresAt(url, now = Date.now()) {
  const maxExp = now + STREAM_CACHE_TTL_MS
  if (!url || typeof url !== 'string') return maxExp
  try {
    const exp = Number(new URL(url, 'https://upbeat.local').searchParams.get('expire') || 0)
    if (exp > 0) {
      return Math.min(maxExp, exp * 1000 - 60000)
    }
  } catch {}
  return maxExp
}

function setCachedStreamEntry(videoId, entry) {
  if (!videoId || !entry?.url) return
  const ts = Number(entry.ts || Date.now())
  const expiresAt = entry.expiresAt || computeEntryExpiresAt(entry.url, ts)
  if (expiresAt <= Date.now()) return
  streamCache.set(videoId, { ...entry, ts, expiresAt })
  if (streamCache.size > 150) {
    const oldest = streamCache.keys().next().value
    if (oldest) streamCache.delete(oldest)
  }
}

/** Returns a non-expired cached audio source entry from memory, or null. */
export function getCachedAudioSource(videoId) {
  if (!videoId || typeof videoId !== 'string') return null
  const cached = streamCache.get(videoId)
  if (!cached) return null
  const expiresAt = cached.expiresAt || (cached.ts + STREAM_CACHE_TTL_MS)
  if (Date.now() >= expiresAt) {
    streamCache.delete(videoId)
    prewarmedSet.delete(videoId)
    return null
  }
  return cached
}

/** Clears cached stream URL, visitor/in-flight state for a videoId (e.g. after 403/premature EOF). */
export function invalidateCachedAudioSource(videoId, options = {}) {
  if (options?.clearVisitorData) {
    cachedVisitorData = ''
    cachedVisitorExpiresAt = 0
  }
  if (!videoId || typeof videoId !== 'string') return
  streamEpoch.set(videoId, (streamEpoch.get(videoId) || 0) + 1)
  streamCache.delete(videoId)
  prewarmedSet.delete(videoId)
  prewarmedInFlight.delete(videoId)
  sourceInFlight.delete(videoId)
  standaloneInFlight.delete(videoId)
}

async function getVisitorData(forceRefresh = false) {
  const now = Date.now()
  if (!forceRefresh && cachedVisitorData && now < cachedVisitorExpiresAt) {
    return cachedVisitorData
  }

  let token = ''
  try {
    const resp = await callInnertube(
      'visitor_id',
      { context: { client: VISIONOS_PLAYER_CLIENT } },
      'youtube',
      {
        Origin: 'https://www.youtube.com',
        'User-Agent': VISIONOS_UA,
        'X-Youtube-Client-Name': '101',
        'X-Youtube-Client-Version': '1.02'
      }
    )
    if (resp?.ok) {
      const data = await resp.json()
      const cand = data?.responseContext?.visitorData
      if (typeof cand === 'string' && cand.length > 8) {
        token = cand
      }
    }
  } catch {}

  if (!token && isNativeApp()) {
    try {
      const sw = await nativeHttpRequest('https://www.youtube.com/sw.js_data', {
        method: 'GET',
        headers: { 'User-Agent': VISIONOS_UA },
        timeoutMs: 4500,
        responseType: 'text'
      })
      if (sw?.ok) {
        const txt = await sw.text()
        const m = String(txt || '').match(/Cgt[a-zA-Z0-9_-]{10,}/)
        if (m) token = m[0]
      }
    } catch {}
  }

  if (token) {
    cachedVisitorData = token
    cachedVisitorExpiresAt = Date.now() + VISITOR_DATA_TTL_MS
  } else if (forceRefresh) {
    cachedVisitorData = ''
    cachedVisitorExpiresAt = 0
  }
  return token
}

function pickCandidateAudioFormats(streamingData = {}) {
  const progressive = (streamingData?.formats || []).filter((f) => f?.url)
  const prog18 = progressive.filter((f) => f.itag === 18)
  const progOther = progressive.filter((f) => f.itag !== 18)

  const adaptiveM4a = (streamingData?.adaptiveFormats || [])
    .filter((f) => f?.url && (f.mimeType || '').includes('audio/mp4'))
    .sort((a, b) => {
      // Deprioritize HE-AAC (mp4a.40.5 / itag 139 / itag 599) to avoid SBR 2x duration & low quality
      const aIsHe = (a.mimeType || '').includes('mp4a.40.5') || a.itag === 139 || a.itag === 599
      const bIsHe = (b.mimeType || '').includes('mp4a.40.5') || b.itag === 139 || b.itag === 599
      if (aIsHe !== bIsHe) return aIsHe ? 1 : -1
      if ((a.itag === 140) !== (b.itag === 140)) return a.itag === 140 ? -1 : 1
      const aIsAacLc = a.itag === 140 || (a.mimeType || '').includes('mp4a.40.2')
      const bIsAacLc = b.itag === 140 || (b.mimeType || '').includes('mp4a.40.2')
      if (aIsAacLc !== bIsAacLc) return aIsAacLc ? -1 : 1
      return Number(b.bitrate || 0) - Number(a.bitrate || 0)
    })

  return [...adaptiveM4a, ...prog18, ...progOther]
}

async function probeStreamUrlNative(url, ua) {
  const hasNativeCapHttp =
    isNativeApp() &&
    typeof window !== 'undefined' &&
    typeof window.Capacitor?.Plugins?.CapacitorHttp?.request === 'function'
  if (!hasNativeCapHttp) return true
  try {
    const res = await nativeHttpRequest(url, {
      method: 'GET',
      headers: { 'User-Agent': ua, Range: 'bytes=0-0' },
      timeoutMs: 3500,
      responseType: 'text'
    })
    if (res.status !== 200 && res.status !== 206) return false

    const contentRange = res.headers?.get?.('content-range') || ''
    const totalMatch = String(contentRange).match(/(\d+)$/)
    const total = totalMatch ? Number(totalMatch[1]) : 0

    if (res.status === 206 && total > 2048) {
      const ranges = []
      if (total > 1048576) {
        ranges.push('bytes=1048576-1048576')
      }
      ranges.push(`bytes=${Math.max(0, total - 1024)}-${total - 1}`)

      const probeAll = Promise.all(
        ranges.map((range) =>
          nativeHttpRequest(url, {
            method: 'GET',
            headers: { 'User-Agent': ua, Range: range },
            timeoutMs: 4000,
            responseType: 'text'
          })
            .then((r) => r.status === 200 || r.status === 206)
            .catch(() => false)
        )
      )
      let capTimerId = null
      try {
        const results = await Promise.race([
          probeAll,
          new Promise((resolve) => {
            capTimerId = setTimeout(() => resolve(ranges.map(() => false)), 4000)
          })
        ])
        if (!results.every(Boolean)) return false
      } finally {
        if (capTimerId) clearTimeout(capTimerId)
      }
    }

    return true
  } catch {
    return false
  }
}

async function resolveFromPlayerClients(videoId) {
  let metaTitle = ''
  let metaArtist = ''

  const specs = [
    { name: 'VISIONOS', client: VISIONOS_PLAYER_CLIENT, ua: VISIONOS_UA },
    { name: 'ANDROID_VR', client: ANDROID_VR_PLAYER_CLIENT, ua: ANDROID_UA },
    { name: 'ANDROID', client: ANDROID_PLAYER_CLIENT, ua: ANDROID_UA },
    { name: 'IOS', client: IOS_PLAYER_CLIENT, ua: IOS_UA }
  ]

  for (const spec of specs) {
    const maxTries = spec.name === 'VISIONOS' ? 2 : 1
    for (let attempt = 0; attempt < maxTries; attempt++) {
      try {
        const extraHeaders = { 'User-Agent': spec.ua }
        if (spec.name === 'VISIONOS') {
          const visitorData = await getVisitorData(attempt === 1)
          extraHeaders.Origin = 'https://www.youtube.com'
          extraHeaders['X-Youtube-Client-Name'] = '101'
          extraHeaders['X-Youtube-Client-Version'] = '1.02'
          if (visitorData) extraHeaders['X-Goog-Visitor-Id'] = visitorData
        }

        const resp = await callInnertube(
          'player',
          {
            context: { client: spec.client },
            videoId,
            contentCheckOk: true,
            racyCheckOk: true
          },
          'youtube',
          extraHeaders
        )
        if (!resp?.ok) break
        const data = await resp.json()
        if (data?.videoDetails?.title && !metaTitle) metaTitle = data.videoDetails.title
        if (data?.videoDetails?.author && !metaArtist) metaArtist = data.videoDetails.author

        const playStatus = data?.playabilityStatus?.status
        if (playStatus !== 'OK') {
          if (spec.name === 'VISIONOS' && attempt === 0 && playStatus === 'LOGIN_REQUIRED') {
            continue
          }
          break
        }

        const candidates = pickCandidateAudioFormats(data?.streamingData || {})
        for (const cand of candidates) {
          const playable = await probeStreamUrlNative(cand.url, spec.ua)
          if (!playable) continue
          const duration =
            Number(data?.videoDetails?.lengthSeconds || 0) ||
            Math.round(Number(cand.approxDurationMs || 0) / 1000) ||
            0
          return {
            entry: { url: cand.url, duration, video_id: videoId, ts: Date.now() },
            title: metaTitle,
            artist: metaArtist
          }
        }
        break
      } catch {
        break
      }
    }
  }
  return { entry: null, title: metaTitle, artist: metaArtist }
}

async function resolveJioSaavnFallback(query, expectedDuration = 0, originalVid = '') {
  const cleanQ = String(query || '').trim()
  if (!cleanQ) return null
  try {
    const resp = await nativeHttpRequest(
      `https://saavn.sumit.co/api/search/songs?query=${encodeURIComponent(cleanQ)}&limit=5`,
      { method: 'GET', timeoutMs: 4500 }
    )
    if (!resp?.ok) return null
    const json = await resp.json()
    const results = json?.data?.results
    if (!Array.isArray(results) || !results.length) return null

    const cleanWords = cleanQ
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2 && !['official', 'audio', 'video', 'lyrics', 'song'].includes(w))

    for (const s of results) {
      const sName = String(s?.name || '').toLowerCase()
      const sArtists = (s?.artists?.primary || []).map((a) => a?.name || '').join(' ').toLowerCase()
      const combined = `${sName} ${sArtists}`
      if (cleanWords.length && !cleanWords.slice(0, 2).every((w) => combined.includes(w))) {
        continue
      }
      const sDur = Number(s?.duration || 0)
      if (expectedDuration > 45 && sDur > 0 && Math.abs(sDur - expectedDuration) > Math.max(45, expectedDuration * 0.35)) {
        continue
      }
      const dl = Array.isArray(s?.downloadUrl) ? s.downloadUrl : []
      const bestUrl = dl.length ? dl[dl.length - 1]?.url : null
      if (bestUrl && typeof bestUrl === 'string' && /^https?:\/\//i.test(bestUrl)) {
        return { url: bestUrl, duration: sDur || expectedDuration || 0, video_id: originalVid, ts: Date.now() }
      }
    }
  } catch {}
  return null
}

function getAudioBackendApiBase() {
  if (hasBackend()) return getApiBase()
  const nativeBase = getNativeLocalAudioBase()
  return nativeBase ? `${nativeBase}/api` : ''
}

/** Returns { url, duration, video_id } for a video id (works in the APK without the Mac). */
export async function resolveStandaloneAudio(videoId, track = null, options = {}) {
  if (!videoId) return null
  const bypassCache = Boolean(options?.bypassCache)
  if (!bypassCache) {
    const cached = getCachedAudioSource(videoId)
    if (cached && (Boolean(getAudioBackendApiBase()) || !String(cached.url || '').includes('/api/audio/'))) {
      return cached
    }
    if (standaloneInFlight.has(videoId)) {
      return standaloneInFlight.get(videoId)
    }
  } else {
    invalidateCachedAudioSource(videoId)
  }
  const startEpoch = streamEpoch.get(videoId) || 0

  const run = (async () => {
    let lastTitle = (track?.title || '').trim()
    let lastArtist = (track?.artist || '').trim()
    const expDur = parseDurationText(track?.duration_text) || Number(track?.duration || 0)

    const primary = await resolveFromPlayerClients(videoId)
    if (primary.title && !lastTitle) lastTitle = primary.title
    if (primary.artist && !lastArtist) lastArtist = primary.artist
    if (primary.entry?.url) {
      if ((streamEpoch.get(videoId) || 0) === startEpoch) {
        setCachedStreamEntry(videoId, primary.entry)
      }
      return primary.entry
    }

    // Automatic recovery for restricted songs (age-restricted / login-required / kids):
    // 1. Resolve an unblocked official alternative on YouTube Music
    const query = `${lastTitle} ${lastArtist}`.trim()
    if (query) {
      try {
        const searchRes = await ytmSearchRaw(query, true)
        const candidateSongs = parseYtmSongs(searchRes)
        for (const cand of candidateSongs) {
          if (!cand?.video_id || cand.video_id === videoId) continue
          const alt = await resolveFromPlayerClients(cand.video_id)
          if (alt.entry?.url) {
            const altEntry = { ...alt.entry, video_id: cand.video_id }
            if ((streamEpoch.get(videoId) || 0) === startEpoch) {
              setCachedStreamEntry(videoId, altEntry)
            }
            setCachedStreamEntry(cand.video_id, altEntry)
            return altEntry
          }
        }
      } catch {}

      // 2. Last-resort direct 320kbps AAC fallback (JioSaavn)
      const saavnEntry = await resolveJioSaavnFallback(query, expDur, videoId)
      if (saavnEntry?.url) {
        if ((streamEpoch.get(videoId) || 0) === startEpoch) {
          setCachedStreamEntry(videoId, saavnEntry)
        }
        return saavnEntry
      }
    }

    return null
  })()

  if (!bypassCache) {
    standaloneInFlight.set(videoId, run)
  }
  try {
    return await run
  } finally {
    if (standaloneInFlight.get(videoId) === run) {
      standaloneInFlight.delete(videoId)
    }
  }
}

/**
 * Pre-warms the full audio source in the background before playback transitions.
 * Accepts either a videoId string or a track object `{ video_id, title, artist, duration_text }`.
 */
export function prewarmTrack(trackOrVideoId) {
  const isTrackObj = Boolean(trackOrVideoId && typeof trackOrVideoId === 'object')
  const trackObj = isTrackObj ? trackOrVideoId : null
  const videoId = isTrackObj ? trackOrVideoId.video_id : trackOrVideoId
  if (!videoId || typeof videoId !== 'string' || videoId.length !== 11) {
    return Promise.resolve(null)
  }

  const cached = getCachedAudioSource(videoId)
  if (cached) return Promise.resolve(cached)

  if (prewarmedInFlight.has(videoId)) {
    return prewarmedInFlight.get(videoId)
  }

  if (prewarmedSet.has(videoId)) {
    return Promise.resolve(null)
  }

  const promise = (async () => {
    try {
      const entry = await getAudioSource(videoId, trackObj)
      if (entry?.url) {
        prewarmedSet.add(videoId)
        if (prewarmedSet.size > 100) {
          const first = prewarmedSet.values().next().value
          prewarmedSet.delete(first)
        }
      }
      return entry || null
    } catch {
      return null
    } finally {
      prewarmedInFlight.delete(videoId)
    }
  })()

  prewarmedInFlight.set(videoId, promise)
  return promise
}

/** Audio source for the player: Mac/Edge backend proxy when available, otherwise direct standalone stream. */
export async function getAudioSource(videoId, track = null, options = {}) {
  if (!videoId) return null
  const bypassCache = Boolean(options?.bypassCache)

  if (!bypassCache) {
    // 1. Memory cache hit (< 1ms)
    const cached = getCachedAudioSource(videoId)
    if (cached) {
      return cached
    }
    if (sourceInFlight.has(videoId)) {
      return sourceInFlight.get(videoId)
    }
  } else {
    invalidateCachedAudioSource(videoId)
  }
  const startEpoch = streamEpoch.get(videoId) || 0

  const run = (async () => {
    // 2. Mac/Edge backend or native local audio proxy configured:
    const audioApiBase = getAudioBackendApiBase()
    if (audioApiBase) {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
      const timeoutMs = audioApiBase.startsWith('http://127.0.0.1:') ? 15000 : 9000
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
      try {
        const qParams = new URLSearchParams()
        if (track?.title) qParams.set('title', track.title)
        if (track?.artist) qParams.set('artist', track.artist)
        const expDur = parseDurationText(track?.duration_text) || Number(track?.duration || 0)
        if (expDur > 0) qParams.set('expected_duration', String(expDur))
        if (bypassCache) qParams.set('retry', '1')
        const qs = qParams.toString() ? `?${qParams.toString()}` : ''

        const resp = await fetch(
          `${audioApiBase}/audio-info/${videoId}${qs}`,
          controller ? { signal: controller.signal } : undefined
        )
        if (resp.ok) {
          const info = await resp.json()
          const resolvedId = info?.video_id || info?.resolved_video_id || videoId
          const audioQuery = new URLSearchParams(qParams)
          audioQuery.delete('retry')
          if (bypassCache) audioQuery.set('_r', String(Date.now()))
          const audioQs = audioQuery.toString() ? `?${audioQuery.toString()}` : ''
          const entry = {
            url: `${audioApiBase}/audio/${videoId}${audioQs}`,
            duration: Number(info?.duration || 0),
            video_id: resolvedId,
            ts: Date.now()
          }
          if ((streamEpoch.get(videoId) || 0) === startEpoch) {
            setCachedStreamEntry(videoId, entry)
          }
          return entry
        }
      } catch {} finally {
        if (timer) clearTimeout(timer)
      }
      // If Mac/Edge backend fails, try direct Innertube / JioSaavn fallback
      const standalone = await resolveStandaloneAudio(videoId, track, { bypassCache })
      if (standalone?.url) {
        if ((streamEpoch.get(videoId) || 0) === startEpoch) {
          setCachedStreamEntry(videoId, standalone)
        }
        return standalone
      }
      return null
    }

    // 3. Standalone direct Innertube stream resolution (Capacitor Android APK):
    return resolveStandaloneAudio(videoId, track, { bypassCache })
  })()

  if (!bypassCache) {
    sourceInFlight.set(videoId, run)
  }
  try {
    return await run
  } finally {
    if (sourceInFlight.get(videoId) === run) {
      sourceInFlight.delete(videoId)
    }
  }
}

export function getTrackDownloadUrl(track) {
  if (!track || !track.video_id) return ''
  const title = (track.title || 'Track').replace(/[\\/*?:"<>|]/g, '').trim()
  const artist = (track.artist || '').replace(/[\\/*?:"<>|]/g, '').trim()
  if (hasBackend()) {
    return apiUrl(`/download/${track.video_id}?title=${encodeURIComponent(title)}&artist=${encodeURIComponent(artist)}`)
  }
  return ''
}

export function formatDurationSeconds(sec) {
  if (!sec || isNaN(sec) || sec <= 0) return ''
  const s = Math.round(sec)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const remSec = s % 60
  if (h > 0) {
    return `${h}:${m.toString().padStart(2, '0')}:${remSec.toString().padStart(2, '0')}`
  }
  return `${m}:${remSec.toString().padStart(2, '0')}`
}
