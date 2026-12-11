export const config = {
  runtime: 'edge',
}

const ALLOWED_ENDPOINTS = new Set(['search', 'browse', 'next', 'player', 'visitor_id'])
const ALLOWED_SERVICES = new Set(['music', 'youtube'])

const VISIONOS_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'
const ANDROID_UA =
  'com.google.android.youtube/20.10.38 (Linux; U; Android 14; en_US; Pixel 8 Build/UQ1A.240205.004) gzip'
const IOS_UA =
  'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X; US)'
const DEFAULT_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'

const SAFE_VISITOR_ID_REGEX = /^[A-Za-z0-9_=%-]+$/
const SAFE_CLIENT_VERSION_REGEX = /^[A-Za-z0-9._-]+$/

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Goog-Visitor-Id',
}

function buildInnertubeHeaders(req, host, data, body) {
  const client =
    body?.context?.client && typeof body.context.client === 'object' ? body.context.client : {}
  const clientName = String(client.clientName || '').trim().toUpperCase()

  const reqVisitor = req.headers.get('x-goog-visitor-id')
  const rawVisitor = [reqVisitor, data?.visitorData, body?.visitorData, client?.visitorData].find(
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
      ...(visitorId ? { 'X-Goog-Visitor-Id': visitorId } : {}),
    }
  }

  if (clientName === 'ANDROID') {
    return {
      'Content-Type': 'application/json',
      'User-Agent': ANDROID_UA,
      Origin: host,
      ...(visitorId ? { 'X-Goog-Visitor-Id': visitorId } : {}),
    }
  }

  if (clientName === 'IOS') {
    return {
      'Content-Type': 'application/json',
      'User-Agent': IOS_UA,
      Origin: host,
      ...(visitorId ? { 'X-Goog-Visitor-Id': visitorId } : {}),
    }
  }

  return {
    'Content-Type': 'application/json',
    'User-Agent': DEFAULT_UA,
    Origin: host,
    Referer: host,
    ...(visitorId ? { 'X-Goog-Visitor-Id': visitorId } : {}),
  }
}

export default async function handler(req) {
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: CORS_HEADERS,
    })
  }

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    })
  }

  let data
  try {
    data = await req.json()
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON payload' }), {
      status: 400,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    })
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return new Response(JSON.stringify({ error: 'Payload must be a JSON object' }), {
      status: 400,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    })
  }

  const endpoint = String(data.endpoint || '').trim()
  if (!ALLOWED_ENDPOINTS.has(endpoint)) {
    return new Response(JSON.stringify({ error: 'Unsupported Innertube endpoint' }), {
      status: 400,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    })
  }

  const service = String(data.service || 'music').trim()
  if (!ALLOWED_SERVICES.has(service)) {
    return new Response(JSON.stringify({ error: 'Unsupported Innertube service' }), {
      status: 400,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    })
  }

  const body = data.body === undefined ? {} : data.body
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return new Response(JSON.stringify({ error: 'Innertube request body must be a JSON object' }), {
      status: 400,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    })
  }

  try {
    const host = service === 'youtube' ? 'https://www.youtube.com' : 'https://music.youtube.com'
    const targetUrl = `${host}/youtubei/v1/${endpoint}?prettyPrint=false`

    const upstreamRes = await fetch(targetUrl, {
      method: 'POST',
      headers: buildInnertubeHeaders(req, host, data, body),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    })

    const resData = await upstreamRes.text()

    return new Response(resData, {
      status: upstreamRes.status,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'application/json',
      },
    })
  } catch (err) {
    return new Response(
      JSON.stringify({ error: err.message || 'Innertube edge proxy error' }),
      {
        status: 502,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      }
    )
  }
}
