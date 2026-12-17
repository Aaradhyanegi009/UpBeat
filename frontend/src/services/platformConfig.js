/**
 * Platform environment detection, persistent settings, API URL builders, and direct Innertube transport.
 */

// ---------------------------------------------------------------------------
// Platform + settings
// ---------------------------------------------------------------------------

export function isNativeApp() {
  try {
    return Boolean(window.Capacitor?.isNativePlatform?.())
  } catch {
    return false
  }
}

export function getStoredApiKey() {
  return localStorage.getItem('upbeat_gemini_api_key') || ''
}

export function setStoredApiKey(key) {
  localStorage.setItem('upbeat_gemini_api_key', (key || '').trim())
}

export function getStoredServerUrl() {
  return (localStorage.getItem('upbeat_server_url') || '').trim().replace(/\/+$/, '')
}

export function setStoredServerUrl(url) {
  let u = (url || '').trim().replace(/\/+$/, '')
  if (u && !/^https?:\/\//i.test(u)) u = `http://${u}`
  localStorage.setItem('upbeat_server_url', u)
}

/** True when a Mac backend is reachable in principle (same-origin web, or configured URL in the APK). */
export function hasBackend() {
  if (!isNativeApp()) return true
  return Boolean(getStoredServerUrl())
}

/** Open URL in Android native external browser/app or web new tab */
export function openExternalUrl(url) {
  if (!url) return
  const safeUrl = String(url).trim()
  if (!safeUrl) return

  // 1. Android Native Capacitor Bridge
  if (typeof window !== 'undefined' && window.UpBeatNative && typeof window.UpBeatNative.openExternalUrl === 'function') {
    try {
      window.UpBeatNative.openExternalUrl(safeUrl)
      return
    } catch {}
  }

  // 2. Web browser fallback: open in new tab
  try {
    const win = window.open(safeUrl, '_blank', 'noopener,noreferrer')
    if (!win) {
      const a = document.createElement('a')
      a.href = safeUrl
      a.target = '_blank'
      a.rel = 'noopener noreferrer'
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
    }
  } catch {
    window.location.href = safeUrl
  }
}

/** Base for backend API calls. */
export function getApiBase() {
  const custom = getStoredServerUrl()
  if (custom) return `${custom}/api`
  return '/api'
}

/** Base URL of the native local loopback audio proxy when no external server URL is configured. */
export function getNativeLocalAudioBase() {
  try {
    if (
      isNativeApp() &&
      !getStoredServerUrl() &&
      typeof window !== 'undefined' &&
      typeof window.UpBeatNative?.getLocalAudioBaseUrl === 'function'
    ) {
      return String(window.UpBeatNative.getLocalAudioBaseUrl() || '').trim().replace(/\/+$/, '')
    }
  } catch {}
  return ''
}

export function apiUrl(path) {
  return `${getApiBase()}${path.startsWith('/') ? path : `/${path}`}`
}

function buildHeaderLookup(rawHeaders = {}) {
  const map = new Map()
  if (rawHeaders && typeof rawHeaders === 'object') {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (v !== undefined && v !== null) {
        map.set(String(k).toLowerCase(), String(v))
      }
    }
  }
  return {
    get: (name) => map.get(String(name || '').toLowerCase()) ?? null
  }
}

/**
 * Performs an HTTP request via Capacitor's native Java HTTP layer when running in Capacitor,
 * bypassing WebView Headers/Request stripping of User-Agent, Origin, and custom Innertube headers.
 * Falls back to window.fetch cleanly outside native Capacitor runtimes.
 */
export async function nativeHttpRequest(url, options = {}) {
  const capHttp = typeof window !== 'undefined' ? window.Capacitor?.Plugins?.CapacitorHttp : null
  if (isNativeApp() && capHttp && typeof capHttp.request === 'function') {
    const method = String(options.method || 'GET').toUpperCase()
    let data = options.body
    if (typeof data === 'string') {
      const ct = options.headers?.['Content-Type'] || options.headers?.['content-type'] || ''
      if (ct.includes('application/json')) {
        try {
          data = JSON.parse(data)
        } catch {}
      }
    }
    const nativeRes = await capHttp.request({
      url: String(url),
      method,
      headers: options.headers || {},
      ...(data !== undefined && method !== 'GET' && method !== 'HEAD' ? { data } : {}),
      ...(options.timeoutMs ? { connectTimeout: options.timeoutMs, readTimeout: options.timeoutMs } : {}),
      ...(options.responseType ? { responseType: options.responseType } : {})
    })
    const status = Number(nativeRes?.status || 0)
    const rawData = nativeRes?.data
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: buildHeaderLookup(nativeRes?.headers || {}),
      async json() {
        if (typeof rawData === 'string') return JSON.parse(rawData)
        return rawData
      },
      async text() {
        if (typeof rawData === 'string') return rawData
        return rawData !== undefined && rawData !== null ? JSON.stringify(rawData) : ''
      }
    }
  }

  return fetch(url, options)
}

/**
 * Proxy-aware Innertube API request.
 * - In Capacitor native app (Android): uses CapacitorHttp.request directly when available so
 *   User-Agent, Origin, X-Goog-Visitor-Id, and client headers are preserved intact.
 * - In browser / PWA (iPhone, Mac, Windows): routes via `/api/innertube` (Vercel Edge or Mac backend)
 *   to avoid browser CORS blocks and attach matching client headers server-side.
 */
export async function callInnertube(endpoint, payload, service = 'music', customHeaders = null) {
  const host = service === 'youtube' ? 'https://www.youtube.com' : 'https://music.youtube.com'
  const headerObj = { 'Content-Type': 'application/json', ...(customHeaders || {}) }

  if (isNativeApp()) {
    return nativeHttpRequest(`${host}/youtubei/v1/${endpoint}?prettyPrint=false`, {
      method: 'POST',
      headers: headerObj,
      body: JSON.stringify(payload),
      timeoutMs: 8000
    })
  }

  const visitorData =
    headerObj['X-Goog-Visitor-Id'] || headerObj['x-goog-visitor-id'] || ''

  try {
    const proxyRes = await fetch(apiUrl('/innertube'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(visitorData ? { 'X-Goog-Visitor-Id': visitorData } : {})
      },
      body: JSON.stringify({
        endpoint,
        body: payload,
        service,
        ...(visitorData ? { visitorData } : {})
      })
    })
    if (proxyRes.ok) return proxyRes
  } catch {}

  // Fallback to direct fetch
  return fetch(`${host}/youtubei/v1/${endpoint}?prettyPrint=false`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  })
}

/** True if the app can curate right now (backend available or Gemini key saved). */
export function isConfigured() {
  return hasBackend() || Boolean(getStoredApiKey())
}
