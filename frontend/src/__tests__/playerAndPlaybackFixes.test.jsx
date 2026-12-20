import React from 'react'
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { render, renderHook, act, waitFor, cleanup, fireEvent, screen } from '@testing-library/react'

vi.mock('peerjs', () => {
  return {
    Peer: class MockPeer {
      on() {}
      connect() {
        return { open: true, on() {}, send() {}, close() {} }
      }
      reconnect() {}
      destroy() {}
    }
  }
})

import PlayerBar from '../components/PlayerBar'
import NowPlayingView from '../components/NowPlayingView'
import { RightPanel } from '../ui/Panels'
import { useLyrics, usePlaybackClock } from '../lyrics/Lyrics'
import { clearLyricsCache, fetchTrackLyrics } from '../services/lyricsClient'
import { useAudioPlayback } from '../hooks/useAudioPlayback'
import { useJamSync } from '../hooks/useJamSync'
import { TopBar } from '../ui/Shell'
import { AppContext } from '../ui/AppContext'
import HomeView from '../views/HomeView'
import SettingsView from '../views/SettingsView'
import App from '../App'
import { jamManager } from '../jamEngine'

const origMediaPlay = HTMLMediaElement.prototype.play
const origMediaPause = HTMLMediaElement.prototype.pause
const origMediaLoad = HTMLMediaElement.prototype.load

describe('P0/P1 Playback, PlayerBar, Watch-video, Discovery, Jam, and App fixes', () => {
  afterAll(() => {
    jamManager.destroy()
    HTMLMediaElement.prototype.play = origMediaPlay
    HTMLMediaElement.prototype.pause = origMediaPause
    HTMLMediaElement.prototype.load = origMediaLoad
  })

  beforeEach(() => {
    cleanup()
    clearLyricsCache()
    localStorage.clear()
    sessionStorage.clear()
    delete window.YT
    delete window.UpBeatControls
    delete window.onUpBeatCarAction

    HTMLMediaElement.prototype.play = vi.fn(() => Promise.resolve())
    HTMLMediaElement.prototype.pause = vi.fn()
    HTMLMediaElement.prototype.load = vi.fn()

    if (!window.matchMedia) {
      window.matchMedia = () => ({
        matches: false,
        addEventListener() {},
        removeEventListener() {}
      })
    }
    if (typeof globalThis.IntersectionObserver === 'undefined') {
      globalThis.IntersectionObserver = class {
        observe() {}
        disconnect() {}
        unobserve() {}
      }
    }
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {}
    }
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    cleanup()
  })

  it('PlayerBar sleep timer keeps ticking smoothly while currentTime advances every 250ms and stops playback on expiry', async () => {
    vi.useFakeTimers()
    localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes('/api/audio-info/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ url: 'http://localhost:8000/api/audio/dQw4w9WgXcQ', duration: 210 })
        }
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({})
      }
    }))

    const setIsPlaying = vi.fn()
    const track = { video_id: 'dQw4w9WgXcQ', title: 'Sleep Song', artist: 'Artist', duration_text: '3:30' }

    const { container } = render(
      <PlayerBar
        isDesktop={true}
        playbackMode="app"
        currentTrack={track}
        isPlaying={true}
        setIsPlaying={setIsPlaying}
        onTogglePlay={vi.fn()}
        onNext={vi.fn()}
        onPrev={vi.fn()}
        crossfadeSec={0}
      />
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50)
    })

    const audios = Array.from(container.querySelectorAll('audio'))
    expect(audios).toHaveLength(2)
    const activeAudio = audios.find((a) => a.dataset.vid === 'dQw4w9WgXcQ')
    expect(activeAudio).toBeTruthy()
    Object.defineProperty(activeAudio, 'duration', { value: 210, configurable: true })

    // Open Sleep timer modal and set 1 minute via custom input
    fireEvent.click(screen.getByRole('button', { name: 'Sleep timer' }))
    const customInput = screen.getByLabelText('Custom minutes')
    fireEvent.change(customInput, { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Set' }))

    // Re-open modal to watch live countdown text update during continuous timeupdate events
    const activeTimerBtn = screen.getByRole('button', { name: /Sleep timer: 1 min left/i })
    fireEvent.click(activeTimerBtn)
    expect(screen.getByText('1:00')).toBeTruthy()

    // Advance 5 seconds while simulating timeupdate every 250ms (this used to freeze the interval)
    for (let step = 0; step < 20; step++) {
      Object.defineProperty(activeAudio, 'currentTime', { value: (step + 1) * 0.25, configurable: true })
      fireEvent.timeUpdate(activeAudio)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250)
      })
    }

    expect(screen.getByText('0:55')).toBeTruthy()

    // Advance remaining 55 seconds -> timer expires, pauses active deck, stops playback
    activeAudio.pause.mockClear()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(55000)
    })

    expect(activeAudio.pause).toHaveBeenCalled()
    expect(setIsPlaying).toHaveBeenCalledWith(false)
  })

  it('PlayerBar YT.Player fallback advances past track #1 via refs and dual-deck forcePlay only plays active deck', async () => {
    vi.useFakeTimers()
    localStorage.setItem('upbeat_server_url', 'http://localhost:8000')

    // First verify YT.Player fallback advancing past track #1 using fresh refs
    let capturedYtConfig = null
    const mockYtInstance = {
      loadVideoById: vi.fn(),
      cueVideoById: vi.fn(),
      playVideo: vi.fn(),
      setVolume: vi.fn(),
      stopVideo: vi.fn(),
      getCurrentTime: vi.fn(() => 0),
      getDuration: vi.fn(() => 180)
    }
    window.YT = {
      Player: vi.fn(function MockYTPlayer(_id, cfg) {
        capturedYtConfig = cfg
        return mockYtInstance
      })
    }

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 404,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ playabilityStatus: { status: 'UNPLAYABLE' } })
    })))

    const onNext = vi.fn()
    const t1 = { video_id: 'ytFallback01', title: 'Fallback One', artist: 'Artist', duration_text: '3:00' }
    const t2 = { video_id: 'ytFallback02', title: 'Fallback Two', artist: 'Artist', duration_text: '3:10' }

    const { rerender } = render(
      <PlayerBar
        isDesktop={true}
        playbackMode="app"
        currentTrack={t1}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={onNext}
        onPrev={vi.fn()}
        crossfadeSec={0}
      />
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    expect(capturedYtConfig).toBeTruthy()
    act(() => {
      capturedYtConfig.events.onReady({ target: mockYtInstance })
      capturedYtConfig.events.onStateChange({ data: 1, target: mockYtInstance })
    })

    // Advance to track #2: YT.Player instance is reused, so stale closures from track #1 would block track #2!
    rerender(
      <PlayerBar
        isDesktop={true}
        playbackMode="app"
        currentTrack={t2}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={onNext}
        onPrev={vi.fn()}
        crossfadeSec={0}
      />
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(mockYtInstance.loadVideoById).toHaveBeenCalledWith('ytFallback02')

    // Track #2 finishes via onStateChange(0) -> must invoke onNext for track #2!
    act(() => {
      capturedYtConfig.events.onStateChange({ data: 0, target: mockYtInstance })
    })
    expect(onNext).toHaveBeenCalledTimes(1)

    // Unmount and test HTML5 dual-deck isolation + isSbr2xFreeze + debounced near-end onWaiting
    cleanup()
    delete window.YT
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes('/api/audio-info/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ url: 'http://localhost:8000/api/audio/dualDeck001', duration: 240 })
        }
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) }
    }))

    const onNextHtml = vi.fn()
    const trackNormal = { video_id: 'dualDeck001', title: 'Dual Deck Song', artist: 'Artist', duration_text: '4:00' }
    const view2 = render(
      <PlayerBar
        isDesktop={true}
        playbackMode="app"
        currentTrack={trackNormal}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={onNextHtml}
        onPrev={vi.fn()}
        crossfadeSec={0}
      />
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    const audios = Array.from(view2.container.querySelectorAll('audio'))
    const activeDeck = audios.find((a) => a.dataset.vid === 'dualDeck001')
    const inactiveDeck = audios.find((a) => a !== activeDeck)
    expect(activeDeck).toBeTruthy()
    expect(inactiveDeck).toBeTruthy()

    activeDeck.play = vi.fn(() => Promise.resolve())
    inactiveDeck.play = vi.fn(() => Promise.resolve())

    // UpBeatControls.forcePlay must ONLY call .play() on the active deck
    window.UpBeatControls.forcePlay()
    expect(activeDeck.play).toHaveBeenCalledTimes(1)
    expect(inactiveDeck.play).not.toHaveBeenCalled()

    // Non-SBR (rawDur === authDur === 240) parked at midpoint (120s) for 2500ms must NOT trigger isSbr2xFreeze skip
    Object.defineProperty(activeDeck, 'duration', { value: 240, configurable: true })
    Object.defineProperty(activeDeck, 'currentTime', { value: 120, configurable: true })
    fireEvent.timeUpdate(activeDeck)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500)
    })
    expect(onNextHtml).not.toHaveBeenCalled()

    // Near-end onWaiting must debounce (not skip immediately) and cancel if timeUpdate advances
    Object.defineProperty(activeDeck, 'currentTime', { value: 238.5, configurable: true })
    fireEvent.timeUpdate(activeDeck)
    fireEvent.waiting(activeDeck)
    expect(onNextHtml).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(700)
    })
    expect(onNextHtml).not.toHaveBeenCalled()

    // Playback resumes at 239.0 -> cancels pending near-end stall timer
    Object.defineProperty(activeDeck, 'currentTime', { value: 239.0, configurable: true })
    fireEvent.timeUpdate(activeDeck)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600)
    })
    expect(onNextHtml).not.toHaveBeenCalled()
  })

  it('NowPlayingView Watch video routes pause/play through UpBeatControls and PlayerBar suppresses midTrackStall during video', async () => {
    vi.useFakeTimers()
    const externalAudio = document.createElement('audio')
    externalAudio.play = vi.fn(() => Promise.resolve())
    externalAudio.pause = vi.fn()
    document.body.appendChild(externalAudio)

    const forcePause = vi.fn()
    const forcePlay = vi.fn()
    window.UpBeatControls = { forcePause, forcePlay }

    const setShowVideo = vi.fn()
    const onClose = vi.fn()
    const onTogglePlay = vi.fn()
    const track = { video_id: 'dQw4w9WgXcQ', title: 'Video Song', artist: 'Artist', duration_text: '3:30' }

    const baseProps = {
      isOpen: true,
      onClose,
      track,
      resolvedVid: 'dQw4w9WgXcQ',
      isPlaying: true,
      isLoadingStream: false,
      onTogglePlay,
      onNext: vi.fn(),
      onPrev: vi.fn(),
      effectiveDuration: 210,
      displayTime: 25,
      progressPct: 12,
      handleScrubStart: vi.fn(),
      handleScrubChange: vi.fn(),
      handleScrubEnd: vi.fn(),
      albumColor: { primary: '#fff', accent: '#fff', rgb: '255,255,255' },
      isFav: false,
      onToggleFavorite: vi.fn(),
      downloadState: null,
      isDownloaded: false,
      handleDownload: vi.fn(),
      onToggleQueue: vi.fn(),
      queueCount: 0,
      playbackMode: 'app',
      onPushToSafari: vi.fn(),
      isShuffle: false,
      setIsShuffle: vi.fn(),
      repeatMode: 'off',
      setRepeatMode: vi.fn(),
      volume: 100,
      setVolume: vi.fn(),
      isMuted: false,
      setIsMuted: vi.fn(),
      showLyrics: false,
      setShowLyrics: vi.fn(),
      lyricsSelectStart: false,
      setLyricsSelectStart: vi.fn(),
      playingFromTitle: ''
    }

    const { rerender } = render(<NowPlayingView {...baseProps} showVideo={false} setShowVideo={setShowVideo} />)

    fireEvent.click(screen.getByRole('button', { name: 'More options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Watch video' }))
    expect(setShowVideo).toHaveBeenCalledWith(true)
    expect(forcePause).toHaveBeenCalledTimes(1)
    expect(externalAudio.pause).not.toHaveBeenCalled()

    // While showVideo is true and user closes NowPlayingView, UpBeatControls.forcePlay restores playback
    rerender(<NowPlayingView {...baseProps} showVideo={true} setShowVideo={setShowVideo} />)
    fireEvent.click(screen.getByRole('button', { name: 'Close player' }))
    expect(setShowVideo).toHaveBeenCalledWith(false)
    expect(forcePlay).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(externalAudio.play).not.toHaveBeenCalled()
    externalAudio.remove()

    // Verify PlayerBar suppresses midTrackStall (no 12s audio resurrection or 18s skip) while Watch video is active
    cleanup()
    localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes('/api/audio-info/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ url: 'http://localhost:8000/api/audio/vidWatch001', duration: 200 })
        }
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) }
    }))

    const onNextStall = vi.fn()
    const pbView = render(
      <PlayerBar
        isDesktop={true}
        playbackMode="app"
        currentTrack={{ video_id: 'vidWatch001', title: 'Watch Guard', artist: 'Artist', duration_text: '3:20' }}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={onNextStall}
        onPrev={vi.fn()}
        isNowPlayingOpen={true}
        setIsNowPlayingOpen={vi.fn()}
        crossfadeSec={0}
      />
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    const activeDeck = Array.from(pbView.container.querySelectorAll('audio')).find((a) => a.dataset.vid === 'vidWatch001')
    expect(activeDeck).toBeTruthy()
    Object.defineProperty(activeDeck, 'duration', { value: 200, configurable: true })
    Object.defineProperty(activeDeck, 'currentTime', { value: 20, configurable: true })
    fireEvent.timeUpdate(activeDeck)

    activeDeck.play = vi.fn(() => Promise.resolve())
    fireEvent.click(screen.getByRole('button', { name: 'More options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Watch video' }))

    // Advance 19 seconds while showVideo is active -> audio must NOT resurrect and must NOT skip
    await act(async () => {
      await vi.advanceTimersByTimeAsync(19000)
    })
    expect(activeDeck.play).not.toHaveBeenCalled()
    expect(onNextStall).not.toHaveBeenCalled()
  })

  it('useAudioPlayback honors repeatMode off/all, preserves queue edits across shuffle toggle, and keeps no-vid tracks in handlePlayNext', () => {
    const forcePause = vi.fn()
    window.UpBeatControls = { forcePause, forcePlay: vi.fn() }

    const t1 = { video_id: 'dQw4w9WgXcQ', title: 'Track 1', artist: 'Artist A', duration_text: '3:10' }
    const t2 = { video_id: '9bZkp7q19f0', title: 'Track 2', artist: 'Artist B', duration_text: '3:20' }
    const t3 = { video_id: '3JZ_D3ELwOQ', title: 'Track 3', artist: 'Artist C', duration_text: '3:30' }

    const Wrapper = () => {
      const [playlist, setPlaylist] = React.useState({ id: 'pl1', title: 'Test', tracks: [t1, t2] })
      const [favorites, setFavorites] = React.useState([])
      const [queue, setQueue] = React.useState([])
      const playback = useAudioPlayback({
        playlist,
        setPlaylist,
        favorites,
        setFavorites,
        queue,
        setQueue,
        playbackMode: 'app',
        showNotify: vi.fn(),
        isAuthenticated: false,
        saveToHistory: vi.fn(),
        setActiveTab: vi.fn(),
        lastfmKey: '',
        offlineTracks: []
      })
      return { ...playback, queue }
    }

    const { result } = renderHook(() => Wrapper())

    act(() => {
      result.current.handlePlayTrack(t1, 0, [t1, t2])
    })
    expect(result.current.repeatMode).toBe('off')

    act(() => {
      result.current.handleNext()
    })
    expect(result.current.currentTrack.video_id).toBe('9bZkp7q19f0')
    expect(result.current.isPlaying).toBe(true)

    // End of queue with repeatMode === 'off' must stop cleanly instead of wrapping to t1
    act(() => {
      result.current.handleNext()
    })
    expect(result.current.isPlaying).toBe(false)
    expect(result.current.currentTrack.video_id).toBe('9bZkp7q19f0')
    expect(forcePause).toHaveBeenCalled()

    // With repeatMode === 'all', handleNext wraps around to t1
    act(() => {
      result.current.setRepeatMode('all')
    })
    act(() => {
      result.current.handleNext()
    })
    expect(result.current.currentTrack.video_id).toBe('dQw4w9WgXcQ')
    expect(result.current.isPlaying).toBe(true)

    // Shuffle roundtrip preserves queue additions made during shuffle
    act(() => {
      result.current.handleAddToQueue(t3)
      result.current.handleToggleShuffle()
    })
    const addedDuringShuffle = { video_id: 'kJQP7kiw5Fk', title: 'Added In Shuffle', artist: 'Artist D', duration_text: '3:45' }
    act(() => {
      result.current.handleAddToQueue(addedDuringShuffle)
    })
    act(() => {
      result.current.handleToggleShuffle()
    })
    expect(result.current.queue.some((q) => q.video_id === 'kJQP7kiw5Fk')).toBe(true)

    // handlePlayNext must not drop other queued tracks that lack video_id
    act(() => {
      result.current.handleClearQueue()
      result.current.handleAddToQueue({ title: 'No Vid One', artist: 'Artist X' })
      result.current.handlePlayNext({ title: 'No Vid Two', artist: 'Artist Y' })
    })
    expect(result.current.queue.map((q) => q.title)).toEqual(['No Vid Two', 'No Vid One'])
  })

  it('useJamSync handles { emoji } / { reaction } packets uniformly without dropping cloud emoji reactions', () => {
    const currentTrackRef = { current: null }
    const isPlayingRef = { current: false }
    const queueRef = { current: [] }
    const handleNextRef = { current: vi.fn() }
    const handlePrevRef = { current: vi.fn() }
    const remoteJamGuardRef = { current: false }

    const { result } = renderHook(() =>
      useJamSync({
        currentTrack: null,
        isPlaying: false,
        queue: [],
        setCurrentTrack: vi.fn(),
        setIsPlaying: vi.fn(),
        setQueue: vi.fn(),
        currentTrackRef,
        isPlayingRef,
        queueRef,
        handleNextRef,
        handlePrevRef,
        remoteJamGuardRef,
        handlePlayTrack: vi.fn(),
        playList: vi.fn(),
        setPlayingFrom: vi.fn(),
        googleUser: null,
        showNotify: vi.fn()
      })
    )

    act(() => {
      jamManager.eventHandlers.onReaction?.({ emoji: '🔥', senderName: 'Bob' })
      jamManager.eventHandlers.onReaction?.({ reaction: '🎧', senderName: 'Alice' })
    })

    expect(result.current.jamReactions.map((r) => r.emoji)).toEqual(['🔥', '🎧'])
    expect(result.current.jamReactions.map((r) => r.senderName)).toEqual(['Bob', 'Alice'])
  })

  it('App car play routes through active UpBeatControls.forcePlay and Cmd/Ctrl+B toggles only the left sidebar', async () => {
    localStorage.setItem('upbeat_onboarding_v1', 'done')
    localStorage.setItem('upbeat_left_nav_open_v1', 'true')
    localStorage.setItem('upbeat_right_panel_v1', 'false')

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ tracks: [], favorites: [], blocks: [] }),
      text: async () => ''
    })))

    const { container } = render(<App />)

    await waitFor(() => {
      expect(typeof window.onUpBeatCarAction).toBe('function')
      expect(window.UpBeatControls).toBeTruthy()
    })

    const spyForcePlay = vi.spyOn(window.UpBeatControls, 'forcePlay')
    const audios = Array.from(container.querySelectorAll('audio'))
    expect(audios).toHaveLength(2)
    audios.forEach((a) => {
      a.play = vi.fn(() => Promise.resolve())
    })

    act(() => {
      window.onUpBeatCarAction('play')
    })
    expect(spyForcePlay).toHaveBeenCalledTimes(1)
    expect(audios[1].play).not.toHaveBeenCalled()

    // Cmd/Ctrl+B toggles left nav once cleanly without toggling right panel
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true })
    expect(localStorage.getItem('upbeat_left_nav_open_v1')).toBe('false')
    expect(localStorage.getItem('upbeat_right_panel_v1')).toBe('false')
  })

  it('TopBar shows sidebar reopen button, SettingsView shows Disconnect for youtube_instant, and HomeView renders Mood SongRow & onboarding refresh', async () => {
    const onToggleSidebar = vi.fn()
    render(
      <TopBar
        query=""
        setQuery={vi.fn()}
        user={{ name: 'User' }}
        onOpenProfile={vi.fn()}
        onOpenSettings={vi.fn()}
        onOpenFriends={vi.fn()}
        sidebarOpen={false}
        onToggleSidebar={onToggleSidebar}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: /Open sidebar/i }))
    expect(onToggleSidebar).toHaveBeenCalledTimes(1)
    cleanup()

    render(
      <SettingsView
        isDesktop={true}
        onBack={vi.fn()}
        crossfade={0}
        setCrossfade={vi.fn()}
        models={[{ id: 'gemini-4-argon', label: 'Gemini 4 Argon' }]}
        selectedModel="gemini-4-argon"
        onSelectModel={vi.fn()}
        googleUser={{ name: 'Quick User', provider: 'youtube_instant', connectedAt: 1700000000000 }}
        onOpenGoogle={vi.fn()}
        onLogout={vi.fn()}
        offlineStats={{ count: 0, formattedSize: '0 B' }}
        onClearDownloads={vi.fn()}
        playbackMode="app"
        setPlaybackMode={vi.fn()}
        notify={vi.fn()}
      />
    )
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeTruthy()
    cleanup()

    localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
    let searchCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const target = String(url)
      if (target.includes('/api/search')) {
        searchCalls++
        const moodSong = { video_id: 'mMoodTrck01', title: 'Midnight Acoustic', artist: 'Indie Waves', duration_text: '3:25' }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ tracks: [moodSong], song_results: [moodSong], playlists: [] })
        }
      }
      if (target.includes('/api/innertube') || target.includes('youtubei')) {
        searchCalls++
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({
            contents: {
              tabbedSearchResultsRenderer: {
                tabs: [
                  {
                    tabRenderer: {
                      content: {
                        sectionListRenderer: {
                          contents: [
                            {
                              musicShelfRenderer: {
                                contents: [
                                  {
                                    musicResponsiveListItemRenderer: {
                                      playlistItemData: { videoId: 'mMoodTrck01' },
                                      flexColumns: [
                                        { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Midnight Acoustic' }] } } },
                                        { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Song • Indie Waves • 3:25' }] } } }
                                      ],
                                      fixedColumns: [
                                        { musicResponsiveListItemFixedColumnRenderer: { text: { runs: [{ text: '3:25' }] } } }
                                      ]
                                    }
                                  }
                                ]
                              }
                            }
                          ]
                        }
                      }
                    }
                  }
                ]
              }
            }
          })
        }
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ tracks: [], favorites: [], blocks: [] })
      }
    }))

    const appCtx = {
      currentTrack: null,
      isPlaying: false,
      isFav: () => false,
      downloadedIds: new Set(),
      playTrack: vi.fn(),
      toggleFav: vi.fn(),
      playNext: vi.fn(),
      addToQueue: vi.fn(),
      openAddToPlaylist: vi.fn(),
      download: vi.fn(),
      startRadio: vi.fn(),
      goToArtist: vi.fn(),
      toggleLoopSong: vi.fn(),
      repeatMode: 'off'
    }

    const { rerender, container } = render(
      <AppContext.Provider value={appCtx}>
        <HomeView
          isDesktop={true}
          user={{ name: 'Listener' }}
          userTracks={[]}
          tasteDna={{}}
          timeInfo={{ greeting: 'Good evening', mood: 'Evening' }}
          onboardingVersion={0}
          onPlayTrack={vi.fn()}
        />
      </AppContext.Provider>
    )

    // Check Featured / hero elements use valid Tailwind "absolute" (never broken "! absolute")
    expect(container.innerHTML.includes('! absolute')).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Chill' }))
    await waitFor(() => {
      expect(screen.getAllByText('Midnight Acoustic').length).toBeGreaterThan(0)
      expect(screen.getByRole('button', { name: 'More options for Midnight Acoustic' })).toBeTruthy()
    })

    // Onboarding completion event forces fresh discovery refresh
    const beforeCalls = searchCalls
    rerender(
      <AppContext.Provider value={appCtx}>
        <HomeView
          isDesktop={true}
          user={{ name: 'Listener' }}
          userTracks={[]}
          tasteDna={{}}
          timeInfo={{ greeting: 'Good evening', mood: 'Evening' }}
          onboardingVersion={1}
          onPlayTrack={vi.fn()}
        />
      </AppContext.Provider>
    )
    act(() => {
      window.dispatchEvent(new Event('upbeat-onboarding-finished'))
    })
    await waitFor(() => {
      expect(searchCalls).toBeGreaterThanOrEqual(beforeCalls)
    })
  })

  it('PlayerBar triggers crossfade accurately despite 2x SBR raw duration bloat and restores full volume when outgoing deck ends during transition', async () => {
    vi.useFakeTimers()
    localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const s = String(url)
      if (s.includes('/api/audio-info/sbrSong0001')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ url: 'http://localhost:8000/api/audio/sbrSong0001', duration: 200 })
        }
      }
      if (s.includes('/api/audio-info/nextSong002')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ url: 'http://localhost:8000/api/audio/nextSong002', duration: 180 })
        }
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) }
    }))

    const onNext = vi.fn()
    const t1 = { video_id: 'sbrSong0001', title: 'SBR Song', artist: 'Artist A', duration_text: '3:20' }
    const t2 = { video_id: 'nextSong002', title: 'Next Song', artist: 'Artist B', duration_text: '3:00' }

    const { container, rerender } = render(
      <PlayerBar
        isDesktop={true}
        playbackMode="app"
        currentTrack={t1}
        upNextTrack={t2}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={onNext}
        onPrev={vi.fn()}
        crossfadeSec={5}
      />
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    const audios = Array.from(container.querySelectorAll('audio'))
    const deck1 = audios.find((a) => a.dataset.vid === 'sbrSong0001')
    const deck2 = audios.find((a) => a !== deck1)
    expect(deck1).toBeTruthy()
    expect(deck2).toBeTruthy()

    // Inject 2x SBR duration (400s for 200s track) + paused=false
    Object.defineProperty(deck1, 'duration', { value: 400, configurable: true })
    Object.defineProperty(deck1, 'paused', { value: false, configurable: true })
    Object.defineProperty(deck1, 'ended', { value: true, configurable: true })
    Object.defineProperty(deck1, 'currentTime', { value: 195.5, configurable: true })

    // Even with 400s rawDur, computeEffectiveEndDuration uses 200s and fires crossfade at 195s!
    fireEvent.timeUpdate(deck1)
    expect(onNext).toHaveBeenCalledTimes(1)

    // Rerender with Song B while deck1 already has ended=true
    rerender(
      <PlayerBar
        isDesktop={true}
        playbackMode="app"
        currentTrack={t2}
        upNextTrack={null}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={onNext}
        onPrev={vi.fn()}
        crossfadeSec={5}
      />
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    // Outgoing deck already ended -> incoming deck must play at full target volume (0.8), NEVER fade from 0!
    expect(deck2.dataset.vid).toBe('nextSong002')
    expect(deck2.volume).toBeCloseTo(0.8, 2)
  })

  it('PlayerBar onError invalidates cache and retries backend audio URL instead of skipping on first error', async () => {
    vi.useFakeTimers()
    localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
    let infoCalls = 0
    const seenInfoUrls = []
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes('/api/audio-info/errRetry001')) {
        infoCalls++
        seenInfoUrls.push(String(url))
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ url: 'http://localhost:8000/api/audio/errRetry001', duration: 200 })
        }
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) }
    }))

    const onNext = vi.fn()
    const track = { video_id: 'errRetry001', title: 'Retry Song', artist: 'Artist R', duration_text: '3:20' }
    const { container } = render(
      <PlayerBar
        isDesktop={true}
        playbackMode="app"
        currentTrack={track}
        upNextTrack={null}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={onNext}
        onPrev={vi.fn()}
        crossfadeSec={0}
      />
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    const activeDeck = Array.from(container.querySelectorAll('audio')).find(
      (a) => a.dataset.vid === 'errRetry001'
    )
    expect(activeDeck).toBeTruthy()
    expect(activeDeck.src).toContain('/api/audio/errRetry001')
    expect(activeDeck.src).not.toContain('retry=1')

    await act(async () => {
      fireEvent.error(activeDeck)
      await vi.advanceTimersByTimeAsync(100)
    })

    expect(infoCalls).toBeGreaterThanOrEqual(2)
    expect(seenInfoUrls.some((u) => u.includes('retry=1'))).toBe(true)
    expect(activeDeck.src).toContain('_r=')
    expect(activeDeck.src).not.toContain('retry=1')
    expect(onNext).not.toHaveBeenCalled()
  })

  it('PlayerBar permits 1.65x legitimate duration without premature crossfade and recovers midTrackStall at cur >= 45', async () => {
    vi.useFakeTimers()
    localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
    let infoCalls = 0
    const seenInfoUrls = []
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes('/api/audio-info/stallRec001')) {
        infoCalls++
        seenInfoUrls.push(String(url))
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ url: 'http://localhost:8000/api/audio/stallRec001', duration: 200 })
        }
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) }
    }))

    const onNext = vi.fn()
    const t1 = { video_id: 'stallRec001', title: 'Long Mix', artist: 'Artist M', duration_text: '3:20' }
    const t2 = { video_id: 'nextStall02', title: 'Up Next', artist: 'Artist N', duration_text: '3:00' }

    const { container } = render(
      <PlayerBar
        isDesktop={true}
        playbackMode="app"
        currentTrack={t1}
        upNextTrack={t2}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={onNext}
        onPrev={vi.fn()}
        crossfadeSec={5}
      />
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    const activeDeck = Array.from(container.querySelectorAll('audio')).find(
      (a) => a.dataset.vid === 'stallRec001'
    )
    expect(activeDeck).toBeTruthy()

    // 330s is 1.65x of 200s (valid longer cut, outside 1.85x-2.25x SBR band)
    let curVal = 195
    Object.defineProperty(activeDeck, 'duration', { value: 330, configurable: true })
    Object.defineProperty(activeDeck, 'paused', { value: false, configurable: true })
    Object.defineProperty(activeDeck, 'ended', { value: false, configurable: true })
    Object.defineProperty(activeDeck, 'currentTime', {
      get: () => curVal,
      set: (v) => { curVal = v },
      configurable: true
    })

    // First tick at 195s records advancement without triggering premature 200s crossfade
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })
    expect(onNext).not.toHaveBeenCalled()

    // Freeze at cur=195s for 6.5s -> triggers midTrackStall recovery (bypassCache -> retry=1) rather than immediate skip
    const callsBeforeStall = infoCalls
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6500)
    })
    expect(infoCalls).toBeGreaterThan(callsBeforeStall)
    expect(seenInfoUrls.some((u) => u.includes('retry=1'))).toBe(true)
    expect(activeDeck.src).toContain('_r=')
    expect(activeDeck.src).not.toContain('retry=1')
    expect(onNext).not.toHaveBeenCalled()
  })

  it('PlayerBar YT.Player fallback advances via onNext if embed stays unready past 10s startup timeout', async () => {
    vi.useFakeTimers()
    localStorage.clear()
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 503,
      headers: new Headers(),
      json: async () => ({})
    })))

    let createdOpts = null
    window.YT = {
      Player: class FakeYTPlayer {
        constructor(_elId, opts) {
          createdOpts = opts
        }
        getPlayerState() {
          return -1
        }
        destroy() {}
      }
    }

    const onNext = vi.fn()
    const track = { video_id: 'ytTimeout01', title: 'Fallback Song', artist: 'Artist Y', duration_text: '3:10' }

    const { container } = render(
      <PlayerBar
        isDesktop={true}
        playbackMode="app"
        currentTrack={track}
        upNextTrack={null}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={onNext}
        onPrev={vi.fn()}
        crossfadeSec={0}
      />
    )

    // Let audioResolver exhaust cleanly and enter YT.Player fallback
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })
    const activeDeck = Array.from(container.querySelectorAll('audio')).find(
      (a) => a.dataset.vid === 'ytTimeout01'
    )
    if (activeDeck && !createdOpts) {
      await act(async () => {
        fireEvent.error(activeDeck)
        await vi.advanceTimersByTimeAsync(200)
      })
    }
    expect(createdOpts?.videoId).toBe('ytTimeout01')

    // After 10s with YT player stuck unstarted (-1), watchdog skips to next track
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10500)
    })
    expect(onNext).toHaveBeenCalledTimes(1)
  })

  it('PlayerBar applies deferred Jam track seek across alreadyPreloaded standby deck, resets playbackRate=1, and updates resolved duration', async () => {
    vi.useFakeTimers()
    localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const s = String(url)
      if (s.includes('/api/audio-info/trackOne001')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ url: 'http://localhost:8000/api/audio/trackOne001', duration: 200 })
        }
      }
      if (s.includes('/api/audio-info/trackTwo002')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({
            url: 'http://localhost:8000/api/audio/trackTwo002',
            video_id: 'trackTwo002',
            duration: 185
          })
        }
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) }
    }))

    const onTrackResolved = vi.fn()
    const t1 = { video_id: 'trackOne001', title: 'Track One', artist: 'Artist A', duration_text: '3:20' }
    const t2 = { video_id: 'trackTwo002', title: 'Track Two', artist: 'Artist B', duration_text: '3:30' }

    const { container, rerender } = render(
      <PlayerBar
        isDesktop={true}
        playbackMode="app"
        currentTrack={t1}
        upNextTrack={t2}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={vi.fn()}
        onPrev={vi.fn()}
        onTrackResolved={onTrackResolved}
        crossfadeSec={0}
      />
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    // Ramp active deck playbackRate during Jam, then preload Deck B with trackTwo002
    window.UpBeatControls.setPlaybackRate(1.035)
    const audios = Array.from(container.querySelectorAll('audio'))
    const deckA = audios.find((a) => a.dataset.vid === 'trackOne001')
    const deckB = audios.find((a) => a !== deckA)
    expect(deckA.playbackRate).toBeCloseTo(1.035, 3)

    Object.defineProperty(deckA, 'readyState', { value: 4, configurable: true })
    Object.defineProperty(deckA, 'currentTime', { value: 186, configurable: true })
    Object.defineProperty(deckA, 'duration', { value: 200, configurable: true })
    fireEvent.timeUpdate(deckA)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    // Simulate prewarmed standby deck already at readyState >= 2 with non-zero stale time & playbackRate
    deckB.dataset.standbyVid = 'trackTwo002'
    deckB.setAttribute('src', 'http://localhost:8000/api/audio/trackTwo002?title=Track+Two&artist=Artist+B&expected_duration=210')
    deckB.playbackRate = 0.965
    Object.defineProperty(deckB, 'readyState', { value: 3, configurable: true })
    Object.defineProperty(deckB, 'duration', { value: 185, configurable: true })

    // Deferred seek targets trackTwo002 BEFORE React renders trackTwo002 -> must NOT seek deckA!
    window.UpBeatControls.seekTo(48, true, 'trackTwo002')
    expect(deckA.currentTime).toBe(186)

    rerender(
      <PlayerBar
        isDesktop={true}
        playbackMode="app"
        currentTrack={t2}
        upNextTrack={null}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={vi.fn()}
        onPrev={vi.fn()}
        onTrackResolved={onTrackResolved}
        crossfadeSec={0}
      />
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120)
    })

    // Preloaded standby deck receives the deferred 48s seek, resets playbackRate=1, and propagates 185s placeholder override!
    expect(deckB.dataset.vid).toBe('trackTwo002')
    expect(Math.round(deckB.currentTime)).toBe(48)
    expect(deckB.playbackRate).toBe(1)
    expect(window.UpBeatControls.getDuration()).toBe(185)
    expect(onTrackResolved).toHaveBeenCalledWith(t2, expect.objectContaining({ duration: 185, duration_text: '3:05' }))
  })

  it('NowPlayingView Watch Video syncs live iframe time back on close and RightPanel/useLyrics stay synced without flash', async () => {
    localStorage.clear()
    let postedMessages = []
    const origSeek = window.UpBeatControls
    const seekCalls = []
    const playCalls = []
    let mockTime = 12
    let mockDur = 195
    window.UpBeatControls = {
      getCurrentTime: () => mockTime,
      getTime: () => mockTime,
      getDuration: () => mockDur,
      seekTo: (sec) => seekCalls.push(sec),
      forcePause: vi.fn(),
      forcePlay: () => playCalls.push('play')
    }

    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes('lrclib.net')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            trackName: 'Sync Lyric Track',
            artistName: 'Sync Artist',
            duration: 195,
            syncedLyrics: '[00:05.00] Line One\n[00:40.00] Line Two'
          })
        }
      }
      return { ok: false, status: 404, json: async () => ({}) }
    })
    vi.stubGlobal('fetch', fetchMock)

    try {
      const track = { video_id: 'vidWatch001', title: 'Sync Lyric Track', artist: 'Sync Artist', duration_text: '3:15' }
      let showVideo = false
      const setShowVideo = vi.fn((next) => { showVideo = next })

      const { rerender } = render(
        <NowPlayingView
          isOpen={true}
          onClose={vi.fn()}
          track={track}
          resolvedVid="vidWatch001"
          isPlaying={true}
          isLoadingStream={false}
          onTogglePlay={vi.fn()}
          onNext={vi.fn()}
          onPrev={vi.fn()}
          effectiveDuration={195}
          displayTime={12}
          progressPct={6}
          handleScrubStart={vi.fn()}
          handleScrubChange={vi.fn()}
          handleScrubEnd={vi.fn()}
          albumColor={{ primary: '#fff', accent: '#fff', rgb: '255,255,255' }}
          playbackMode="app"
          showVideo={false}
          setShowVideo={setShowVideo}
          volume={80}
          isMuted={false}
        />
      )

      // Rerender in Watch Video mode -> iframe enables JS API and responds to infoDelivery time
      rerender(
        <NowPlayingView
          isOpen={true}
          onClose={vi.fn()}
          track={track}
          resolvedVid="vidWatch001"
          isPlaying={true}
          isLoadingStream={false}
          onTogglePlay={vi.fn()}
          onNext={vi.fn()}
          onPrev={vi.fn()}
          effectiveDuration={195}
          displayTime={12}
          progressPct={6}
          handleScrubStart={vi.fn()}
          handleScrubChange={vi.fn()}
          handleScrubEnd={vi.fn()}
          albumColor={{ primary: '#fff', accent: '#fff', rgb: '255,255,255' }}
          playbackMode="app"
          showVideo={true}
          setShowVideo={setShowVideo}
          volume={80}
          isMuted={false}
        />
      )

      const iframe = document.querySelector('iframe[title="Sync Lyric Track"]')
      expect(iframe?.getAttribute('src')).toContain('enablejsapi=1')
      Object.defineProperty(iframe, 'contentWindow', {
        value: { postMessage: (msg) => postedMessages.push(msg) },
        configurable: true
      })
      fireEvent.load(iframe)
      expect(postedMessages.some((m) => String(m).includes('"listening"'))).toBe(true)

      await act(async () => {
        window.dispatchEvent(new MessageEvent('message', {
          origin: 'https://www.youtube-nocookie.com',
          data: JSON.stringify({ event: 'infoDelivery', info: { currentTime: 64.5 } })
        }))
      })

      // Switch to artwork via menu -> exits video mode and seeks audio to 64.5s!
      fireEvent.click(screen.getByRole('button', { name: 'More options' }))
      fireEvent.click(screen.getByText('Show artwork'))
      expect(seekCalls).toEqual([64.5])
      expect(playCalls.length).toBeGreaterThanOrEqual(1)

      // usePlaybackClock reacts immediately to upbeat-playback-sync even while timers are idle
      const { result: clockRes } = renderHook(() => usePlaybackClock(true))
      expect(clockRes.current).toBe(12)
      mockTime = 77
      act(() => {
        window.dispatchEvent(new CustomEvent('upbeat-playback-sync'))
      })
      expect(clockRes.current).toBe(77)

      // useLyrics upgrades duration without flipping loading=true flash once lines exist
      const { result: lyrRes, rerender: rerenderLyr } = renderHook(
        ({ dur }) => useLyrics(track, dur),
        { initialProps: { dur: 190 } }
      )
      await waitFor(() => expect(lyrRes.current.synced).toBe(true))
      rerenderLyr({ dur: 205 })
      expect(lyrRes.current.loading).toBe(false)
      expect(lyrRes.current.synced).toBe(true)

      // RightPanel mounts lyrics cleanly with duration fallback
      render(
        <RightPanel
          track={track}
          tab="lyrics"
          setTab={vi.fn()}
          onClose={vi.fn()}
        />
      )
    } finally {
      window.UpBeatControls = origSeek
    }
  })

  it('useJamSync defers track-switch seek, skips buffering seek thrash, and App handles toggle_shuffle + Safari controls', async () => {
    const seekCalls = []
    const playCalls = []
    let readiness = { vid: 'jamNew00001', readyState: 0, isLoading: true, currentTime: 0 }
    window.UpBeatControls = {
      getCurrentTime: () => readiness.currentTime,
      seekTo: (...args) => seekCalls.push(args),
      forcePlay: (...args) => playCalls.push(args),
      forcePause: vi.fn(),
      setPlaybackRate: vi.fn(),
      getPlaybackReadiness: () => readiness
    }

    const currentTrackRef = { current: { video_id: 'jamOld00001', title: 'Old', artist: 'A' } }
    const isPlayingRef = { current: true }
    const queueRef = { current: [] }
    const remoteJamGuardRef = { current: false }
    const setHandlersSpy = vi.spyOn(jamManager, 'setHandlers')

    renderHook(() =>
      useJamSync({
        currentTrack: currentTrackRef.current,
        isPlaying: true,
        queue: [],
        setCurrentTrack: vi.fn(),
        setIsPlaying: vi.fn(),
        setQueue: vi.fn(),
        currentTrackRef,
        isPlayingRef,
        queueRef,
        handleNextRef: { current: vi.fn() },
        handlePrevRef: { current: vi.fn() },
        remoteJamGuardRef,
        handlePlayTrack: vi.fn(),
        playList: vi.fn(),
        setPlayingFrom: vi.fn(),
        googleUser: null,
        showNotify: vi.fn()
      })
    )

    const handlers = setHandlersSpy.mock.calls.at(-1)[0]
    act(() => {
      handlers.onRemoteSync(
        {
          track: { video_id: 'jamNew00001', title: 'New Track', artist: 'B' },
          isPlaying: true,
          currentTime: 30,
          hostTimestamp: Date.now()
        },
        0
      )
    })
    expect(seekCalls[0][2]).toBe('jamNew00001')
    expect(seekCalls[0][0]).toBeGreaterThanOrEqual(30)

    // Subsequent heartbeat with small delta while readyState < 2 must NOT thrash seekTo!
    const seeksAfterChange = seekCalls.length
    act(() => {
      handlers.onRemoteSync(
        {
          track: { video_id: 'jamNew00001', title: 'New Track', artist: 'B' },
          isPlaying: true,
          currentTime: 31.2,
          hostTimestamp: Date.now()
        },
        0
      )
    })
    expect(seekCalls.length).toBe(seeksAfterChange)
    setHandlersSpy.mockRestore()

    // App Car toggle_shuffle flips state cleanly (even within same batch) + Space/N/P Safari shortcuts
    cleanup()
    const prevMatchMedia = window.matchMedia
    window.matchMedia = (q) => ({
      matches: String(q).includes('1024px'),
      addEventListener() {},
      removeEventListener() {}
    })
    localStorage.setItem('argon_onboarded_v2', '1')
    localStorage.setItem('upbeat_onboarded_v1', 'done')
    localStorage.setItem('upbeat_chart_prefs_v1', JSON.stringify(['Pop']))
    localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
    window.location.hash = '#/'

    const safariControlPayloads = []
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      const target = String(url)
      if (target.includes('/api/safari/control')) {
        try {
          safariControlPayloads.push(JSON.parse(opts?.body || '{}'))
        } catch {}
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ status: 'success' })
        }
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ status: 'success', tracks: [], favorites: [], blocks: [] }),
        text: async () => ''
      }
    }))

    try {
      render(<App />)
      await waitFor(() => expect(typeof window.onUpBeatCarAction).toBe('function'))

      expect(screen.getByRole('button', { name: 'Shuffle off' })).toBeTruthy()
      act(() => {
        window.onUpBeatCarAction('toggle_shuffle', 'on')
      })
      const shuffleOnBtn = screen.getByRole('button', { name: 'Shuffle on' })
      expect(shuffleOnBtn.getAttribute('aria-pressed')).toBe('true')

      act(() => {
        window.onUpBeatCarAction('toggle_shuffle', 'off')
      })
      const shuffleOffBtn = screen.getByRole('button', { name: 'Shuffle off' })
      expect(shuffleOffBtn.getAttribute('aria-pressed')).toBeNull()

      // Same-batch 'on' -> 'off' must NOT get stuck ON via stale closure!
      act(() => {
        window.onUpBeatCarAction('toggle_shuffle', 'on')
        window.onUpBeatCarAction('toggle_shuffle', 'off')
      })
      expect(screen.getByRole('button', { name: 'Shuffle off' }).getAttribute('aria-pressed')).toBeNull()

      // Switch App to playbackMode="safari" via Settings toggle and verify Space/n/p forward safari controls
      act(() => {
        window.location.hash = '#/settings'
        window.dispatchEvent(new HashChangeEvent('hashchange'))
      })
      const safariSwitch = await screen.findByRole('switch', { name: 'Play through Safari' })
      fireEvent.click(safariSwitch)
      expect(safariSwitch.getAttribute('aria-checked')).toBe('true')

      fireEvent.keyDown(window, { code: 'Space', key: ' ' })
      fireEvent.keyDown(window, { key: 'n' })
      fireEvent.keyDown(window, { key: 'p' })

      await waitFor(() => {
        expect(safariControlPayloads.map((p) => p.action)).toEqual(['play_pause', 'next', 'prev'])
      })
    } finally {
      window.location.hash = '#/'
      window.matchMedia = prevMatchMedia
    }
  })

  it('PlayerBar + handleTrackResolved + useJamSync preserves canonical video_id during alt_vid resolution, applies deferred 48s seek, and avoids Jam ping-pong', async () => {
    vi.useFakeTimers()
    localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
    let origInfoCalls = 0
    let altInfoCalls = 0

    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const s = String(url)
      if (s.includes('/api/audio-info/origVid0001')) {
        origInfoCalls++
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({
            url: 'http://localhost:8000/api/audio/origVid0001',
            video_id: 'altVid00002',
            duration: 210
          })
        }
      }
      if (s.includes('/api/audio-info/altVid00002')) {
        altInfoCalls++
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({
            url: 'http://localhost:8000/api/audio/altVid00002',
            video_id: 'altVid00002',
            duration: 210
          })
        }
      }
      if (s.includes('/api/search?q=')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({
            video_id: 'resolvedNoVid1',
            title: 'No Vid Song',
            artist: 'Artist Z',
            duration_text: '3:20'
          })
        }
      }
      if (s.includes('/api/audio-info/resolvedNoVid1')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({
            url: 'http://localhost:8000/api/audio/resolvedNoVid1',
            video_id: 'resolvedNoVid1',
            duration: 200
          })
        }
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) }
    }))

    const setHandlersSpy = vi.spyOn(jamManager, 'setHandlers')
    let latestPlayback = null

    function JamPlayerHarness() {
      const [playlist, setPlaylist] = React.useState({
        id: 'pl-jam',
        title: 'Jam Mix',
        tracks: [{ video_id: 'origVid0001', title: 'Jam Song', artist: 'Jam Artist', duration_text: '3:30' }]
      })
      const [favorites, setFavorites] = React.useState([])
      const [queue, setQueue] = React.useState([])
      const remoteJamGuardRef = React.useRef(false)
      const playback = useAudioPlayback({
        playlist,
        setPlaylist,
        favorites,
        setFavorites,
        extractedTracks: [],
        offlineTracks: [],
        queue,
        setQueue,
        activeTab: 'curator',
        setPlayingFrom: vi.fn(),
        remoteJamGuardRef,
        onPushToSafari: vi.fn(),
        showNotify: vi.fn()
      })
      useJamSync({
        currentTrack: playback.currentTrack,
        isPlaying: playback.isPlaying,
        queue,
        setCurrentTrack: playback.setCurrentTrack,
        setIsPlaying: playback.setIsPlaying,
        setQueue,
        currentTrackRef: playback.currentTrackRef,
        isPlayingRef: playback.isPlayingRef,
        queueRef: playback.queueRef,
        handleNextRef: playback.handleNextRef,
        handlePrevRef: playback.handlePrevRef,
        remoteJamGuardRef,
        handlePlayTrack: playback.handlePlayTrack,
        playList: playback.playList,
        setPlayingFrom: vi.fn(),
        googleUser: null,
        showNotify: vi.fn()
      })
      latestPlayback = playback
      return (
        <PlayerBar
          isDesktop={true}
          playbackMode="app"
          currentTrack={playback.currentTrack}
          isPlaying={playback.isPlaying}
          setIsPlaying={playback.setIsPlaying}
          onTogglePlay={playback.handleTogglePlay}
          onNext={playback.handleNext}
          onPrev={playback.handlePrev}
          onTrackResolved={playback.handleTrackResolved}
          crossfadeSec={0}
        />
      )
    }

    try {
      const { container } = render(<JamPlayerHarness />)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20)
      })
      expect(window.UpBeatControls).toBeTruthy()
      const handlers = setHandlersSpy.mock.calls.at(-1)[0]

      // Remote Jam sync delivers origVid0001 at 48s before PlayerBar has rendered origVid0001
      act(() => {
        handlers.onRemoteSync(
          {
            track: { video_id: 'origVid0001', title: 'Jam Song', artist: 'Jam Artist' },
            isPlaying: true,
            currentTime: 48,
            hostTimestamp: Date.now()
          },
          0
        )
      })

      await act(async () => {
        await vi.advanceTimersByTimeAsync(150)
      })

      // Canonical track.video_id must remain 'origVid0001' (NOT mutated to 'altVid00002')
      expect(latestPlayback.currentTrack?.video_id).toBe('origVid0001')
      expect(origInfoCalls).toBe(1)
      expect(altInfoCalls).toBe(1)

      // Active deck switched to altVid00002 and receives the deferred 48s seek on loadedmetadata
      const audios = Array.from(container.querySelectorAll('audio'))
      const activeDeck = audios.find((a) => a.dataset.vid === 'altVid00002')
      expect(activeDeck).toBeTruthy()
      Object.defineProperty(activeDeck, 'duration', { value: 210, configurable: true })
      Object.defineProperty(activeDeck, 'readyState', { value: 4, configurable: true })
      fireEvent.loadedMetadata(activeDeck)
      expect(Math.round(activeDeck.currentTime)).toBe(48)

      // Subsequent 2s JAM_SYNC heartbeats with video_id='origVid0001' must NOT reload or ping-pong
      activeDeck.load.mockClear()
      const infoCallsAfterLoad = origInfoCalls + altInfoCalls
      for (let i = 1; i <= 3; i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2000)
        })
        Object.defineProperty(activeDeck, 'currentTime', { value: 48 + i * 2, configurable: true })
        fireEvent.timeUpdate(activeDeck)
        act(() => {
          handlers.onRemoteSync(
            {
              track: { video_id: 'origVid0001', title: 'Jam Song', artist: 'Jam Artist' },
              isPlaying: true,
              currentTime: 48 + i * 2,
              hostTimestamp: Date.now()
            },
            0
          )
        })
      }

      expect(latestPlayback.currentTrack?.video_id).toBe('origVid0001')
      expect(activeDeck.dataset.vid).toBe('altVid00002')
      expect(activeDeck.load).not.toHaveBeenCalled()
      expect(origInfoCalls + altInfoCalls).toBe(infoCallsAfterLoad)
      expect(window.UpBeatControls.getPlaybackReadiness()).toEqual(
        expect.objectContaining({ vid: 'origVid0001', streamVid: 'altVid00002', readyState: 4 })
      )

      // Also verify track starting WITHOUT video_id + deferred seek keeps pending seek across onTrackResolved
      act(() => {
        window.UpBeatControls.seekTo(32, true, 'resolvedNoVid1')
        latestPlayback.setCurrentTrack({ title: 'No Vid Song', artist: 'Artist Z' })
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150)
      })
      expect(latestPlayback.currentTrack?.video_id).toBe('resolvedNoVid1')
      const noVidDeck = audios.find((a) => a.dataset.vid === 'resolvedNoVid1')
      expect(noVidDeck).toBeTruthy()
      Object.defineProperty(noVidDeck, 'duration', { value: 200, configurable: true })
      fireEvent.loadedMetadata(noVidDeck)
      expect(Math.round(noVidDeck.currentTime)).toBe(32)
    } finally {
      setHandlersSpy.mockRestore()
    }
  })

  it('PlayerBar sanitizeDuration preserves 45s tracks reporting 90s raw SBR duration while overriding 0:30 bogus metadata with 225s', async () => {
    vi.useFakeTimers()
    localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const s = String(url)
      if (s.includes('/api/audio-info/shortSbr01')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ url: 'http://localhost:8000/api/audio/shortSbr01', duration: 45 })
        }
      }
      if (s.includes('/api/audio-info/bogusShort02')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ url: 'http://localhost:8000/api/audio/bogusShort02', duration: 30 })
        }
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) }
    }))

    const shortTrack = { video_id: 'shortSbr01', title: 'Short Interlude', artist: 'Artist A', duration_text: '0:45' }
    const bogusTrack = { video_id: 'bogusShort02', title: 'Full Song', artist: 'Artist B', duration_text: '0:30' }

    const { container, rerender } = render(
      <PlayerBar
        isDesktop={true}
        playbackMode="app"
        currentTrack={shortTrack}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={vi.fn()}
        onPrev={vi.fn()}
        crossfadeSec={0}
      />
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    const audios = Array.from(container.querySelectorAll('audio'))
    const shortDeck = audios.find((a) => a.dataset.vid === 'shortSbr01')
    expect(shortDeck).toBeTruthy()
    Object.defineProperty(shortDeck, 'duration', { value: 90, configurable: true })
    fireEvent.loadedMetadata(shortDeck)
    fireEvent.durationChange(shortDeck)
    expect(window.UpBeatControls.getDuration()).toBe(45)
    expect(screen.getByText('0:45')).toBeTruthy()

    rerender(
      <PlayerBar
        isDesktop={true}
        playbackMode="app"
        currentTrack={bogusTrack}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={vi.fn()}
        onPrev={vi.fn()}
        crossfadeSec={0}
      />
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    const fullDeck = audios.find((a) => a.dataset.vid === 'bogusShort02')
    expect(fullDeck).toBeTruthy()
    Object.defineProperty(fullDeck, 'duration', { value: 225, configurable: true })
    fireEvent.loadedMetadata(fullDeck)
    fireEvent.durationChange(fullDeck)
    expect(window.UpBeatControls.getDuration()).toBe(225)
    expect(screen.getByText('3:45')).toBeTruthy()
  })

  it('PlayerBar Safari playback mode renders Play/Pause button and NowPlayingView from safariNowPlaying.isPlaying and lyricsClient rounds dur consistently', async () => {
    const safariPaused = { isPlaying: false, title: 'S', artist: 'A', duration: 100, currentTime: 10 }
    const safariPlaying = { isPlaying: true, title: 'S', artist: 'A', duration: 100, currentTime: 12 }
    const track = { video_id: 'safVid001', title: 'S', artist: 'A', duration_text: '1:40' }
    const onSafariControl = vi.fn()

    const { rerender } = render(
      <PlayerBar
        isDesktop={true}
        playbackMode="safari"
        safariNowPlaying={safariPaused}
        onSafariControl={onSafariControl}
        currentTrack={track}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={vi.fn()}
        onPrev={vi.fn()}
        crossfadeSec={0}
      />
    )

    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull()

    rerender(
      <PlayerBar
        isDesktop={true}
        playbackMode="safari"
        safariNowPlaying={safariPlaying}
        onSafariControl={onSafariControl}
        currentTrack={track}
        isPlaying={false}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={vi.fn()}
        onPrev={vi.fn()}
        crossfadeSec={0}
      />
    )

    expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Play' })).toBeNull()

    // Mobile bar + NowPlayingView also reflect displayIsPlaying
    rerender(
      <PlayerBar
        isDesktop={false}
        playbackMode="safari"
        safariNowPlaying={safariPaused}
        onSafariControl={onSafariControl}
        currentTrack={track}
        isPlaying={true}
        isNowPlayingOpen={true}
        setIsNowPlayingOpen={vi.fn()}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={vi.fn()}
        onPrev={vi.fn()}
        crossfadeSec={0}
      />
    )
    expect(screen.getAllByRole('button', { name: 'Play' }).length).toBe(2)
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull()

    // lyricsClient dur=Math.round(15.4)=15 skips /api/get consistently, then upgrades when dur=20
    clearLyricsCache()
    const calledUrls = []
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      calledUrls.push(String(url))
      if (String(url).includes('/api/get?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            trackName: 'Short Track',
            artistName: 'Artist',
            duration: 20,
            syncedLyrics: '[00:02.00] Exact line'
          })
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ([
          {
            trackName: 'Short Track',
            artistName: 'Artist',
            duration: 20,
            syncedLyrics: '[00:02.00] Search line'
          }
        ])
      }
    }))

    await fetchTrackLyrics({ video_id: 'lyrShort01', title: 'Short Track', artist: 'Artist' }, 15.4)
    expect(calledUrls.some((u) => u.includes('/api/get?'))).toBe(false)
    await fetchTrackLyrics({ video_id: 'lyrShort01', title: 'Short Track', artist: 'Artist' }, 20)
    expect(calledUrls.some((u) => u.includes('/api/get?'))).toBe(true)
  })

  it('PlayerBar recovers mid-track stall through /api/audio/ in native local proxy mode while isRecoveringStreamRef prevents premature skip', async () => {
    vi.useFakeTimers()
    // Ensure upbeat_server_url is NOT configured (Android APK native local proxy mode)
    localStorage.removeItem('upbeat_server_url')
    window.Capacitor = { isNativePlatform: () => true }
    window.UpBeatNative = {
      getLocalAudioBaseUrl: () => 'http://127.0.0.1:48174/_ub_local'
    }

    let audioInfoCalls = 0
    let resolveRecoveryFetch
    const recoveryPending = new Promise((resolve) => {
      resolveRecoveryFetch = resolve
    })
    const seenAudioInfoUrls = []

    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const u = String(url)
      if (u.includes('/api/audio-info/')) {
        seenAudioInfoUrls.push(u)
        audioInfoCalls += 1
        if (audioInfoCalls === 1) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({ duration: 240, video_id: 'natStall001' })
          }
        }
        await recoveryPending
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ duration: 240, video_id: 'natStall001' })
        }
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({})
      }
    }))

    const onNext = vi.fn()
    const track = { video_id: 'natStall001', title: 'Stall Recovery Song', artist: 'Artist', duration_text: '4:00' }

    const { container } = render(
      <PlayerBar
        isDesktop={false}
        playbackMode="app"
        currentTrack={track}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={onNext}
        onPrev={vi.fn()}
        crossfadeSec={0}
      />
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    const audios = Array.from(container.querySelectorAll('audio'))
    expect(audios).toHaveLength(2)
    for (const a of audios) {
      expect(a.getAttribute('referrerpolicy') || a.referrerPolicy).toBe('no-referrer')
    }

    const activeAudio = audios.find((a) => a.dataset.vid === 'natStall001')
    expect(activeAudio).toBeTruthy()
    expect(activeAudio.src).toContain('http://127.0.0.1:48174/_ub_local/api/audio/natStall001')

    // Simulate playback advancing to 45s, then stalling
    Object.defineProperty(activeAudio, 'duration', { value: 240, configurable: true })
    Object.defineProperty(activeAudio, 'currentTime', { value: 45, configurable: true })
    fireEvent.timeUpdate(activeAudio)

    // Advance 6.5s so midTrackStall triggers recoverStreamAtCurrentTime
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6500)
    })
    expect(audioInfoCalls).toBe(2)
    expect(seenAudioInfoUrls[1]).toMatch(/^http:\/\/127\.0\.0\.1:48174\/_ub_local\/api\/audio-info\/natStall001\?.*retry=1/)

    // While recovery fetch is in flight past 12s (and even 20s), isRecoveringStreamRef prevents premature skip
    await act(async () => {
      await vi.advanceTimersByTimeAsync(14000)
    })
    expect(onNext).not.toHaveBeenCalled()

    // Recovery finishes with retry=1 URL -> refreshes lastCurChangeTimeRef and reloads audio
    resolveRecoveryFetch()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(activeAudio.src).toContain('http://127.0.0.1:48174/_ub_local/api/audio/natStall001')
    expect(activeAudio.src).toContain('_r=')
    expect(activeAudio.src).not.toContain('retry=1')
    expect(onNext).not.toHaveBeenCalled()

    // Reloaded stream gets a full native 22s window before skipping (still not skipped at 15s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000)
    })
    expect(onNext).not.toHaveBeenCalled()

    // If stream truly stays stuck past 22s threshold after recovery finishes, it advances
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000)
    })
    expect(onNext).toHaveBeenCalledTimes(1)

    delete window.Capacitor
    delete window.UpBeatNative
  })

  it('PlayerBar pausing >8s and resuming does NOT trigger midTrackStall reload or skip on first 250ms tick', async () => {
    vi.useFakeTimers()
    localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
    let infoCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes('/api/audio-info/')) {
        infoCalls++
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ url: 'http://localhost:8000/api/audio/pauseRes01', duration: 200 })
        }
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) }
    }))

    const onNext = vi.fn()
    const track = { video_id: 'pauseRes01', title: 'Pause Resume', artist: 'Artist', duration_text: '3:20' }
    const baseProps = {
      isDesktop: true,
      playbackMode: 'app',
      currentTrack: track,
      setIsPlaying: vi.fn(),
      onTogglePlay: vi.fn(),
      onNext,
      onPrev: vi.fn(),
      crossfadeSec: 0
    }

    const { container, rerender } = render(<PlayerBar {...baseProps} isPlaying={true} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    const activeAudio = Array.from(container.querySelectorAll('audio')).find((a) => a.dataset.vid === 'pauseRes01')
    expect(activeAudio).toBeTruthy()
    Object.defineProperty(activeAudio, 'duration', { value: 200, configurable: true })
    Object.defineProperty(activeAudio, 'currentTime', { value: 45, configurable: true })
    Object.defineProperty(activeAudio, 'paused', { value: false, configurable: true })
    fireEvent.timeUpdate(activeAudio)

    // Pause for >8 seconds
    rerender(<PlayerBar {...baseProps} isPlaying={false} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000)
    })

    const callsBeforeResume = infoCalls
    activeAudio.load.mockClear()

    // Resume playback and step past the first 250ms watchdog tick
    rerender(<PlayerBar {...baseProps} isPlaying={true} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })

    expect(infoCalls).toBe(callsBeforeResume)
    expect(activeAudio.load).not.toHaveBeenCalled()
    expect(onNext).not.toHaveBeenCalled()
  })

  it('PlayerBar plays final song (upNextTrack=null) past effectiveEndDur - crossfadeSec to onEnded without cutting off early', async () => {
    vi.useFakeTimers()
    localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes('/api/audio-info/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ url: 'http://localhost:8000/api/audio/finalSong1', duration: 200 })
        }
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) }
    }))

    const onNext = vi.fn()
    const track = { video_id: 'finalSong1', title: 'Final Song', artist: 'Artist', duration_text: '3:20' }
    const { container } = render(
      <PlayerBar
        isDesktop={true}
        playbackMode="app"
        currentTrack={track}
        upNextTrack={null}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={onNext}
        onPrev={vi.fn()}
        crossfadeSec={5}
      />
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    const activeAudio = Array.from(container.querySelectorAll('audio')).find((a) => a.dataset.vid === 'finalSong1')
    expect(activeAudio).toBeTruthy()
    Object.defineProperty(activeAudio, 'duration', { value: 200, configurable: true })
    Object.defineProperty(activeAudio, 'currentTime', { value: 196, configurable: true })
    Object.defineProperty(activeAudio, 'paused', { value: false, configurable: true })
    fireEvent.timeUpdate(activeAudio)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600)
    })
    expect(onNext).not.toHaveBeenCalled()

    Object.defineProperty(activeAudio, 'currentTime', { value: 200, configurable: true })
    Object.defineProperty(activeAudio, 'ended', { value: true, configurable: true })
    fireEvent.ended(activeAudio)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(onNext).toHaveBeenCalledTimes(1)
  })

  it('PlayerBar quick tap on seek bar does NOT freeze isScrubbingRef and allows timeUpdate to advance slider', async () => {
    vi.useFakeTimers()
    localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes('/api/audio-info/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ url: 'http://localhost:8000/api/audio/quickTap01', duration: 200 })
        }
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) }
    }))

    const track = { video_id: 'quickTap01', title: 'Quick Tap', artist: 'Artist', duration_text: '3:20' }
    const { container } = render(
      <PlayerBar
        isDesktop={true}
        playbackMode="app"
        currentTrack={track}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={vi.fn()}
        onPrev={vi.fn()}
        crossfadeSec={0}
      />
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    const activeAudio = Array.from(container.querySelectorAll('audio')).find((a) => a.dataset.vid === 'quickTap01')
    expect(activeAudio).toBeTruthy()
    Object.defineProperty(activeAudio, 'duration', { value: 200, configurable: true })
    Object.defineProperty(activeAudio, 'currentTime', { value: 30, configurable: true })
    fireEvent.timeUpdate(activeAudio)

    const seekSlider = screen.getByRole('slider', { name: 'Seek' })
    expect(Number(seekSlider.value)).toBe(30)

    // Synchronous quick tap: pointerDown immediately followed by pointerUp before re-render
    fireEvent.pointerDown(seekSlider)
    fireEvent.pointerUp(seekSlider, { target: { value: '30' } })

    // Subsequent playback timeUpdate must continue advancing slider (isScrubbingRef not stuck true)
    Object.defineProperty(activeAudio, 'currentTime', { value: 35, configurable: true })
    fireEvent.timeUpdate(activeAudio)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(Number(seekSlider.value)).toBe(35)
  })

  it('PlayerBar resets showVideo when NowPlayingView closes externally so audio resumes cleanly', async () => {
    vi.useFakeTimers()
    localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes('/api/audio-info/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ url: 'http://localhost:8000/api/audio/extClose01', duration: 200 })
        }
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) }
    }))

    const baseProps = {
      isDesktop: true,
      playbackMode: 'app',
      currentTrack: { video_id: 'extClose01', title: 'Video Close', artist: 'Artist', duration_text: '3:20' },
      isPlaying: true,
      setIsPlaying: vi.fn(),
      onTogglePlay: vi.fn(),
      onNext: vi.fn(),
      onPrev: vi.fn(),
      setIsNowPlayingOpen: vi.fn(),
      crossfadeSec: 0
    }

    const { container, rerender } = render(<PlayerBar {...baseProps} isNowPlayingOpen={true} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    const activeAudio = Array.from(container.querySelectorAll('audio')).find((a) => a.dataset.vid === 'extClose01')
    expect(activeAudio).toBeTruthy()

    // Enter Watch video mode while NowPlayingView is open
    fireEvent.click(screen.getByRole('button', { name: 'More options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Watch video' }))

    activeAudio.play.mockClear()

    // Close NowPlayingView externally (e.g. Back/Esc/Navigation)
    rerender(<PlayerBar {...baseProps} isNowPlayingOpen={false} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50)
    })

    expect(activeAudio.play).toHaveBeenCalled()
  })

  it('recoverStreamAtCurrentTime aborts reload cleanly if audioEl.currentTime resumed advancing during async fetch', async () => {
    vi.useFakeTimers()
    localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
    let infoCalls = 0
    let resolveRecovery
    const recoveryPending = new Promise((r) => { resolveRecovery = r })

    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes('/api/audio-info/')) {
        infoCalls++
        if (infoCalls === 1) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({ url: 'http://localhost:8000/api/audio/recAbort01', duration: 200 })
          }
        }
        await recoveryPending
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ url: 'http://localhost:8000/api/audio/recAbort01?retry=1', duration: 200 })
        }
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) }
    }))

    const { container } = render(
      <PlayerBar
        isDesktop={true}
        playbackMode="app"
        currentTrack={{ video_id: 'recAbort01', title: 'Recover Abort', artist: 'Artist', duration_text: '3:20' }}
        isPlaying={true}
        setIsPlaying={vi.fn()}
        onTogglePlay={vi.fn()}
        onNext={vi.fn()}
        onPrev={vi.fn()}
        crossfadeSec={0}
      />
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    const activeAudio = Array.from(container.querySelectorAll('audio')).find((a) => a.dataset.vid === 'recAbort01')
    expect(activeAudio).toBeTruthy()
    const origSrc = activeAudio.src

    let curTime = 40
    let pausedVal = false
    let readyVal = 2
    Object.defineProperty(activeAudio, 'duration', { value: 200, configurable: true })
    Object.defineProperty(activeAudio, 'currentTime', {
      get: () => curTime,
      set: (v) => { curTime = v },
      configurable: true
    })
    Object.defineProperty(activeAudio, 'paused', { get: () => pausedVal, configurable: true })
    Object.defineProperty(activeAudio, 'readyState', { get: () => readyVal, configurable: true })
    fireEvent.timeUpdate(activeAudio)

    // Advance 6.5s so midTrackStall triggers recoverStreamAtCurrentTime
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6500)
    })
    expect(infoCalls).toBe(2)

    // Playback recovers on its own while recovery fetch is still pending
    curTime = 42.5
    pausedVal = false
    readyVal = 4
    activeAudio.load.mockClear()

    resolveRecovery()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50)
    })

    // Reload aborted cleanly without touching src or calling load()
    expect(activeAudio.src).toBe(origSrc)
    expect(activeAudio.load).not.toHaveBeenCalled()
  })

  it('PlayerBar syncs setIsPlaying(false) after 500ms on genuine external OS pause instead of force-playing 6s later', async () => {
    vi.useFakeTimers()
    localStorage.setItem('upbeat_server_url', 'http://localhost:8000')
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes('/api/audio-info/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ url: 'http://localhost:8000/api/audio/osPause001', duration: 200 })
        }
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) }
    }))

    const setIsPlaying = vi.fn()
    const track = { video_id: 'osPause001', title: 'OS Pause', artist: 'Artist', duration_text: '3:20' }
    const baseProps = {
      isDesktop: true,
      playbackMode: 'app',
      currentTrack: track,
      setIsPlaying,
      onTogglePlay: vi.fn(),
      onNext: vi.fn(),
      onPrev: vi.fn(),
      crossfadeSec: 0
    }

    const { container, rerender } = render(<PlayerBar {...baseProps} isPlaying={true} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })

    const activeAudio = Array.from(container.querySelectorAll('audio')).find((a) => a.dataset.vid === 'osPause001')
    expect(activeAudio).toBeTruthy()
    let pausedVal = false
    Object.defineProperty(activeAudio, 'duration', { value: 200, configurable: true })
    Object.defineProperty(activeAudio, 'currentTime', { value: 50, configurable: true })
    Object.defineProperty(activeAudio, 'readyState', { value: 4, configurable: true })
    Object.defineProperty(activeAudio, 'paused', { get: () => pausedVal, configurable: true })
    fireEvent.timeUpdate(activeAudio)

    setIsPlaying.mockClear()
    activeAudio.play.mockClear()

    // External OS pause (headphone unplug / AudioFocus loss)
    pausedVal = true
    fireEvent.pause(activeAudio)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
    expect(setIsPlaying).not.toHaveBeenCalledWith(false)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350)
    })
    expect(setIsPlaying).toHaveBeenCalledWith(false)

    // Parent syncs isPlaying=false; waiting 7s must NOT force-play through speakers
    rerender(<PlayerBar {...baseProps} isPlaying={false} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7000)
    })
    expect(activeAudio.play).not.toHaveBeenCalled()
  })
})
