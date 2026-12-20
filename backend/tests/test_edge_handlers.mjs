import test from 'node:test'
import assert from 'node:assert/strict'
import innertubeHandler from '../../api/innertube.js'
import audioInfoHandler from '../../api/audio-info.js'
import audioHandler from '../../api/audio.js'
import socialHandler, { createSocialSessionToken } from '../../api/social.js'

const VISIONOS_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'
const IOS_UA = 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X; US)'
const ANDROID_UA =
  'com.google.android.youtube/20.10.38 (Linux; U; Android 14; en_US; Pixel 8 Build/UQ1A.240205.004) gzip'

test('api/innertube enforces endpoint and service allowlist and matches client headers', async () => {
  const badEndpoint = await innertubeHandler(
    new Request('https://upbeat.local/api/innertube', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: '../account', body: {}, service: 'music' })
    })
  )
  assert.equal(badEndpoint.status, 400)

  const badService = await innertubeHandler(
    new Request('https://upbeat.local/api/innertube', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: 'search', body: {}, service: 'evil' })
    })
  )
  assert.equal(badService.status, 400)

  const origFetch = globalThis.fetch
  let calledUrl = ''
  let calledHeaders = {}
  globalThis.fetch = async (url, opts = {}) => {
    calledUrl = String(url)
    calledHeaders = opts.headers || {}
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  try {
    const okRes = await innertubeHandler(
      new Request('https://upbeat.local/api/innertube', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: 'search', body: { query: 'test' }, service: 'music' })
      })
    )
    assert.equal(okRes.status, 200)
    assert.equal(calledUrl, 'https://music.youtube.com/youtubei/v1/search?prettyPrint=false')
    assert.equal(calledHeaders.Origin, 'https://music.youtube.com')
    assert.equal(calledHeaders.Referer, 'https://music.youtube.com')

    const visitorRes = await innertubeHandler(
      new Request('https://upbeat.local/api/innertube', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: 'visitor_id',
          service: 'youtube',
          visitorData: 'CgtSafeVisitor_123%3D',
          body: { context: { client: { clientName: 'VISIONOS', clientVersion: '1.02' } } }
        })
      })
    )
    assert.equal(visitorRes.status, 200)
    assert.equal(calledUrl, 'https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false')
    assert.equal(calledHeaders['User-Agent'], VISIONOS_UA)
    assert.equal(calledHeaders.Origin, 'https://www.youtube.com')
    assert.equal(calledHeaders['X-Youtube-Client-Name'], '101')
    assert.equal(calledHeaders['X-Youtube-Client-Version'], '1.02')
    assert.equal(calledHeaders['X-Goog-Visitor-Id'], 'CgtSafeVisitor_123%3D')

    const unsafeVisitorRes = await innertubeHandler(
      new Request('https://upbeat.local/api/innertube', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: 'player',
          service: 'youtube',
          visitorData: 'bad visitor value!',
          body: { context: { client: { clientName: 'VISIONOS' } } }
        })
      })
    )
    assert.equal(unsafeVisitorRes.status, 200)
    assert.equal(calledHeaders['X-Goog-Visitor-Id'], undefined)

    await innertubeHandler(
      new Request('https://upbeat.local/api/innertube', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: 'player',
          service: 'youtube',
          body: { context: { client: { clientName: 'ANDROID' } } }
        })
      })
    )
    assert.equal(calledHeaders['User-Agent'], ANDROID_UA)

    await innertubeHandler(
      new Request('https://upbeat.local/api/innertube', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: 'player',
          service: 'youtube',
          body: { context: { client: { clientName: 'IOS' } } }
        })
      })
    )
    assert.equal(calledHeaders['User-Agent'], IOS_UA)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('api/audio-info supports path & query params, HEAD, and avoids HE-AAC', async () => {
  const origFetch = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        playabilityStatus: { status: 'OK' },
        videoDetails: { lengthSeconds: '215', title: 'Drama', author: 'aespa' },
        streamingData: {
          adaptiveFormats: [
            { itag: 139, mimeType: 'audio/mp4; codecs="mp4a.40.5"', bitrate: 48000, url: 'https://gv.test/heaac' },
            { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, url: 'https://gv.test/aaclc' }
          ]
        }
      }),
      { status: 200 }
    )

  try {
    const pathRes = await audioInfoHandler(new Request('https://upbeat.local/api/audio-info/D8VEhcPeSlc'))
    assert.equal(pathRes.status, 200)
    assert.equal(pathRes.headers.get('Cache-Control'), 'private, no-store')
    const json = await pathRes.json()
    assert.equal(json.video_id, 'D8VEhcPeSlc')
    assert.equal(json.url, '/api/audio/D8VEhcPeSlc')
    assert.equal(json.direct_stream_url, 'https://gv.test/aaclc')

    const queryRes = await audioInfoHandler(new Request('https://upbeat.local/api/audio-info?id=D8VEhcPeSlc'))
    assert.equal(queryRes.status, 200)

    const headRes = await audioInfoHandler(
      new Request('https://upbeat.local/api/audio-info/D8VEhcPeSlc', { method: 'HEAD' })
    )
    assert.equal(headRes.status, 200)
    assert.equal(await headRes.text(), '')

    const badRes = await audioInfoHandler(new Request('https://upbeat.local/api/audio-info/bad'))
    assert.equal(badRes.status, 400)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('api/audio supports path & query, uses VISIONOS primary UA, handles HEAD, and never caches 403/500 as 200', async () => {
  const origFetch = globalThis.fetch
  const seenAudioUAs = []
  const seenPlayerHeaders = []
  let upstreamMode = 'ok'

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url)
    if (u.includes('youtubei/v1/visitor_id')) {
      return new Response(
        JSON.stringify({ responseContext: { visitorData: 'CgtEdgeVisitor01' } }),
        { status: 200 }
      )
    }
    if (u.includes('youtubei/v1/player')) {
      seenPlayerHeaders.push(opts.headers || {})
      return new Response(
        JSON.stringify({
          playabilityStatus: { status: 'OK' },
          videoDetails: { lengthSeconds: '200' },
          streamingData: {
            adaptiveFormats: [
              {
                itag: 140,
                mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                contentLength: '4',
                url: `https://gv.test/stream?expire=${Math.floor(Date.now() / 1000) + 3600}`
              }
            ]
          }
        }),
        { status: 200 }
      )
    }

    seenAudioUAs.push(opts.headers?.['User-Agent'])
    if (upstreamMode === 'fail') {
      return new Response('forbidden', { status: 403 })
    }
    return new Response('ABCD', {
      status: 206,
      headers: {
        'Content-Type': 'audio/mp4',
        'Content-Range': 'bytes 0-3/4',
        'Content-Length': '4'
      }
    })
  }

  try {
    // 1. Path param GET without Range -> 200 OK with matching VISIONOS UA & visitor headers
    const res200 = await audioHandler(new Request('https://upbeat.local/api/audio/8SbUC-UaAxE'))
    assert.equal(res200.status, 200)
    assert.equal(await res200.text(), 'ABCD')
    assert.equal(seenAudioUAs[0], VISIONOS_UA)
    assert.notEqual(seenAudioUAs[0], IOS_UA)
    assert.equal(seenPlayerHeaders[0].Origin, 'https://www.youtube.com')
    assert.equal(seenPlayerHeaders[0]['X-Youtube-Client-Name'], '101')
    assert.equal(seenPlayerHeaders[0]['X-Youtube-Client-Version'], '1.02')
    assert.equal(seenPlayerHeaders[0]['X-Goog-Visitor-Id'], 'CgtEdgeVisitor01')

    // 2. Query param GET with Range -> 206 Partial Content
    const res206 = await audioHandler(
      new Request('https://upbeat.local/api/audio?id=8SbUC-UaAxE', {
        headers: { Range: 'bytes=0-3' }
      })
    )
    assert.equal(res206.status, 206)
    assert.equal(res206.headers.get('Content-Range'), 'bytes 0-3/4')

    // 3. HEAD request -> empty body & Content-Length
    const headRes = await audioHandler(
      new Request('https://upbeat.local/api/audio/8SbUC-UaAxE', { method: 'HEAD' })
    )
    assert.equal(headRes.status, 200)
    assert.equal(headRes.headers.get('Content-Length'), '4')
    assert.equal(await headRes.text(), '')

    // 4. Upstream 403 failure MUST NOT return 200 OK or Cache-Control: max-age=3600
    upstreamMode = 'fail'
    const errRes = await audioHandler(new Request('https://upbeat.local/api/audio/8SbUC-UaAxE'))
    assert.equal(errRes.status, 502)
    assert.equal(errRes.headers.get('Cache-Control'), 'no-store')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('api/audio & api/audio-info support LOGIN_REQUIRED visitor refresh, ANDROID fallback, ?retry=1, and JioSaavn fallback', async () => {
  const origFetch = globalThis.fetch

  try {
    // 1. LOGIN_REQUIRED triggers visitorData force-refresh & VISIONOS retry, plus ?retry=1 bypasses streamCache
    let visitorCalls = 0
    let playerCalls = 0
    let streamHits = 0
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url)
      if (u.includes('youtubei/v1/visitor_id')) {
        visitorCalls += 1
        if (visitorCalls === 1) {
          // Force sw.js_data fallback on first call
          return new Response('err', { status: 500 })
        }
        return new Response(
          JSON.stringify({ responseContext: { visitorData: `CgtFreshVisitor_${visitorCalls}` } }),
          { status: 200 }
        )
      }
      if (u.includes('youtube.com/sw.js_data')) {
        return new Response(')]}\'\n["CgtSwJsVisitor_01"]', { status: 200 })
      }
      if (u.includes('youtubei/v1/player')) {
        playerCalls += 1
        const body = JSON.parse(opts.body)
        if (playerCalls === 1) {
          assert.equal(body.context.client.clientName, 'VISIONOS')
          assert.equal(opts.headers['X-Goog-Visitor-Id'], 'CgtSwJsVisitor_01')
          return new Response(JSON.stringify({ playabilityStatus: { status: 'LOGIN_REQUIRED' } }), {
            status: 200
          })
        }
        assert.equal(body.context.client.clientName, 'VISIONOS')
        assert.equal(opts.headers['X-Goog-Visitor-Id'], `CgtFreshVisitor_${visitorCalls}`)
        return new Response(
          JSON.stringify({
            playabilityStatus: { status: 'OK' },
            videoDetails: { lengthSeconds: '195' },
            streamingData: {
              adaptiveFormats: [
                {
                  itag: 140,
                  mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                  contentLength: '5',
                  url: `https://gv.test/v_stream_${playerCalls}?expire=${Math.floor(Date.now() / 1000) + 3600}`
                }
              ]
            }
          }),
          { status: 200 }
        )
      }
      streamHits += 1
      return new Response(`DATA_${playerCalls}`, {
        status: 200,
        headers: { 'Content-Type': 'audio/mp4', 'Content-Length': '6' }
      })
    }

    const r1 = await audioHandler(new Request('https://upbeat.local/api/audio/VisLogin001'))
    assert.equal(r1.status, 200)
    assert.equal(await r1.text(), 'DATA_2')
    assert.equal(visitorCalls, 2)
    assert.equal(playerCalls, 2)

    // Cached hit (no new player or visitor calls)
    const rCached = await audioHandler(new Request('https://upbeat.local/api/audio/VisLogin001'))
    assert.equal(rCached.status, 200)
    assert.equal(await rCached.text(), 'DATA_2')
    assert.equal(playerCalls, 2)

    // ?retry=1 bypasses streamCache AND resets visitorData
    const rRetry = await audioHandler(new Request('https://upbeat.local/api/audio/VisLogin001?retry=1'))
    assert.equal(rRetry.status, 200)
    assert.equal(await rRetry.text(), 'DATA_3')
    assert.equal(visitorCalls, 3)
    assert.equal(playerCalls, 3)
    assert.equal(streamHits, 3)

    // 2. ANDROID fallback when VISIONOS fails
    const seenClients = []
    let fallbackAudioUa = ''
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url)
      if (u.includes('youtubei/v1/visitor_id')) {
        return new Response(JSON.stringify({ responseContext: { visitorData: 'CgtKeepVisitor_99' } }), {
          status: 200
        })
      }
      if (u.includes('youtubei/v1/player')) {
        const body = JSON.parse(opts.body)
        seenClients.push(body.context.client.clientName)
        if (body.context.client.clientName === 'VISIONOS') {
          return new Response(JSON.stringify({ playabilityStatus: { status: 'UNPLAYABLE' } }), { status: 200 })
        }
        return new Response(
          JSON.stringify({
            playabilityStatus: { status: 'OK' },
            videoDetails: { lengthSeconds: '180' },
            streamingData: {
              formats: [
                {
                  itag: 18,
                  mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
                  contentLength: '7',
                  url: `https://gv.test/android_18?expire=${Math.floor(Date.now() / 1000) + 3600}`
                }
              ]
            }
          }),
          { status: 200 }
        )
      }
      fallbackAudioUa = opts.headers['User-Agent']
      return new Response('ANDROID', { status: 200, headers: { 'Content-Type': 'audio/mp4' } })
    }

    const rFallback = await audioHandler(new Request('https://upbeat.local/api/audio/AndFb000001?retry=1'))
    assert.equal(rFallback.status, 200)
    assert.equal(await rFallback.text(), 'ANDROID')
    assert.deepEqual(seenClients, ['VISIONOS', 'ANDROID'])
    assert.equal(fallbackAudioUa, ANDROID_UA)

    // 3. JioSaavn 320kbps AAC fallback in api/audio-info.js & api/audio.js when all YT clients fail
    let oembedCalls = 0
    let saavnCalls = 0
    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.includes('youtubei/v1/visitor_id')) {
        return new Response(JSON.stringify({ responseContext: { visitorData: 'CgtJioVisitor_01' } }), {
          status: 200
        })
      }
      if (u.includes('youtubei/v1/player')) {
        return new Response(JSON.stringify({ playabilityStatus: { status: 'UNPLAYABLE' } }), {
          status: 200
        })
      }
      if (u.startsWith('https://www.youtube.com/oembed')) {
        oembedCalls += 1
        return new Response(
          JSON.stringify({ title: 'Starboy (Official Video)', author_name: 'The Weeknd - Topic' }),
          { status: 200 }
        )
      }
      if (u.startsWith('https://saavn.sumit.co/api/search/songs')) {
        saavnCalls += 1
        return new Response(
          JSON.stringify({
            data: {
              results: [
                {
                  name: 'Starboy (Karaoke Version)',
                  duration: 230,
                  artists: { primary: [{ name: 'The Weeknd' }] },
                  downloadUrl: [{ quality: '320kbps', url: 'https://saavn.test/karaoke.mp4' }]
                },
                {
                  name: 'Starboy',
                  duration: 60,
                  artists: { primary: [{ name: 'The Weeknd' }] },
                  downloadUrl: [{ quality: '320kbps', url: 'https://saavn.test/wrong_dur.mp4' }]
                },
                {
                  name: 'Starboy',
                  duration: 230,
                  artists: { primary: [{ name: 'The Weeknd' }] },
                  downloadUrl: [
                    { quality: '96kbps', url: 'https://saavn.test/96.mp4' },
                    { quality: '320kbps', url: 'https://saavn.test/starboy_320.mp4' }
                  ]
                }
              ]
            }
          }),
          { status: 200 }
        )
      }
      if (u === 'https://saavn.test/starboy_320.mp4') {
        return new Response('SAAVN_AAC', {
          status: 200,
          headers: { 'Content-Type': 'audio/mp4', 'Content-Length': '9' }
        })
      }
      throw new Error(`Unexpected URL: ${u}`)
    }

    const infoFbRes = await audioInfoHandler(
      new Request('https://upbeat.local/api/audio-info/JioFallback?expected_duration=230')
    )
    assert.equal(infoFbRes.status, 200)
    const infoFbJson = await infoFbRes.json()
    assert.equal(infoFbJson.direct_stream_url, 'https://saavn.test/starboy_320.mp4')
    assert.equal(infoFbJson.duration, 230)
    assert.equal(oembedCalls, 1)
    assert.equal(saavnCalls, 1)

    const audioFbRes = await audioHandler(
      new Request(
        'https://upbeat.local/api/audio/JioFallback?title=Starboy&artist=The%20Weeknd&expected_duration=230&retry=1'
      )
    )
    assert.equal(audioFbRes.status, 200)
    assert.equal(await audioFbRes.text(), 'SAAVN_AAC')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('api/social retains packets across polls and filters strictly by since cursor', async () => {
  globalThis.__UPBEAT_SOCIAL_BOX__?.clear?.()
  const p1 = await socialHandler(
    new Request('https://upbeat.local/api/social', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'push',
        toId: 'abc123',
        packet: { msgId: 'pkt-1', type: 'PING', from: { friendCode: 'xyz999', name: 'Peer' } }
      })
    })
  )
  const j1 = await p1.json()
  assert.equal(j1.ok, true)

  // First tab polls since=0 -> gets pkt-1
  const tab1Poll = await (await socialHandler(new Request('https://upbeat.local/api/social?id=UP-ABC123&since=0'))).json()
  assert.equal(tab1Poll.inbox.length, 1)
  assert.equal(tab1Poll.inbox[0].msgId, 'pkt-1')

  // Second tab polling since=0 STILL gets pkt-1 (no destructive drain!)
  const tab2Poll = await (await socialHandler(new Request('https://upbeat.local/api/social?id=ABC123&since=0'))).json()
  assert.equal(tab2Poll.inbox.length, 1)

  // Subsequent poll with since=tab1Poll.serverTs returns 0 packets
  const tab1Next = await (
    await socialHandler(new Request(`https://upbeat.local/api/social?id=UP-ABC123&since=${tab1Poll.serverTs}`))
  ).json()
  assert.equal(tab1Next.inbox.length, 0)

  // Second push in same millisecond gets monotonic serverTs > tab1Poll.serverTs
  await socialHandler(
    new Request('https://upbeat.local/api/social', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'push',
        toId: 'UP-ABC123',
        packet: { msgId: 'pkt-2', type: 'PONG' }
      })
    })
  )
  const postPoll = await (
    await socialHandler(
      new Request('https://upbeat.local/api/social', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'poll', friendCode: 'abc123', since: tab1Poll.serverTs })
      })
    )
  ).json()
  assert.deepEqual(
    postPoll.inbox.map((m) => m.msgId),
    ['pkt-2']
  )
})

test('api/social supports Jam room relay, Upstash/Vercel KV REST backing, and UPBEAT_SOCIAL_SECRET HMAC guard', async () => {
  globalThis.__UPBEAT_SOCIAL_BOX__?.clear?.()
  globalThis.__UPBEAT_JAM_ROOMS__?.clear?.()

  // 1. In-memory Jam room relay via POST room_send / room_poll and GET ?roomCode=
  const rSend = await socialHandler(
    new Request('https://upbeat.local/api/social', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'room_send',
        roomCode: 'jam-4242',
        packet: { _packetId: 'room-p1', type: 'PLAY', position: 12 }
      })
    })
  )
  assert.equal(rSend.status, 200)
  const rSendJson = await rSend.json()
  assert.equal(rSendJson.ok, true)
  assert.equal(rSendJson.roomCode, 'JAM-4242')

  const rPollGet = await (
    await socialHandler(new Request('https://upbeat.local/api/social?roomCode=JAM-4242&since=0'))
  ).json()
  assert.equal(rPollGet.events.length, 1)
  assert.equal(rPollGet.packets[0]._packetId, 'room-p1')

  const rPollPost = await (
    await socialHandler(
      new Request('https://upbeat.local/api/social', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'room_poll', roomCode: 'JAM-4242', since: rPollGet.serverTs })
      })
    )
  ).json()
  assert.equal(rPollPost.events.length, 0)

  // 2. Mocked Upstash/Vercel KV REST store isolates across empty in-memory maps
  const kvStore = new Map()
  const kvTtls = new Map()
  const origFetch = globalThis.fetch
  const origEnv = {
    KV_REST_API_URL: process.env.KV_REST_API_URL,
    KV_REST_API_TOKEN: process.env.KV_REST_API_TOKEN,
    UPBEAT_SOCIAL_SECRET: process.env.UPBEAT_SOCIAL_SECRET
  }

  globalThis.__UPBEAT_SOCIAL_BOX__?.clear?.()
  globalThis.__UPBEAT_JAM_ROOMS__?.clear?.()
  process.env.KV_REST_API_URL = 'https://kv.upstash.test'
  process.env.KV_REST_API_TOKEN = 'edge-kv-token'

  globalThis.fetch = async (url, opts = {}) => {
    assert.equal(String(url), 'https://kv.upstash.test')
    assert.equal(opts.headers?.Authorization, 'Bearer edge-kv-token')
    const cmd = JSON.parse(opts.body)
    const op = String(cmd[0]).toUpperCase()
    if (op === 'GET') {
      return new Response(JSON.stringify({ result: kvStore.get(cmd[1]) ?? null }), { status: 200 })
    }
    if (op === 'MGET') {
      return new Response(JSON.stringify({ result: cmd.slice(1).map((k) => kvStore.get(k) ?? null) }), {
        status: 200
      })
    }
    if (op === 'SET') {
      kvStore.set(cmd[1], cmd[2])
      if (String(cmd[3]).toUpperCase() === 'EX') kvTtls.set(cmd[1], Number(cmd[4]))
      return new Response(JSON.stringify({ result: 'OK' }), { status: 200 })
    }
    return new Response(JSON.stringify({ error: 'unsupported' }), { status: 400 })
  }

  try {
    const kvPush = await (
      await socialHandler(
        new Request('https://upbeat.local/api/social', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'push',
            toId: 'UP-KV0001',
            packet: { msgId: 'kv-pkt-1', type: 'HELLO', from: { friendCode: 'UP-KV0002', name: 'KV Peer' } }
          })
        })
      )
    ).json()
    assert.equal(kvPush.ok, true)
    assert.equal(globalThis.__UPBEAT_SOCIAL_BOX__.size, 0)
    assert.equal(kvTtls.get('upbeat:social:box:UP-KV0001'), 900)

    const kvPoll = await (
      await socialHandler(new Request('https://upbeat.local/api/social?id=UP-KV0001&friends=UP-KV0002&since=0'))
    ).json()
    assert.equal(kvPoll.inbox.length, 1)
    assert.equal(kvPoll.inbox[0].msgId, 'kv-pkt-1')
    assert.equal(kvPoll.friends[0].online, true)

    await socialHandler(
      new Request('https://upbeat.local/api/social', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'room_send',
          roomCode: 'JAM-KV01',
          packet: { _packetId: 'kv-rp1', type: 'SYNC' }
        })
      })
    )
    assert.equal(kvTtls.get('upbeat:jam:room:JAM-KV01'), 7200)
    const kvRoomPoll = await (
      await socialHandler(new Request('https://upbeat.local/api/social?roomCode=JAM-KV01&since=0'))
    ).json()
    assert.equal(kvRoomPoll.events.length, 1)
    assert.equal(kvRoomPoll.events[0]._packetId, 'kv-rp1')

    // 3. Optional UPBEAT_SOCIAL_SECRET HMAC session token guard + CORS header check
    const optRes = await socialHandler(new Request('https://upbeat.local/api/social', { method: 'OPTIONS' }))
    assert.equal(optRes.status, 204)
    assert.match(optRes.headers.get('Access-Control-Allow-Headers') || '', /X-UpBeat-Session/)

    const secret = 'edge-social-hmac-secret'
    process.env.UPBEAT_SOCIAL_SECRET = secret
    const validToken = await createSocialSessionToken(
      { sub: 'UP-KV0001', exp: Date.now() + 60_000 },
      secret
    )
    const expiredToken = await createSocialSessionToken(
      { sub: 'UP-KV0001', exp: Date.now() - 5_000 },
      secret
    )

    const unauthRes = await socialHandler(new Request('https://upbeat.local/api/social?id=UP-KV0001&since=0'))
    assert.equal(unauthRes.status, 401)

    const expiredRes = await socialHandler(
      new Request('https://upbeat.local/api/social?id=UP-KV0001&since=0', {
        headers: { 'X-UpBeat-Session': expiredToken }
      })
    )
    assert.equal(expiredRes.status, 401)

    const mismatchRes = await socialHandler(
      new Request('https://upbeat.local/api/social?id=UP-OTHER9&since=0', {
        headers: { 'X-UpBeat-Session': validToken }
      })
    )
    assert.equal(mismatchRes.status, 403)

    const authOkRes = await socialHandler(
      new Request('https://upbeat.local/api/social?id=UP-KV0001&since=0', {
        headers: { 'X-UpBeat-Session': validToken }
      })
    )
    assert.equal(authOkRes.status, 200)
    const authOkJson = await authOkRes.json()
    assert.equal(authOkJson.inbox.length, 1)
  } finally {
    globalThis.fetch = origFetch
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('api/audio preserves 206 status on partial subrange without client Range and sets Vary: Range', async () => {
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('youtubei/v1/visitor_id')) {
      return new Response(JSON.stringify({ responseContext: { visitorData: 'CgtEdgeVisitorPartial01' } }), { status: 200 })
    }
    if (u.includes('youtubei/v1/player')) {
      return new Response(
        JSON.stringify({
          playabilityStatus: { status: 'OK' },
          videoDetails: { lengthSeconds: '190' },
          streamingData: {
            adaptiveFormats: [
              {
                itag: 140,
                mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                contentLength: '100',
                url: `https://gv.test/partial?expire=${Math.floor(Date.now() / 1000) + 3600}`
              }
            ]
          }
        }),
        { status: 200 }
      )
    }
    return new Response('PART', {
      status: 206,
      headers: {
        'Content-Type': 'audio/mp4',
        'Content-Range': 'bytes 0-3/100',
        'Content-Length': '4'
      }
    })
  }

  try {
    const res = await audioHandler(new Request('https://upbeat.local/api/audio/kJQP7kiw5Fk'))
    assert.equal(res.status, 206)
    assert.equal(res.headers.get('Vary'), 'Range')
    assert.equal(res.headers.get('Content-Range'), 'bytes 0-3/100')
    assert.equal(await res.text(), 'PART')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('api/audio prefers itag 140 over itag 18, keeps body signal active after headers, and skips 403 VISIONOS client via skipClients', async () => {
  const origFetch = globalThis.fetch
  const seenPlayerClients = []
  const seenAudioUrls = []
  let capturedBodySignal = null
  let abortedAfterHeaders = false

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url)
    if (u.includes('youtubei/v1/visitor_id')) {
      return new Response(JSON.stringify({ responseContext: { visitorData: 'CgtEdgeSkipVis01' } }), { status: 200 })
    }
    if (u.includes('youtubei/v1/player')) {
      const parsed = JSON.parse(opts.body)
      const clientName = parsed?.context?.client?.clientName
      seenPlayerClients.push(clientName)
      const exp = Math.floor(Date.now() / 1000) + 3600
      if (clientName === 'VISIONOS') {
        return new Response(
          JSON.stringify({
            playabilityStatus: { status: 'OK' },
            videoDetails: { lengthSeconds: '210' },
            streamingData: {
              formats: [
                {
                  itag: 18,
                  mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
                  contentLength: '900',
                  url: `https://gv.test/visionos-18?expire=${exp}`
                }
              ],
              adaptiveFormats: [
                {
                  itag: 140,
                  mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                  bitrate: 128000,
                  contentLength: '12',
                  url: `https://gv.test/visionos-140?expire=${exp}`
                }
              ]
            }
          }),
          { status: 200 }
        )
      }
      if (clientName === 'ANDROID') {
        return new Response(JSON.stringify({ playabilityStatus: { status: 'UNPLAYABLE' } }), { status: 200 })
      }
      if (clientName === 'IOS') {
        return new Response(JSON.stringify({ playabilityStatus: { status: 'UNPLAYABLE' } }), { status: 200 })
      }
      if (clientName === 'ANDROID_VR') {
        return new Response(
          JSON.stringify({
            playabilityStatus: { status: 'OK' },
            videoDetails: { lengthSeconds: '210' },
            streamingData: {
              formats: [
                {
                  itag: 18,
                  mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
                  contentLength: '900',
                  url: `https://gv.test/vr-18?expire=${exp}`
                }
              ],
              adaptiveFormats: [
                {
                  itag: 140,
                  mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                  bitrate: 128000,
                  contentLength: '12',
                  url: `https://gv.test/vr-140?expire=${exp}`
                }
              ]
            }
          }),
          { status: 200 }
        )
      }
    }

    seenAudioUrls.push(u)
    if (u.includes('visionos-140')) {
      return new Response('forbidden', { status: 403 })
    }
    capturedBodySignal = opts.signal
    if (capturedBodySignal) {
      capturedBodySignal.addEventListener('abort', () => {
        abortedAfterHeaders = true
      })
    }
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('EDGE_'))
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode('VR_140'))
          controller.close()
        }, 20)
      }
    })
    return new Response(stream, {
      status: 206,
      headers: {
        'Content-Type': 'audio/mp4',
        'Content-Range': 'bytes 0-10/11',
        'Content-Length': '11'
      }
    })
  }

  try {
    const res = await audioHandler(new Request('https://upbeat.local/api/audio/EdgeSkipVr1'))
    assert.equal(res.status, 200)
    assert.equal(await res.text(), 'EDGE_VR_140')
    // Preferred itag 140 over itag 18 on both VISIONOS and ANDROID_VR
    assert.equal(seenAudioUrls.some((u) => u.includes('-18')), false)
    assert.equal(seenAudioUrls.length, 2)
    assert.match(seenAudioUrls[0], /visionos-140/)
    assert.match(seenAudioUrls[1], /vr-140/)
    // Skipped failing VISIONOS client via skipClients on retry and advanced through to ANDROID_VR
    assert.deepEqual(seenPlayerClients, ['VISIONOS', 'ANDROID', 'IOS', 'ANDROID_VR'])
    // Header timeout signal must not abort body streaming after headers resolve
    assert.ok(capturedBodySignal)
    assert.equal(capturedBodySignal.aborted, false)
    assert.equal(abortedAfterHeaders, false)
  } finally {
    globalThis.fetch = origFetch
  }
})
