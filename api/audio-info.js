export const config = {
  runtime: 'edge',
}

const VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/
const VISITOR_TTL_MS = 25 * 60 * 1000 // 25 minutes visitorData cache TTL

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
  'Access-Control-Allow-Headers': 'Content-Type',
}

function formatSeconds(sec) {
  if (!sec || sec <= 0) return ''
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}:${s < 10 ? '0' : ''}${s}`
}

function extractVideoId(reqUrl) {
  const urlObj = new URL(reqUrl, 'http://localhost')
  const fromQuery = urlObj.searchParams.get('id') || urlObj.searchParams.get('video_id')
  if (fromQuery) return { videoId: fromQuery.trim(), urlObj }
  const parts = urlObj.pathname.split('/').filter(Boolean)
  const idx = parts.indexOf('audio-info')
  const fromPath = idx >= 0 && parts[idx + 1] ? parts[idx + 1] : ''
  return { videoId: fromPath.trim(), urlObj }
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
    progressive.find((f) => f.itag === 18) ||
    progressive[0] ||
    nonHeM4a.find((f) => f.itag === 140) ||
    nonHeM4a.find((f) => (f.mimeType || '').includes('mp4a.40.2')) ||
    nonHeM4a[0] ||
    adaptive.find((f) => f.itag === 251) ||
    adaptive.find((f) => f.itag !== 139 && f.itag !== 599 && !(f.mimeType || '').includes('mp4a.40.5')) ||
    adaptive[0] ||
    null
  )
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
        const durSec = sDur > 0 ? sDur : expDur
        return {
          streamUrl: bestDl.url,
          duration: durSec,
          title: cleanTitle,
          artist: cleanArtist || (s?.artists?.primary?.[0]?.name || ''),
        }
      }
    }
  } catch {}

  return null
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

  const bypassCache =
    urlObj.searchParams.get('retry') === '1' ||
    urlObj.searchParams.get('refresh') === '1'
  if (bypassCache) {
    resetVisitorData()
  }

  let metaTitle = (urlObj.searchParams.get('title') || '').trim()
  let metaArtist = (urlObj.searchParams.get('artist') || '').trim()
  let metaDuration =
    Number(urlObj.searchParams.get('expected_duration') || urlObj.searchParams.get('duration') || 0) ||
    0

  const fwdParams = new URLSearchParams()
  for (const key of ['title', 'artist', 'expected_duration']) {
    const val = urlObj.searchParams.get(key)
    if (val) fwdParams.set(key, val)
  }
  const qs = fwdParams.toString() ? `?${fwdParams.toString()}` : ''

  let visitorData = await getVisitorData(false)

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
        const durationSec =
          Number(data?.videoDetails?.lengthSeconds || 0) ||
          Math.round(Number(chosen.approxDurationMs || 0) / 1000) ||
          0

        const body = req.method === 'HEAD'
          ? null
          : JSON.stringify({
              video_id: videoId,
              resolved_video_id: videoId,
              original_video_id: videoId,
              duration: durationSec,
              duration_text: formatSeconds(durationSec),
              url: `/api/audio/${videoId}${qs}`,
              direct_stream_url: chosen.url,
              title: data?.videoDetails?.title || '',
              artist: data?.videoDetails?.author || '',
            })

        return new Response(body, {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/json',
            'Cache-Control': 'private, no-store',
          },
        })
      }
    } catch {}
  }

  const fallback = await resolveJioSaavnFallback({
    videoId,
    title: metaTitle,
    artist: metaArtist,
    expectedDuration: metaDuration,
  })
  if (fallback?.streamUrl) {
    const fbParams = new URLSearchParams(fwdParams)
    if (!fbParams.has('title') && fallback.title) fbParams.set('title', fallback.title)
    if (!fbParams.has('artist') && fallback.artist) fbParams.set('artist', fallback.artist)
    if (!fbParams.has('expected_duration') && fallback.duration > 0) {
      fbParams.set('expected_duration', String(fallback.duration))
    }
    const fbQs = fbParams.toString() ? `?${fbParams.toString()}` : ''

    const body = req.method === 'HEAD'
      ? null
      : JSON.stringify({
          video_id: videoId,
          resolved_video_id: videoId,
          original_video_id: videoId,
          duration: fallback.duration,
          duration_text: formatSeconds(fallback.duration),
          url: `/api/audio/${videoId}${fbQs}`,
          direct_stream_url: fallback.streamUrl,
          title: fallback.title || '',
          artist: fallback.artist || '',
        })

    return new Response(body, {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'application/json',
        'Cache-Control': 'private, no-store',
      },
    })
  }

  return new Response(req.method === 'HEAD' ? null : JSON.stringify({ error: 'Stream resolution failed' }), {
    status: 404,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}
