export const config = {
  runtime: 'edge',
}

const VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/
const CACHE_TTL_MS = 45 * 60 * 1000 // 45 minutes max fallback TTL
const VISITOR_TTL_MS = 25 * 60 * 1000 // 25 minutes visitorData cache TTL
const MAX_STREAM_CACHE = 200

// In-memory cache in Edge worker (0ms hit for subsequent byte ranges and prewarmed songs)
const streamCache = new Map() // videoId -> { streamUrl, userAgent, mimeType, contentLength, approxDurationMs, expiresAt, ts }
let visitorCache = { value: '', ts: 0 }

const VISIONOS_PLAYER_CLIENT = {
  clientName: 'VISIONOS',
  clientVersion: '1.02',
  deviceMake: 'Apple',
  deviceModel: 'RealityDevice17,1',
  osName: 'visionOS',
  osVersion: '26.5.23O471',
  hl: 'en',
  gl: 'US',
}

const VISIONOS_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'

const ANDROID_PLAYER_CLIENT = {
  clientName: 'ANDROID',
  clientVersion: '20.10.38',
  osName: 'Android',
  osVersion: '14',
  androidSdkVersion: 34,
  hl: 'en',
  gl: 'US',
}

const ANDROID_VR_CLIENT = {
  clientName: 'ANDROID_VR',
  clientVersion: '1.60.19',
  osName: 'Android',
  osVersion: '14',
  androidSdkVersion: 34,
  hl: 'en',
  gl: 'US',
}

const IOS_PLAYER_CLIENT = {
  clientName: 'IOS',
  clientVersion: '20.10.4',
  deviceMake: 'Apple',
  deviceModel: 'iPhone16,2',
  osName: 'iPhone',
  osVersion: '18.3.2.22D82',
  hl: 'en',
  gl: 'US',
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Content-Type, Accept',
  'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges, X-Track-Duration, Content-Disposition',
}

function extractVideoId(reqUrl) {
  const urlObj = new URL(reqUrl, 'http://localhost')
  const fromQuery = urlObj.searchParams.get('id') || urlObj.searchParams.get('video_id')
  if (fromQuery) return { videoId: fromQuery.trim(), urlObj }
  const parts = urlObj.pathname.split('/').filter(Boolean)
  const idx = parts.indexOf('audio')
  const fromPath = idx >= 0 && parts[idx + 1] ? parts[idx + 1] : ''
  return { videoId: fromPath.trim(), urlObj }
}

function computeStreamExpiresAt(streamUrl, nowMs = Date.now()) {
  const defaultExp = nowMs + CACHE_TTL_MS
  try {
    const expParam = new URL(streamUrl).searchParams.get('expire')
    if (expParam && /^\d+$/.test(expParam)) {
      const expMs = Number(expParam) * 1000 - 60000
      if (expMs > 0) return Math.min(defaultExp, expMs)
    }
  } catch {}
  return defaultExp
}

function pickBestAudioFormat(adaptiveFormats = [], progressiveFormats = []) {
  const adaptive = adaptiveFormats.filter(
    (f) => f?.url && (f.mimeType || '').startsWith('audio/')
  )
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
    adaptive.find((f) => f.itag !== 139 && f.itag !== 599 && !(f.mimeType || '').includes('mp4a.40.5')) ||
    adaptive[0] ||
    null
  )
}

function setCachedStream(videoId, entry) {
  if (streamCache.size >= MAX_STREAM_CACHE) {
    const oldestKey = streamCache.keys().next().value
    if (oldestKey !== undefined) streamCache.delete(oldestKey)
  }
  streamCache.set(videoId, entry)
}

function resetVisitorData() {
  visitorCache = { value: '', ts: 0 }
}

async function getVisitorData(forceRefresh = false) {
  if (forceRefresh) {
    resetVisitorData()
  } else if (visitorCache.value && Date.now() - visitorCache.ts < VISITOR_TTL_MS) {
    return visitorCache.value
  }

  try {
    const resp = await fetch('https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': VISIONOS_UA,
        Origin: 'https://www.youtube.com',
        'X-Youtube-Client-Name': '101',
        'X-Youtube-Client-Version': VISIONOS_PLAYER_CLIENT.clientVersion,
      },
      body: JSON.stringify({
        context: { client: VISIONOS_PLAYER_CLIENT },
      }),
      signal: AbortSignal.timeout(5000),
    })
    if (resp.ok) {
      const data = await resp.json()
      const vd =
        typeof data?.responseContext?.visitorData === 'string'
          ? data.responseContext.visitorData.trim()
          : ''
      if (vd) {
        visitorCache = { value: vd, ts: Date.now() }
        return vd
      }
    }
  } catch {}

  try {
    const swResp = await fetch('https://www.youtube.com/sw.js_data', {
      method: 'GET',
      headers: {
        'User-Agent': VISIONOS_UA,
        Origin: 'https://www.youtube.com',
      },
      signal: AbortSignal.timeout(5000),
    })
    if (swResp.ok) {
      const text = await swResp.text()
      const match = text.match(/Cgt[a-zA-Z0-9_-]{10,}/)
      if (match?.[0]) {
        visitorCache = { value: match[0], ts: Date.now() }
        return match[0]
      }
    }
  } catch {}

  return ''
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
    try {
      const oeResp = await fetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(
          `https://www.youtube.com/watch?v=${videoId}`
        )}&format=json`,
        {
          headers: { 'User-Agent': VISIONOS_UA },
          signal: AbortSignal.timeout(4000),
        }
      )
      if (oeResp.ok) {
        const oeData = await oeResp.json()
        cleanTitle = String(oeData?.title || '').trim()
        if (!cleanArtist) {
          cleanArtist = String(oeData?.author_name || '')
            .replace(/\s*-\s*Topic$/i, '')
            .trim()
        }
      }
    } catch {}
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
    'sped up',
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

  try {
    const sr = await fetch(
      `https://saavn.sumit.co/api/search/songs?query=${encodeURIComponent(query)}&limit=5`,
      {
        headers: { 'User-Agent': VISIONOS_UA },
        signal: AbortSignal.timeout(4500),
      }
    )
    if (!sr.ok) return null
    const srJson = await sr.json()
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
        const nowMs = Date.now()
        const durSec = sDur > 0 ? sDur : expDur
        return {
          streamUrl: bestDl.url,
          userAgent: VISIONOS_UA,
          mimeType: 'audio/mp4',
          contentLength: null,
          approxDurationMs: durSec > 0 ? durSec * 1000 : 0,
          clientName: 'JIOSAAVN',
          isFallbackSource: true,
          expiresAt: nowMs + CACHE_TTL_MS,
          ts: nowMs,
        }
      }
    }
  } catch {}

  return null
}

async function fetchWithHeaderTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController()
  const externalSignal = options.signal
  const onExternalAbort = () => controller.abort(externalSignal?.reason)
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason)
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }
  const timer = setTimeout(() => {
    controller.abort(new Error(`Upstream header timeout after ${timeoutMs}ms`))
  }, timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort)
    }
  }
}

async function resolveStreamUrl(
  videoId,
  { bypassCache = false, skipClients = [], allowFallback = true, title = '', artist = '', expectedDuration = 0 } = {}
) {
  if (!VIDEO_ID_REGEX.test(videoId || '')) return null

  const skipSet = new Set(Array.isArray(skipClients) ? skipClients : [])

  if (bypassCache) {
    streamCache.delete(videoId)
    resetVisitorData()
  } else {
    const now = Date.now()
    const cached = streamCache.get(videoId)
    if (cached && !skipSet.has(cached.clientName)) {
      const exp = cached.expiresAt || cached.ts + CACHE_TTL_MS
      if (now < exp) {
        return cached
      }
      streamCache.delete(videoId)
    }
  }

  let visitorData = await getVisitorData(false)
  let metaTitle = String(title || '').trim()
  let metaArtist = String(artist || '').trim()
  let metaDuration = Number(expectedDuration || 0) || 0

  const clients = [
    {
      client: VISIONOS_PLAYER_CLIENT,
      userAgent: VISIONOS_UA,
      isVisionOs: true,
    },
    {
      client: ANDROID_PLAYER_CLIENT,
      userAgent:
        'com.google.android.youtube/20.10.38 (Linux; U; Android 14; en_US; Pixel 8 Build/UQ1A.240205.004) gzip',
    },
    {
      client: IOS_PLAYER_CLIENT,
      userAgent: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X; US)',
    },
    {
      client: ANDROID_VR_CLIENT,
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Quest 3 Build/UQ1A.240205.004) AppleWebKit/537.36 (KHTML, like Gecko) OculusBrowser/32.0.0.35.48.568434778 SamsungBrowser/4.0 Chrome/122.0.6261.119 Mobile VR Safari/537.36',
    },
  ]

  const callPlayer = async (spec, currentVisitor) => {
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': spec.userAgent,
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

    const resp = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        context: { client: clientPayload },
        videoId,
        contentCheckOk: true,
        racyCheckOk: true,
      }),
      signal: AbortSignal.timeout(8000),
    })

    if (!resp.ok) return null
    const data = await resp.json()
    if (data?.videoDetails?.title && !metaTitle) metaTitle = String(data.videoDetails.title).trim()
    if (data?.videoDetails?.author && !metaArtist) metaArtist = String(data.videoDetails.author).trim()
    if (!metaDuration && Number(data?.videoDetails?.lengthSeconds || 0) > 0) {
      metaDuration = Number(data.videoDetails.lengthSeconds)
    }
    return data
  }

  for (const spec of clients) {
    if (skipSet.has(spec.client.clientName)) continue
    try {
      let data = await callPlayer(spec, visitorData)
      if (!data) continue

      if (spec.isVisionOs && data?.playabilityStatus?.status === 'LOGIN_REQUIRED') {
        const freshVisitor = await getVisitorData(true)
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
        const nowMs = Date.now()
        const expiresAt = computeStreamExpiresAt(chosen.url, nowMs)
        const rawMime = chosen.mimeType ? chosen.mimeType.split(';')[0] : 'audio/mp4'
        const entry = {
          streamUrl: chosen.url,
          userAgent: spec.userAgent,
          clientName: spec.client.clientName,
          mimeType: rawMime.includes('mp4') ? 'audio/mp4' : rawMime,
          contentLength: chosen.contentLength || null,
          approxDurationMs:
            chosen.approxDurationMs ||
            (data?.videoDetails?.lengthSeconds ? Number(data.videoDetails.lengthSeconds) * 1000 : 0),
          expiresAt,
          ts: nowMs,
        }
        if (expiresAt > nowMs) {
          setCachedStream(videoId, entry)
        }
        return entry
      }
    } catch {}
  }

  if (!allowFallback) {
    return null
  }

  const fallback = await resolveJioSaavnFallback({
    videoId,
    title: metaTitle,
    artist: metaArtist,
    expectedDuration: metaDuration,
  })
  if (fallback?.streamUrl) {
    setCachedStream(videoId, fallback)
    return fallback
  }

  return null
}

function parseTotalLengthFromContentRange(contentRange) {
  if (!contentRange || !contentRange.includes('/')) return null
  const totalPart = contentRange.split('/').pop().trim()
  return /^\d+$/.test(totalPart) ? totalPart : null
}

export default async function handler(req) {
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: CORS_HEADERS,
    })
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    })
  }

  const { videoId, urlObj } = extractVideoId(req.url)

  if (!VIDEO_ID_REGEX.test(videoId)) {
    return new Response(JSON.stringify({ error: 'Missing or invalid 11-character video ID' }), {
      status: 400,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    })
  }

  const rawRetry = (urlObj.searchParams.get('retry') || '').trim().toLowerCase()
  const isRetry = Boolean(rawRetry && rawRetry !== '0' && rawRetry !== 'false')
  const bypassCache =
    isRetry ||
    urlObj.searchParams.get('refresh') === '1'
  const resolveOpts = {
    bypassCache,
    title: urlObj.searchParams.get('title') || '',
    artist: urlObj.searchParams.get('artist') || '',
    expectedDuration: Number(
      urlObj.searchParams.get('expected_duration') || urlObj.searchParams.get('duration') || 0
    ) || 0,
  }

  // Pre-warming endpoint: resolves and caches the stream URL in the Edge worker
  if (urlObj.searchParams.get('prewarm') === '1') {
    const entry = await resolveStreamUrl(videoId, resolveOpts)
    if (entry) {
      return new Response(JSON.stringify({ ok: true, prewarmed: true, videoId }), {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          'Content-Type': 'application/json',
          'Cache-Control': bypassCache ? 'no-store' : 'public, max-age=2700',
        },
      })
    }
    return new Response(JSON.stringify({ ok: false, error: 'Could not prewarm stream' }), {
      status: 404,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    })
  }

  const clientRange = req.headers.get('range')
  const hasClientRange = Boolean(clientRange)
  let rangeStart = 0
  if (clientRange) {
    const rm = /^bytes=(\d+)-/i.exec(clientRange.trim())
    if (rm) rangeStart = Number(rm[1]) || 0
  }
  const upstreamRange = req.method === 'HEAD' ? (clientRange || 'bytes=0-1') : (clientRange || 'bytes=0-')

  let entry = await resolveStreamUrl(videoId, { ...resolveOpts, allowFallback: rangeStart === 0 })

  if (!entry?.streamUrl) {
    return new Response(req.method === 'HEAD' ? null : JSON.stringify({ error: 'No stream available for track' }), {
      status: rangeStart > 0 ? 502 : 404,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    })
  }

  try {
    let upstreamRes = await fetchWithHeaderTimeout(
      entry.streamUrl,
      {
        headers: {
          Range: upstreamRange,
          'User-Agent': entry.userAgent,
        },
      },
      10000
    )

    // If upstream expired (403/410), invalidate cache & visitorData and re-resolve once skipping failed client
    if (upstreamRes.status === 403 || upstreamRes.status === 410) {
      await upstreamRes.body?.cancel?.().catch(() => {})
      const failedClient = entry.clientName
      streamCache.delete(videoId)
      resetVisitorData()
      entry = await resolveStreamUrl(videoId, {
        ...resolveOpts,
        bypassCache: true,
        skipClients: [failedClient].filter(Boolean),
        allowFallback: rangeStart === 0,
      })
      if (!entry?.streamUrl) {
        return new Response(req.method === 'HEAD' ? null : JSON.stringify({ error: 'Stream expired and unavailable' }), {
          status: rangeStart > 0 ? 502 : 404,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        })
      }
      upstreamRes = await fetchWithHeaderTimeout(
        entry.streamUrl,
        {
          headers: {
            Range: upstreamRange,
            'User-Agent': entry.userAgent,
          },
        },
        10000
      )
    }

    if (!upstreamRes.ok) {
      await upstreamRes.body?.cancel?.().catch(() => {})
      if (upstreamRes.status === 403 || upstreamRes.status === 410) {
        streamCache.delete(videoId)
        resetVisitorData()
      }
      const errStatus = upstreamRes.status === 416 ? 416 : upstreamRes.status === 404 ? 404 : 502
      return new Response(
        req.method === 'HEAD' ? null : JSON.stringify({ error: `Upstream audio fetch failed (${upstreamRes.status})` }),
        {
          status: errStatus,
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          },
        }
      )
    }

    const responseHeaders = new Headers(CORS_HEADERS)
    responseHeaders.set('Content-Type', upstreamRes.headers.get('content-type') || entry.mimeType || 'audio/mp4')
    responseHeaders.set('Accept-Ranges', 'bytes')
    responseHeaders.set('Vary', 'Range')
    responseHeaders.set('Cache-Control', bypassCache ? 'no-store' : 'public, max-age=3600')
    if (entry.approxDurationMs > 0) {
      responseHeaders.set('X-Track-Duration', String(Math.round(Number(entry.approxDurationMs) / 1000)))
    }

    const contentRange = upstreamRes.headers.get('content-range')
    const totalLength = parseTotalLengthFromContentRange(contentRange) || (entry.contentLength ? String(entry.contentLength) : null)

    if (req.method === 'HEAD') {
      await upstreamRes.body?.cancel?.().catch(() => {})
      if (hasClientRange && upstreamRes.status === 206) {
        if (contentRange) responseHeaders.set('Content-Range', contentRange)
        const cl = upstreamRes.headers.get('content-length')
        if (cl) responseHeaders.set('Content-Length', cl)
        return new Response(null, { status: 206, headers: responseHeaders })
      }
      if (totalLength) responseHeaders.set('Content-Length', totalLength)
      return new Response(null, { status: 200, headers: responseHeaders })
    }

    if (hasClientRange && upstreamRes.status === 206) {
      if (contentRange) responseHeaders.set('Content-Range', contentRange)
      const contentLength = upstreamRes.headers.get('content-length')
      if (contentLength) responseHeaders.set('Content-Length', contentLength)
      return new Response(upstreamRes.body, {
        status: 206,
        headers: responseHeaders,
      })
    }

    // Client did not send Range: only return 200 when upstream sends a complete byte-0..total response;
    // preserve 206 + Content-Range if upstream returned a partial subrange so audio is never truncated.
    if (upstreamRes.status === 206 && contentRange) {
      const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(contentRange)
      const startByte = m ? Number(m[1]) : 0
      const endByte = m ? Number(m[2]) : -1
      const totalBytes = m && m[3] !== '*' ? Number(m[3]) : -1
      const isCompleteFromZero = startByte === 0 && totalBytes > 0 && endByte + 1 === totalBytes
      if (!isCompleteFromZero) {
        responseHeaders.set('Content-Range', contentRange)
        const partLen = upstreamRes.headers.get('content-length')
        if (partLen) responseHeaders.set('Content-Length', partLen)
        return new Response(upstreamRes.body, {
          status: 206,
          headers: responseHeaders,
        })
      }
    }

    const contentLength = upstreamRes.headers.get('content-length') || totalLength
    if (contentLength) responseHeaders.set('Content-Length', contentLength)

    return new Response(upstreamRes.body, {
      status: 200,
      headers: responseHeaders,
    })
  } catch (err) {
    return new Response(
      req.method === 'HEAD' ? null : JSON.stringify({ error: err.message || 'Stream fetch error' }),
      {
        status: 502,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      }
    )
  }
}
