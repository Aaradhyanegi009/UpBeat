import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { startServer, DEFAULT_PORT } = require('../server.cjs')

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function createTempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upbeat-electron-test-'))
  const staticDir = path.join(root, 'dist')
  const siblingSecretDir = path.join(root, 'dist-secret')
  const userDataDir = path.join(root, 'userData')
  fs.mkdirSync(staticDir, { recursive: true })
  fs.mkdirSync(siblingSecretDir, { recursive: true })
  fs.mkdirSync(userDataDir, { recursive: true })
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><html><body>UpBeat</body></html>')
  fs.writeFileSync(path.join(siblingSecretDir, 'secret.txt'), 'TOP_SECRET')
  return { root, staticDir, siblingSecretDir, userDataDir }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
    s.on('error', reject)
  })
}

test('DEFAULT_PORT is deterministic 48173 (not Python 8000 or ephemeral 0)', () => {
  assert.equal(DEFAULT_PORT, 48173)
})

test('startServer uses deterministic portCandidates and rejects instead of falling back to port 0', async () => {
  const ws = createTempWorkspace()
  const blockerA = net.createServer().listen(0, '127.0.0.1')
  const blockerB = net.createServer().listen(0, '127.0.0.1')
  await Promise.all([
    new Promise((r) => blockerA.once('listening', r)),
    new Promise((r) => blockerB.once('listening', r))
  ])
  const portA = blockerA.address().port
  const portB = blockerB.address().port
  const portC = await getFreePort()

  try {
    // Rejects when all deterministic candidates are occupied
    await assert.rejects(
      () =>
        startServer({
          portCandidates: [portA, portB],
          staticDir: ws.staticDir,
          userDataDir: ws.userDataDir
        }),
      /Unable to bind/
    )

    // Falls through deterministically to next candidate (portC) when portA is busy
    const srv = await startServer({
      portCandidates: [portA, portC],
      staticDir: ws.staticDir,
      userDataDir: ws.userDataDir
    })
    assert.equal(srv.port, portC)
    await new Promise((r) => srv.server.close(r))
  } finally {
    await new Promise((r) => blockerA.close(r))
    await new Promise((r) => blockerB.close(r))
    fs.rmSync(ws.root, { recursive: true, force: true })
  }
})

test('microserver enforces CORS, 404 JSON on unknown /api/*, and path traversal protection', async () => {
  const ws = createTempWorkspace()
  const port = await getFreePort()
  const { server, url } = await startServer({
    portCandidates: [port],
    staticDir: ws.staticDir,
    userDataDir: ws.userDataDir,
    version: '7.7.0'
  })

  try {
    // Status & capabilities
    const statusRes = await fetch(`${url}/api/status`)
    assert.equal(statusRes.status, 200)
    const statusJson = await statusRes.json()
    assert.equal(statusJson.version, '7.7.0')
    assert.equal(statusJson.capabilities.download, true)
    assert.equal(statusJson.capabilities.lyrics, true)
    assert.equal(statusJson.capabilities.curate, false)

    // Unknown /api/* must return 404 JSON, never HTML index.html
    const unknownApi = await fetch(`${url}/api/curate`)
    assert.equal(unknownApi.status, 404)
    assert.match(unknownApi.headers.get('content-type') || '', /application\/json/)
    const unknownBody = await unknownApi.json()
    assert.equal(unknownBody.error, 'API route not found')

    // CORS allows localhost/127.0.0.1 and rejects evil external origin
    const allowedCors = await fetch(`${url}/api/status`, {
      headers: { Origin: 'http://127.0.0.1:5173' }
    })
    assert.equal(allowedCors.headers.get('access-control-allow-origin'), 'http://127.0.0.1:5173')

    const blockedCors = await fetch(`${url}/api/status`, {
      headers: { Origin: 'https://evil.example' }
    })
    assert.equal(blockedCors.headers.get('access-control-allow-origin'), null)

    const blockedPreflight = await fetch(`${url}/api/favorites`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' }
    })
    assert.equal(blockedPreflight.status, 403)

    // Path traversal to sibling prefix directory (../dist-secret/secret.txt) must return 403
    const traversalRes = await fetch(`${url}/..%2fdist-secret/secret.txt`)
    assert.equal(traversalRes.status, 403)

    // Non-API navigation route serves SPA index.html
    const spaRes = await fetch(`${url}/library`)
    assert.equal(spaRes.status, 200)
    assert.match(spaRes.headers.get('content-type') || '', /text\/html/)
  } finally {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    fs.rmSync(ws.root, { recursive: true, force: true })
  }
})

test('favorites & profile enforce JSON validation and 1MB max body size', async () => {
  const ws = createTempWorkspace()
  const port = await getFreePort()
  const { server, url } = await startServer({
    portCandidates: [port],
    staticDir: ws.staticDir,
    userDataDir: ws.userDataDir
  })

  try {
    // Reject invalid JSON
    const badJson = await fetch(`${url}/api/favorites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-json'
    })
    assert.equal(badJson.status, 400)

    // Reject wrong JSON shape on /api/favorites
    const badFavShape = await fetch(`${url}/api/favorites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nope: true })
    })
    assert.equal(badFavShape.status, 400)

    // Reject wrong JSON shape on /api/profile (array instead of object)
    const badProfShape = await fetch(`${url}/api/profile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([1, 2, 3])
    })
    assert.equal(badProfShape.status, 400)

    // Reject > 1MB payload with 413
    const huge = JSON.stringify({ name: 'x'.repeat(1024 * 1024 + 256) })
    const oversizeRes = await fetch(`${url}/api/profile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: huge
    })
    assert.equal(oversizeRes.status, 413)

    // Valid roundtrip
    const saveFav = await fetch(`${url}/api/favorites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([{ title: 'Starboy', video_id: '34Na4j8AVgA' }])
    })
    assert.equal(saveFav.status, 200)
    const readFav = await (await fetch(`${url}/api/favorites`)).json()
    assert.equal(readFav.length, 1)
    assert.equal(readFav[0].video_id, '34Na4j8AVgA')
  } finally {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    fs.rmSync(ws.root, { recursive: true, force: true })
  }
})

test('innertube endpoint allowlist, lyrics proxy, download attachment, and 403 cache invalidation', async () => {
  const ws = createTempWorkspace()
  const port = await getFreePort()
  const { server, url } = await startServer({
    portCandidates: [port],
    staticDir: ws.staticDir,
    userDataDir: ws.userDataDir
  })

  const origFetch = globalThis.fetch
  let playerCallCount = 0
  let audioFetchCalls = 0

  try {
    // Disallowed innertube endpoint must fail with 400 without upstream fetch
    const badEndpoint = await origFetch(`${url}/api/innertube`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: '../admin', body: {} })
    })
    assert.equal(badEndpoint.status, 400)

    // Mock global.fetch inside server process (intercepting upstream calls while calling origFetch for localhost)
    globalThis.fetch = async (target, opts) => {
      const targetStr = String(target)
      if (targetStr.startsWith(url)) {
        return origFetch(target, opts)
      }
      assert.ok(opts?.signal, 'upstream fetch must pass an AbortSignal timeout')

      if (targetStr.startsWith('https://music.youtube.com/youtubei/v1/search')) {
        return new Response(JSON.stringify({ mocked: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      if (targetStr.startsWith('https://lrclib.net/api/search')) {
        return new Response(JSON.stringify([{ id: 1, trackName: 'Starboy', syncedLyrics: '[00:01.00] Test' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      if (targetStr.startsWith('https://www.youtube.com/youtubei/v1/player')) {
        playerCallCount += 1
        const streamUrl = `https://cdn.example.test/audio_${playerCallCount}.m4a`
        return new Response(
          JSON.stringify({
            playabilityStatus: { status: 'OK' },
            videoDetails: { lengthSeconds: '210' },
            streamingData: {
              adaptiveFormats: [{ itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', url: streamUrl, contentLength: '11' }]
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }

      if (targetStr === 'https://cdn.example.test/audio_1.m4a') {
        audioFetchCalls += 1
        // Simulate expired/forbidden cached stream URL
        return new Response('Forbidden', { status: 403 })
      }

      if (targetStr === 'https://cdn.example.test/audio_2.m4a') {
        audioFetchCalls += 1
        return new Response(Buffer.from('AUDIO_BYTES'), {
          status: 200,
          headers: { 'Content-Type': 'audio/mp4', 'Content-Length': '11' }
        })
      }

      throw new Error(`Unexpected upstream URL in test: ${targetStr}`)
    }

    // Valid innertube search
    const itRes = await origFetch(`${url}/api/innertube`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: 'search', service: 'music', body: { query: 'test' } })
    })
    assert.equal(itRes.status, 200)
    assert.deepEqual(await itRes.json(), { mocked: true })

    // Lyrics proxy
    const lyrRes = await origFetch(`${url}/api/lyrics?q=Starboy`)
    assert.equal(lyrRes.status, 200)
    const lyrJson = await lyrRes.json()
    assert.equal(lyrJson[0].trackName, 'Starboy')

    // Invalid video ID on /api/download/
    const badDl = await origFetch(`${url}/api/download/badid`)
    assert.equal(badDl.status, 400)

    // /api/download/:id retries on 403 by invalidating cache & re-resolving streamUrl
    const dlRes = await origFetch(`${url}/api/download/dQw4w9WgXcQ?title=Starboy&artist=The%20Weeknd`)
    assert.equal(dlRes.status, 200)
    assert.match(dlRes.headers.get('content-disposition') || '', /attachment; filename="The Weeknd - Starboy\.m4a"/)
    assert.equal(await dlRes.text(), 'AUDIO_BYTES')
    assert.equal(playerCallCount, 2)
    assert.equal(audioFetchCalls, 2)
  } finally {
    globalThis.fetch = origFetch
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    fs.rmSync(ws.root, { recursive: true, force: true })
  }
})

test('lyrics endpoint supports /api/get duration lookup, /api/search fallback, and hit/negative TTL caching', async () => {
  const ws = createTempWorkspace()
  const port = await getFreePort()
  const { server, url } = await startServer({
    portCandidates: [port],
    staticDir: ws.staticDir,
    userDataDir: ws.userDataDir
  })

  const origFetch = globalThis.fetch
  const upstreamCalls = []

  try {
    globalThis.fetch = async (target, opts) => {
      const targetStr = String(target)
      if (targetStr.startsWith(url)) {
        return origFetch(target, opts)
      }
      upstreamCalls.push(targetStr)

      if (targetStr.startsWith('https://lrclib.net/api/get')) {
        const u = new URL(targetStr)
        if (u.searchParams.get('track_name') === 'Starboy') {
          return new Response(
            JSON.stringify({
              id: 101,
              trackName: 'Starboy',
              artistName: 'The Weeknd',
              duration: 230,
              syncedLyrics: '[00:01.00] Look what you done'
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response('Not Found', { status: 404 })
      }

      if (targetStr.startsWith('https://lrclib.net/api/search')) {
        const u = new URL(targetStr)
        if (u.searchParams.get('track_name') === 'Fallback Song') {
          return new Response(
            JSON.stringify([{ id: 202, trackName: 'Fallback Song', plainLyrics: 'Line 1' }]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      throw new Error(`Unexpected upstream URL: ${targetStr}`)
    }

    // 1. /api/get hit wraps JSON object as 1-element array and caches subsequent call
    const r1 = await origFetch(`${url}/api/lyrics?track_name=Starboy&artist_name=The%20Weeknd&duration=230`)
    assert.equal(r1.status, 200)
    const j1 = await r1.json()
    assert.equal(Array.isArray(j1), true)
    assert.equal(j1.length, 1)
    assert.equal(j1[0].id, 101)
    assert.equal(upstreamCalls.length, 1)
    assert.match(upstreamCalls[0], /^https:\/\/lrclib\.net\/api\/get\?/)
    assert.match(upstreamCalls[0], /duration=230/)

    const r2 = await origFetch(`${url}/api/lyrics?track_name=starboy&artist_name=the%20weeknd&duration=230`)
    assert.equal(r2.status, 200)
    assert.deepEqual(await r2.json(), j1)
    assert.equal(upstreamCalls.length, 1, 'Repeated lookup should hit lyrics cache')

    // 2. /api/get 404 falls back to /api/search
    const r3 = await origFetch(`${url}/api/lyrics?track_name=Fallback%20Song&artist_name=Someone&duration=180`)
    assert.equal(r3.status, 200)
    const j3 = await r3.json()
    assert.equal(j3.length, 1)
    assert.equal(j3[0].id, 202)
    assert.equal(upstreamCalls.length, 3)
    assert.match(upstreamCalls[1], /^https:\/\/lrclib\.net\/api\/get\?/)
    assert.match(upstreamCalls[2], /^https:\/\/lrclib\.net\/api\/search\?/)

    // 3. Negative empty miss caches for 5m without hammering LRCLIB
    const m1 = await origFetch(`${url}/api/lyrics?q=NoLyricsTrackXYZ`)
    assert.deepEqual(await m1.json(), [])
    const callsAfterMiss = upstreamCalls.length
    const m2 = await origFetch(`${url}/api/lyrics?q=nolyricstrackxyz`)
    assert.deepEqual(await m2.json(), [])
    assert.equal(upstreamCalls.length, callsAfterMiss, 'Repeated empty miss should hit negative cache')
  } finally {
    globalThis.fetch = origFetch
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    fs.rmSync(ws.root, { recursive: true, force: true })
  }
})

test('innertube visitor_id allowlist, VISIONOS header matching, and /api/audio ?retry=1 cache bypass', async () => {
  const ws = createTempWorkspace()
  const port = await getFreePort()
  const { server, url } = await startServer({
    portCandidates: [port],
    staticDir: ws.staticDir,
    userDataDir: ws.userDataDir
  })

  const origFetch = globalThis.fetch
  const VISIONOS_UA =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'
  const ANDROID_UA =
    'com.google.android.youtube/20.10.38 (Linux; U; Android 14; en_US; Pixel 8 Build/UQ1A.240205.004) gzip'

  let visitorCallCount = 0
  let playerCallCount = 0
  let lastInnertubeHeaders = null

  try {
    globalThis.fetch = async (target, opts = {}) => {
      const targetStr = String(target)
      if (targetStr.startsWith(url)) {
        return origFetch(target, opts)
      }
      assert.ok(opts?.signal, 'upstream fetch must pass an AbortSignal timeout')

      if (targetStr.startsWith('https://www.youtube.com/youtubei/v1/visitor_id')) {
        visitorCallCount += 1
        lastInnertubeHeaders = opts.headers || {}
        return new Response(
          JSON.stringify({ responseContext: { visitorData: `CgtServerVisitor_${visitorCallCount}` } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }

      if (targetStr.startsWith('https://www.youtube.com/youtubei/v1/player')) {
        lastInnertubeHeaders = opts.headers || {}
        const parsed = JSON.parse(opts.body)
        if (parsed.videoId === 'JioFbVid001') {
          return new Response(JSON.stringify({ playabilityStatus: { status: 'UNPLAYABLE' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          })
        }
        playerCallCount += 1
        return new Response(
          JSON.stringify({
            playabilityStatus: { status: 'OK' },
            videoDetails: { lengthSeconds: '185' },
            streamingData: {
              adaptiveFormats: [
                {
                  itag: 140,
                  mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                  contentLength: '8',
                  url: `https://cdn.example.test/retry_stream_${playerCallCount}.m4a`
                }
              ]
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }

      if (targetStr.startsWith('https://cdn.example.test/retry_stream_')) {
        const idx = targetStr.endsWith('_1.m4a') ? '1' : '2'
        return new Response(Buffer.from(`STREAM_${idx}`), {
          status: 200,
          headers: { 'Content-Type': 'audio/mp4', 'Content-Length': '8' }
        })
      }

      if (targetStr.startsWith('https://saavn.sumit.co/api/search/songs')) {
        return new Response(
          JSON.stringify({
            data: {
              results: [
                {
                  name: 'Blinding Lights',
                  duration: 200,
                  artists: { primary: [{ name: 'The Weeknd' }] },
                  downloadUrl: [{ quality: '320kbps', url: 'https://saavn.example.test/blinding_320.m4a' }]
                }
              ]
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }

      if (targetStr === 'https://saavn.example.test/blinding_320.m4a') {
        return new Response(Buffer.from('SAAVN_OK'), {
          status: 200,
          headers: { 'Content-Type': 'audio/mp4', 'Content-Length': '8' }
        })
      }

      throw new Error(`Unexpected upstream URL in test: ${targetStr}`)
    }

    // 1. visitor_id is allowed on /api/innertube and matches VISIONOS headers + X-Goog-Visitor-Id
    const visRes = await origFetch(`${url}/api/innertube`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'visitor_id',
        service: 'youtube',
        visitorData: 'CgtPassThrough01',
        body: { context: { client: { clientName: 'VISIONOS', clientVersion: '1.02' } } }
      })
    })
    assert.equal(visRes.status, 200)
    assert.equal(lastInnertubeHeaders['User-Agent'], VISIONOS_UA)
    assert.equal(lastInnertubeHeaders.Origin, 'https://www.youtube.com')
    assert.equal(lastInnertubeHeaders['X-Youtube-Client-Name'], '101')
    assert.equal(lastInnertubeHeaders['X-Youtube-Client-Version'], '1.02')
    assert.equal(lastInnertubeHeaders['X-Goog-Visitor-Id'], 'CgtPassThrough01')

    // ANDROID client UA matching on /api/innertube
    const andRes = await origFetch(`${url}/api/innertube`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'player',
        service: 'youtube',
        body: { context: { client: { clientName: 'ANDROID' } } }
      })
    })
    assert.equal(andRes.status, 200)
    assert.equal(lastInnertubeHeaders['User-Agent'], ANDROID_UA)

    // Reset counters after innertube checks
    visitorCallCount = 0
    playerCallCount = 0

    // 2. First /api/audio/:id populates streamCache & visitorCache
    const a1 = await origFetch(`${url}/api/audio/aBcDeFgHiJ1`)
    assert.equal(a1.status, 200)
    assert.equal(await a1.text(), 'STREAM_1')
    assert.equal(visitorCallCount, 1)
    assert.equal(playerCallCount, 1)

    // 3. Query route /api/audio?id=... without ?retry=1 hits streamCache
    const a2 = await origFetch(`${url}/api/audio?id=aBcDeFgHiJ1`)
    assert.equal(a2.status, 200)
    assert.equal(await a2.text(), 'STREAM_1')
    assert.equal(playerCallCount, 1)

    // 4. Query route /api/audio?id=...&retry=1 bypasses streamCache and resets visitorData
    const a3 = await origFetch(`${url}/api/audio?id=aBcDeFgHiJ1&retry=1`)
    assert.equal(a3.status, 200)
    assert.equal(await a3.text(), 'STREAM_2')
    assert.equal(visitorCallCount, 2)
    assert.equal(playerCallCount, 2)

    // 5. JioSaavn fallback when all YouTube clients fail
    const sRes = await origFetch(
      `${url}/api/audio/JioFbVid001?title=Blinding%20Lights&artist=The%20Weeknd&expected_duration=200`
    )
    assert.equal(sRes.status, 200)
    assert.equal(await sRes.text(), 'SAAVN_OK')
  } finally {
    globalThis.fetch = origFetch
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    fs.rmSync(ws.root, { recursive: true, force: true })
  }
})

test('electron server prefers itag 140 over itag 18, skips 403 VISIONOS client on retry, and serves multi-range requests from chunked 1 MB windows', async () => {
  const ws = createTempWorkspace()
  const port = await getFreePort()
  const { server, url } = await startServer({
    portCandidates: [port],
    staticDir: ws.staticDir,
    userDataDir: ws.userDataDir
  })

  const origFetch = globalThis.fetch
  const CHUNK_SZ = 1048576
  const totalBytes = CHUNK_SZ + 32768
  const fullPayload = Buffer.alloc(totalBytes)
  for (let i = 0; i < totalBytes; i += 1) {
    fullPayload[i] = i % 251
  }

  const seenPlayerClients = []
  const seenCdnRequests = []

  try {
    globalThis.fetch = async (target, opts = {}) => {
      const targetStr = String(target)
      if (targetStr.startsWith(url)) {
        return origFetch(target, opts)
      }

      if (targetStr.startsWith('https://www.youtube.com/youtubei/v1/visitor_id')) {
        return new Response(JSON.stringify({ responseContext: { visitorData: 'CgtElecVisitor01' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      if (targetStr.startsWith('https://www.youtube.com/youtubei/v1/player')) {
        const parsed = JSON.parse(opts.body)
        const clientName = parsed?.context?.client?.clientName
        seenPlayerClients.push(clientName)
        if (clientName === 'VISIONOS') {
          return new Response(
            JSON.stringify({
              playabilityStatus: { status: 'OK' },
              videoDetails: { lengthSeconds: '220' },
              streamingData: {
                formats: [
                  {
                    itag: 18,
                    mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
                    contentLength: String(totalBytes),
                    url: 'https://cdn.example.test/visionos-18.mp4'
                  }
                ],
                adaptiveFormats: [
                  {
                    itag: 140,
                    mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                    bitrate: 128000,
                    contentLength: String(totalBytes),
                    url: 'https://cdn.example.test/visionos-140.m4a'
                  }
                ]
              }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response(
          JSON.stringify({
            playabilityStatus: { status: 'OK' },
            videoDetails: { lengthSeconds: '220' },
            streamingData: {
              formats: [
                {
                  itag: 18,
                  mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
                  contentLength: String(totalBytes),
                  url: `https://cdn.example.test/${clientName.toLowerCase()}-18.mp4`
                }
              ],
              adaptiveFormats: [
                {
                  itag: 140,
                  mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                  bitrate: 128000,
                  contentLength: String(totalBytes),
                  url: `https://cdn.example.test/${clientName.toLowerCase()}-140.m4a`
                }
              ]
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }

      if (targetStr.startsWith('https://cdn.example.test/')) {
        const rng = opts.headers?.Range || opts.headers?.range || ''
        seenCdnRequests.push({ url: targetStr, range: rng })
        if (targetStr.endsWith('visionos-140.m4a')) {
          return new Response('forbidden', { status: 403 })
        }
        const m = /^bytes=(\d+)-(\d+)$/.exec(rng)
        assert.ok(m, `Expected bounded Range header, got: ${rng}`)
        const s = Number(m[1])
        const e = Math.min(Number(m[2]), totalBytes - 1)
        return new Response(fullPayload.subarray(s, e + 1), {
          status: 206,
          headers: {
            'Content-Type': 'audio/mp4',
            'Content-Range': `bytes ${s}-${e}/${totalBytes}`,
            'Content-Length': String(e - s + 1)
          }
        })
      }

      throw new Error(`Unexpected upstream URL in test: ${targetStr}`)
    }

    // 1. First small-range request: picks itag 140, gets 403 on VISIONOS, skips VISIONOS to ANDROID, fetches window 0
    const r1 = await origFetch(`${url}/api/audio/ElecWinTst1`, {
      headers: { Range: 'bytes=0-65535' }
    })
    assert.equal(r1.status, 206)
    assert.equal(r1.headers.get('content-range'), `bytes 0-65535/${totalBytes}`)
    const b1 = Buffer.from(await r1.arrayBuffer())
    assert.deepEqual(b1, fullPayload.subarray(0, 65536))

    // 2. Second small-range request inside window 0: served from cached 1 MB window
    const r2 = await origFetch(`${url}/api/audio/ElecWinTst1`, {
      headers: { Range: 'bytes=65536-131071' }
    })
    assert.equal(r2.status, 206)
    assert.equal(r2.headers.get('content-range'), `bytes 65536-131071/${totalBytes}`)
    const b2 = Buffer.from(await r2.arrayBuffer())
    assert.deepEqual(b2, fullPayload.subarray(65536, 131072))

    // 3. Multi-window range spanning 1 MB boundary (window 0 -> window 1)
    const spanStart = CHUNK_SZ - 8192
    const spanEnd = CHUNK_SZ + 8191
    const r3 = await origFetch(`${url}/api/audio/ElecWinTst1`, {
      headers: { Range: `bytes=${spanStart}-${spanEnd}` }
    })
    assert.equal(r3.status, 206)
    assert.equal(r3.headers.get('content-range'), `bytes ${spanStart}-${spanEnd}/${totalBytes}`)
    const b3 = Buffer.from(await r3.arrayBuffer())
    assert.deepEqual(b3, fullPayload.subarray(spanStart, spanEnd + 1))

    assert.deepEqual(seenPlayerClients, ['VISIONOS', 'ANDROID'])
    assert.equal(
      seenCdnRequests.some((r) => r.url.includes('-18.mp4')),
      false
    )
    assert.equal(seenCdnRequests[0].url, 'https://cdn.example.test/visionos-140.m4a')
    assert.equal(seenCdnRequests[0].range, `bytes=0-${CHUNK_SZ - 1}`)

    const androidCdnRanges = seenCdnRequests
      .filter((r) => r.url === 'https://cdn.example.test/android-140.m4a')
      .map((r) => r.range)
    assert.ok(androidCdnRanges.includes(`bytes=0-${CHUNK_SZ - 1}`))
    assert.ok(androidCdnRanges.includes(`bytes=${CHUNK_SZ}-${totalBytes - 1}`))
    // Small subranges (0-65535, 65536-131071, spanStart-spanEnd) must never hit upstream directly
    assert.equal(androidCdnRanges.includes('bytes=0-65535'), false)
    assert.equal(androidCdnRanges.includes('bytes=65536-131071'), false)
    assert.equal(androidCdnRanges.includes(`bytes=${spanStart}-${spanEnd}`), false)
  } finally {
    globalThis.fetch = origFetch
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    fs.rmSync(ws.root, { recursive: true, force: true })
  }
})
