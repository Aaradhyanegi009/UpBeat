import test from 'node:test'
import assert from 'node:assert/strict'
import { resetStorage, withWindowStub } from './helpers/test-env.mjs'
import * as barrel from '../src/standaloneApi.js'
import {
  parseDurationText,
  getAudioSource,
  getCachedAudioSource,
  invalidateCachedAudioSource,
  resolveStandaloneAudio,
  prewarmTrack
} from '../src/services/audioResolver.js'
import { generateWithDirectGemini } from '../src/services/geminiClient.js'

const EXPECTED_BARREL_EXPORTS = [
  'AVAILABLE_CHARTS',
  'COMEDY_PODCAST_REGEX',
  'DEFAULT_SEED_IDS',
  'DEFAULT_YT_CHARTS_STATIONS',
  'DEVOTIONAL_RELIGIOUS_REGEX',
  'NON_MUSIC_GENERAL_REGEX',
  'NON_MUSIC_REGEX',
  'STRICT_VIDEO_ID_REGEX',
  'THIRTY_MINUTES_MS',
  'VERIFIED_MODELS',
  'advanceRotationCursor',
  'analyzeTasteDnaStandalone',
  'apiUrl',
  'browsePlaylistStandalone',
  'buildHybridRediscoverBlock',
  'callInnertube',
  'cleanTrackMetadataForLyrics',
  'clearGeminiCooldowns',
  'curateStandalone',
  'directSearchStandalone',
  'fetchListenTogetherFeed',
  'fetchOfficialYoutubeCharts',
  'fetchRelatedCompanionTracks',
  'fetchTrackExtendedMeta',
  'fetchTrackLyrics',
  'fisherYatesShuffle',
  'formatDurationSeconds',
  'generateWithDirectGemini',
  'getApiBase',
  'getAudioSource',
  'getCachedAudioSource',
  'getInitialDiscoveryBlocks',
  'getNativeLocalAudioBase',
  'getRotationCursor',
  'getStoredApiKey',
  'getStoredServerUrl',
  'getTrackDownloadUrl',
  'hasBackend',
  'importYouTubePlaylistStandalone',
  'invalidateCachedAudioSource',
  'isConfigured',
  'isNativeApp',
  'isStrictArtistName',
  'isStrictMusicTrack',
  'isValidMusicTrack',
  'loadBlockTracks',
  'openExternalUrl',
  'parseLrcLyrics',
  'prewarmTrack',
  'rerollDiscoveryBlock',
  'resolveRankedChartBlocks',
  'resolveStandaloneAudio',
  'sanitizeLocalMusicLibrary',
  'searchYouTubeMusicList',
  'searchYouTubeStandalone',
  'setStoredApiKey',
  'setStoredServerUrl'
]

test('standaloneApi barrel preserves exact public export surface', () => {
  const actualExports = Object.keys(barrel).sort()
  assert.deepEqual(actualExports, EXPECTED_BARREL_EXPORTS)
  for (const name of EXPECTED_BARREL_EXPORTS) {
    assert.notEqual(barrel[name], undefined, `Export ${name} should be defined`)
  }
})

test('parseDurationText parses m:ss, h:mm:ss, raw numbers, and invalid markers', () => {
  assert.equal(parseDurationText('3:45'), 225)
  assert.equal(parseDurationText('1:02:03'), 3723)
  assert.equal(parseDurationText('198'), 198)
  assert.equal(parseDurationText(240.4), 240)
  assert.equal(parseDurationText('--:--'), 0)
  assert.equal(parseDurationText(null), 0)
})

test('getAudioSource sends expected_duration to backend using parseDurationText', async () => {
  resetStorage()
  localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
  const requestedUrls = []
  const prevFetch = globalThis.fetch

  globalThis.fetch = async (url) => {
    requestedUrls.push(String(url))
    return {
      ok: true,
      json: async () => ({ duration: 215, video_id: 'dQw4w9WgXcQ' })
    }
  }

  try {
    const entry = await withWindowStub(() =>
      getAudioSource('dQw4w9WgXcQ', {
        title: 'Never Gonna Give You Up',
        artist: 'Rick Astley',
        duration_text: '3:35'
      })
    )

    assert.equal(requestedUrls.length, 1)
    assert.match(requestedUrls[0], /\/api\/audio-info\/dQw4w9WgXcQ\?/)
    assert.match(requestedUrls[0], /expected_duration=215/)
    assert.equal(entry.duration, 215)
    assert.match(entry.url, /\/api\/audio\/dQw4w9WgXcQ\?/)
  } finally {
    globalThis.fetch = prevFetch
    resetStorage()
  }
})

test('generateWithDirectGemini requires configured API key and parses mocked JSON', async () => {
  resetStorage()
  await assert.rejects(
    () => generateWithDirectGemini('test prompt'),
    /Add your Gemini API key in Settings/
  )

  barrel.setStoredApiKey('test-key-123')
  const prevFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      candidates: [{
        content: {
          parts: [{ text: '```json\n{"ok":true,"songs":["A","B"]}\n```' }]
        }
      }]
    })
  })

  try {
    const result = await generateWithDirectGemini('test prompt', 'gemini-2.5-flash')
    assert.equal(result.ok, true)
    assert.deepEqual(result.songs, ['A', 'B'])
    assert.equal(result.used_model, 'gemini-2.5-flash')
    assert.equal(result.is_fallback, false)
  } finally {
    globalThis.fetch = prevFetch
    resetStorage()
  }
})

test('prewarmTrack(track) pre-resolves full source, deduplicates in-flight/cached calls, and exposes getCachedAudioSource', async () => {
  resetStorage()
  localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
  const vid = 'pwTrack0001'
  assert.equal(getCachedAudioSource(vid), null)

  let fetchCount = 0
  let resolveFetch
  const pendingFetch = new Promise((r) => { resolveFetch = r })
  const seenUrls = []
  const prevFetch = globalThis.fetch

  globalThis.fetch = async (url) => {
    fetchCount++
    seenUrls.push(String(url))
    await pendingFetch
    return new Response(
      JSON.stringify({ duration: 245, video_id: vid }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }

  try {
    const track = {
      video_id: vid,
      title: 'Prewarm Song',
      artist: 'Prewarm Artist',
      duration_text: '4:05'
    }

    let p1
    let p2
    await withWindowStub(async () => {
      p1 = prewarmTrack(track)
      p2 = prewarmTrack(vid)
      assert.equal(p1, p2, 'concurrent prewarmTrack calls share the same in-flight Promise')
      resolveFetch()
      const [e1, e2] = await Promise.all([p1, p2])
      assert.ok(e1?.url)
      assert.equal(e1, e2)
      assert.equal(e1.duration, 245)
    })

    assert.equal(fetchCount, 1)
    assert.match(seenUrls[0], /expected_duration=245/)

    const syncCached = getCachedAudioSource(vid)
    assert.ok(syncCached?.url)
    assert.equal(syncCached.video_id, vid)

    // Subsequent prewarmTrack hits memory cache synchronously with zero extra fetches
    const e3 = await withWindowStub(() => prewarmTrack(track))
    assert.equal(e3, syncCached)
    assert.equal(fetchCount, 1)

    // Invalid video ID returns null cleanly without throwing
    assert.equal(await prewarmTrack('bad'), null)
    assert.equal(getCachedAudioSource('nonexistent1'), null)
  } finally {
    globalThis.fetch = prevFetch
    resetStorage()
  }
})

test('resolveStandaloneAudio uses VISIONOS with visitorData, refreshes on LOGIN_REQUIRED, and preserves headers via CapacitorHttp', async () => {
  const capCalls = []
  const vid = 'zVision0s01'

  try {
    await withWindowStub(async () => {
      globalThis.window.Capacitor = {
        isNativePlatform: () => true,
        Plugins: {
          CapacitorHttp: {
            request: async (opts) => {
              capCalls.push(opts)
              const url = String(opts.url)
              if (url.includes('/youtubei/v1/visitor_id')) {
                const count = capCalls.filter((c) => c.url.includes('visitor_id')).length
                return {
                  status: 200,
                  headers: {},
                  data: { responseContext: { visitorData: `CgtVisitorToken000${count}` } }
                }
              }
              if (url.includes('/youtubei/v1/player')) {
                const playerCalls = capCalls.filter((c) => c.url.includes('/player')).length
                if (playerCalls === 1) {
                  return {
                    status: 200,
                    headers: {},
                    data: { playabilityStatus: { status: 'LOGIN_REQUIRED' } }
                  }
                }
                return {
                  status: 200,
                  headers: {},
                  data: {
                    playabilityStatus: { status: 'OK' },
                    videoDetails: { lengthSeconds: '198', title: 'Vision Track', author: 'Test Artist' },
                    streamingData: {
                      adaptiveFormats: [
                        {
                          itag: 140,
                          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                          bitrate: 128000,
                          url: 'https://gv.test/visionos140.m4a?expire=9999999999'
                        }
                      ]
                    }
                  }
                }
              }
              if (url.includes('https://gv.test/visionos140.m4a') && opts.method === 'GET') {
                if (opts.headers?.Range === 'bytes=0-0') {
                  return {
                    status: 206,
                    headers: { 'content-range': 'bytes 0-0/2500000' },
                    data: ''
                  }
                }
                return { status: 206, headers: {}, data: '' }
              }
              return { status: 404, headers: {}, data: '' }
            }
          }
        }
      }

      const res = await resolveStandaloneAudio(vid, { title: 'Vision Track', artist: 'Test Artist', duration_text: '3:18' }, { bypassCache: true })
      assert.equal(res?.url, 'https://gv.test/visionos140.m4a?expire=9999999999')
      assert.equal(res?.duration, 198)
    })

    const playerReqs = capCalls.filter((c) => c.url.includes('/youtubei/v1/player'))
    assert.equal(playerReqs.length, 2)
    assert.equal(playerReqs[0].headers.Origin, 'https://www.youtube.com')
    assert.match(playerReqs[0].headers['User-Agent'], /Macintosh/)
    assert.match(playerReqs[1].headers['X-Goog-Visitor-Id'], /^CgtVisitorToken000/)
    const probeReqs = capCalls.filter((c) => String(c.url).includes('https://gv.test/visionos140.m4a'))
    assert.equal(probeReqs.length, 3)
    assert.equal(probeReqs[0].method, 'GET')
    assert.equal(probeReqs[0].headers.Range, 'bytes=0-0')
    assert.match(probeReqs[0].headers['User-Agent'], /Macintosh/)
    assert.ok(probeReqs.some((c) => c.headers.Range === 'bytes=1048576-1048576'))
    assert.ok(probeReqs.some((c) => c.headers.Range === 'bytes=2498976-2499999'))
  } finally {
    invalidateCachedAudioSource(vid)
    resetStorage()
  }
})

test('resolveStandaloneAudio falls back to JioSaavn m4a and getAudioSource deduplicates + expires stale entries', async () => {
  const prevFetch = globalThis.fetch
  const vid = 'saavnFb0001'
  const dedupeVid = 'dedupe00001'
  let resolveInfoFetch
  const infoPending = new Promise((r) => { resolveInfoFetch = r })
  let infoCalls = 0

  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes('/api/innertube')) {
      const parsed = JSON.parse(init?.body || '{}')
      if (parsed.endpoint === 'visitor_id') {
        return new Response(JSON.stringify({ responseContext: { visitorData: 'CgtWebVisitor0001' } }), { status: 200 })
      }
      if (parsed.endpoint === 'player') {
        return new Response(JSON.stringify({ playabilityStatus: { status: 'UNPLAYABLE' } }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }
    if (u.includes('saavn.sumit.co/api/search/songs')) {
      return new Response(
        JSON.stringify({
          data: {
            results: [
              {
                name: 'Baby Shark',
                duration: 136,
                artists: { primary: [{ name: 'Pinkfong' }] },
                downloadUrl: [
                  { quality: '96kbps', url: 'https://aac.saavncdn.com/low.mp4' },
                  { quality: '320kbps', url: 'https://aac.saavncdn.com/high.mp4?expire=1' }
                ]
              }
            ]
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (u.includes(`/api/audio-info/${dedupeVid}`)) {
      infoCalls++
      await infoPending
      return new Response(JSON.stringify({ url: `http://localhost:8000/api/audio/${dedupeVid}`, duration: 200 }), { status: 200 })
    }
    return new Response(JSON.stringify({}), { status: 404 })
  }

  try {
    await withWindowStub(async () => {
      const fb = await resolveStandaloneAudio(vid, { title: 'Baby Shark', artist: 'Pinkfong', duration_text: '2:16' }, { bypassCache: true })
      assert.equal(fb?.url, 'https://aac.saavncdn.com/high.mp4?expire=1')
      // Expired ?expire=1 parameter must fail cache lookup immediately
      assert.equal(getCachedAudioSource(vid), null)

      globalThis.localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
      const p1 = getAudioSource(dedupeVid, { title: 'Dedupe Song', artist: 'Artist' })
      const p2 = getAudioSource(dedupeVid, { title: 'Dedupe Song', artist: 'Artist' })
      resolveInfoFetch()
      const [r1, r2] = await Promise.all([p1, p2])
      assert.equal(infoCalls, 1)
      assert.equal(r1?.url, r2?.url)

      // bypassCache sends retry=1 directly to /api/audio-info so Edge/backend caches bypass stale streams
      const seenRetryUrls = []
      const prev2 = globalThis.fetch
      globalThis.fetch = async (url) => {
        seenRetryUrls.push(String(url))
        return new Response(JSON.stringify({ url: `http://localhost:8000/api/audio/${dedupeVid}?retry=1`, duration: 200 }), { status: 200 })
      }
      try {
        const retried = await getAudioSource(dedupeVid, { title: 'Dedupe Song', artist: 'Artist' }, { bypassCache: true })
        assert.match(seenRetryUrls[0], /\/api\/audio-info\/dedupe00001\?.*retry=1/)
        assert.match(retried?.url || '', /_r=\d+/)
        assert.doesNotMatch(retried?.url || '', /retry=1/)
      } finally {
        globalThis.fetch = prev2
      }
    })
  } finally {
    invalidateCachedAudioSource(vid)
    invalidateCachedAudioSource(dedupeVid)
    globalThis.fetch = prevFetch
    resetStorage()
  }
})

test('getAudioSource routes via UpBeatNative.getLocalAudioBaseUrl while hasBackend() remains false and invalidation clears cache', async () => {
  resetStorage()
  const vid = 'natProxy001'
  const prevFetch = globalThis.fetch
  const requestedUrls = []

  globalThis.fetch = async (url) => {
    requestedUrls.push(String(url))
    return new Response(
      JSON.stringify({ duration: 185, video_id: vid }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }

  try {
    await withWindowStub(async () => {
      globalThis.window.Capacitor = { isNativePlatform: () => true }
      globalThis.window.UpBeatNative = {
        getLocalAudioBaseUrl: () => '  http://127.0.0.1:48174/_ub_local/  '
      }

      assert.equal(barrel.hasBackend(), false)
      assert.equal(barrel.getNativeLocalAudioBase(), 'http://127.0.0.1:48174/_ub_local')

      const entry = await getAudioSource(vid, {
        title: 'Local Proxy Song',
        artist: 'Proxy Artist',
        duration_text: '3:05'
      })

      assert.equal(barrel.hasBackend(), false)
      assert.equal(requestedUrls.length, 1)
      assert.match(requestedUrls[0], /^http:\/\/127\.0\.0\.1:48174\/_ub_local\/api\/audio-info\/natProxy001\?/)
      assert.match(entry?.url || '', /^http:\/\/127\.0\.0\.1:48174\/_ub_local\/api\/audio\/natProxy001\?/)
      assert.equal(entry?.duration, 185)
      assert.equal(getCachedAudioSource(vid)?.url, entry?.url)

      invalidateCachedAudioSource(vid)
      assert.equal(getCachedAudioSource(vid), null)
    })
  } finally {
    invalidateCachedAudioSource(vid)
    globalThis.fetch = prevFetch
    resetStorage()
  }
})

test('probeStreamUrlNative rejects 1MB-throttled streams (403 on bytes=1048576-1048576) and falls back to ANDROID_VR', async () => {
  const capCalls = []
  const vid = 'zThrottle01'

  try {
    await withWindowStub(async () => {
      globalThis.window.Capacitor = {
        isNativePlatform: () => true,
        Plugins: {
          CapacitorHttp: {
            request: async (opts) => {
              capCalls.push(opts)
              const url = String(opts.url)
              if (url.includes('/youtubei/v1/visitor_id')) {
                return { status: 200, headers: {}, data: { responseContext: { visitorData: 'CgtVisitorThrottle1' } } }
              }
              if (url.includes('/youtubei/v1/player')) {
                const body = typeof opts.data === 'string' ? JSON.parse(opts.data) : opts.data
                const clientName = body?.context?.client?.clientName
                if (clientName === 'VISIONOS') {
                  return {
                    status: 200,
                    headers: {},
                    data: {
                      playabilityStatus: { status: 'OK' },
                      videoDetails: { lengthSeconds: '210', title: 'Throttle Song', author: 'Artist' },
                      streamingData: {
                        adaptiveFormats: [
                          {
                            itag: 140,
                            mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                            bitrate: 128000,
                            url: 'https://gv.test/throttled140.m4a?expire=9999999999'
                          }
                        ]
                      }
                    }
                  }
                }
                if (clientName === 'ANDROID_VR') {
                  return {
                    status: 200,
                    headers: {},
                    data: {
                      playabilityStatus: { status: 'OK' },
                      videoDetails: { lengthSeconds: '210', title: 'Throttle Song', author: 'Artist' },
                      streamingData: {
                        adaptiveFormats: [
                          {
                            itag: 140,
                            mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                            bitrate: 128000,
                            url: 'https://gv.test/vrHealthy140.m4a?expire=9999999999'
                          }
                        ]
                      }
                    }
                  }
                }
              }
              if (url.includes('https://gv.test/throttled140.m4a')) {
                if (opts.headers?.Range === 'bytes=0-0') {
                  return { status: 206, headers: { 'content-range': 'bytes 0-0/3500000' }, data: '' }
                }
                if (opts.headers?.Range === 'bytes=1048576-1048576') {
                  return { status: 403, headers: {}, data: '' }
                }
                return { status: 206, headers: {}, data: '' }
              }
              if (url.includes('https://gv.test/vrHealthy140.m4a')) {
                if (opts.headers?.Range === 'bytes=0-0') {
                  return { status: 206, headers: { 'content-range': 'bytes 0-0/3500000' }, data: '' }
                }
                return { status: 206, headers: {}, data: '' }
              }
              return { status: 404, headers: {}, data: '' }
            }
          }
        }
      }

      const res = await resolveStandaloneAudio(vid, { title: 'Throttle Song', artist: 'Artist' }, { bypassCache: true })
      assert.equal(res?.url, 'https://gv.test/vrHealthy140.m4a?expire=9999999999')
    })

    const playerClients = capCalls
      .filter((c) => c.url.includes('/youtubei/v1/player'))
      .map((c) => (typeof c.data === 'string' ? JSON.parse(c.data) : c.data)?.context?.client?.clientName)
    assert.deepEqual(playerClients, ['VISIONOS', 'ANDROID_VR'])
  } finally {
    invalidateCachedAudioSource(vid)
    resetStorage()
  }
})

test('resolveStandaloneAudio prefers verified itag 140 audio-only over itag 18 video and preserves visitorData across single-track invalidations', async () => {
  const capCalls = []
  const vid1 = 'zPref140001'
  const vid2 = 'zPref140002'
  invalidateCachedAudioSource(vid1, { clearVisitorData: true })

  try {
    await withWindowStub(async () => {
      globalThis.window.Capacitor = {
        isNativePlatform: () => true,
        Plugins: {
          CapacitorHttp: {
            request: async (opts) => {
              capCalls.push(opts)
              const url = String(opts.url)
              if (url.includes('/youtubei/v1/visitor_id')) {
                const count = capCalls.filter((c) => c.url.includes('visitor_id')).length
                return {
                  status: 200,
                  headers: {},
                  data: { responseContext: { visitorData: `CgtVisitorKeep00${count}` } }
                }
              }
              if (url.includes('/youtubei/v1/player')) {
                const body = typeof opts.data === 'string' ? JSON.parse(opts.data) : opts.data
                const v = body?.videoId
                return {
                  status: 200,
                  headers: {},
                  data: {
                    playabilityStatus: { status: 'OK' },
                    videoDetails: { lengthSeconds: '205', title: `Track ${v}`, author: 'Artist' },
                    streamingData: {
                      formats: [
                        {
                          itag: 18,
                          mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
                          bitrate: 500000,
                          url: `https://gv.test/${v}_prog18.mp4?expire=9999999999`
                        }
                      ],
                      adaptiveFormats: [
                        {
                          itag: 139,
                          mimeType: 'audio/mp4; codecs="mp4a.40.5"',
                          bitrate: 48000,
                          url: `https://gv.test/${v}_he139.m4a?expire=9999999999`
                        },
                        {
                          itag: 140,
                          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                          bitrate: 128000,
                          url: `https://gv.test/${v}_aac140.m4a?expire=9999999999`
                        }
                      ]
                    }
                  }
                }
              }
              if (url.includes('https://gv.test/')) {
                if (opts.headers?.Range === 'bytes=0-0') {
                  return { status: 206, headers: { 'content-range': 'bytes 0-0/2500000' }, data: '' }
                }
                return { status: 206, headers: {}, data: '' }
              }
              return { status: 404, headers: {}, data: '' }
            }
          }
        }
      }

      // First track: should pick itag 140 ahead of itag 18 and itag 139
      const res1 = await resolveStandaloneAudio(vid1, { title: 'Track 1', artist: 'Artist' }, { bypassCache: true })
      assert.equal(res1?.url, `https://gv.test/${vid1}_aac140.m4a?expire=9999999999`)

      // Single-track invalidation must NOT clear cachedVisitorData
      invalidateCachedAudioSource(vid1)
      const res2 = await resolveStandaloneAudio(vid2, { title: 'Track 2', artist: 'Artist' })
      assert.equal(res2?.url, `https://gv.test/${vid2}_aac140.m4a?expire=9999999999`)

      const visitorCallsBeforeClear = capCalls.filter((c) => c.url.includes('/youtubei/v1/visitor_id')).length
      assert.equal(visitorCallsBeforeClear, 1)

      // Explicit { clearVisitorData: true } clears cachedVisitorData and triggers fresh visitor_id fetch
      invalidateCachedAudioSource(vid2, { clearVisitorData: true })
      await resolveStandaloneAudio(vid2, { title: 'Track 2', artist: 'Artist' }, { bypassCache: true })
      const visitorCallsAfterClear = capCalls.filter((c) => c.url.includes('/youtubei/v1/visitor_id')).length
      assert.equal(visitorCallsAfterClear, 2)
    })
  } finally {
    invalidateCachedAudioSource(vid1, { clearVisitorData: true })
    invalidateCachedAudioSource(vid2, { clearVisitorData: true })
    resetStorage()
  }
})
