import React, { useState, useEffect, useRef, useCallback } from 'react'
import {
  Play, Pause, SkipForward, SkipBack, Volume2, VolumeX,
  Music, Heart, Loader2, ListMusic, Moon, Shuffle, Repeat, Repeat1, Users, Maximize2, MessageSquareQuote
} from 'lucide-react'
import { artUrl } from '../ui/primitives'
import { getApiBase, hasBackend, getAudioSource, getCachedAudioSource, invalidateCachedAudioSource, resolveStandaloneAudio, searchYouTubeStandalone, getTrackDownloadUrl, openExternalUrl, prewarmTrack } from '../standaloneApi'
import { isTrackDownloaded, saveTrackOffline, createOfflineAudioUrl, subscribeOfflineChanges, pruneIdleAudioUrls } from '../offlineStorage'
import { useAlbumColor, DEFAULT_LAVENDER_THEME } from '../utils/colorExtractor'
import NowPlayingView from './NowPlayingView'
import SleepTimerModal from './SleepTimerModal'

function formatTime(sec) {
  if (!sec || isNaN(sec) || sec < 0) return '0:00'
  const s = Math.round(sec)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const remSec = s % 60
  if (h > 0) {
    return `${h}:${m.toString().padStart(2, '0')}:${remSec.toString().padStart(2, '0')}`
  }
  return `${m}:${remSec.toString().padStart(2, '0')}`
}

function parseDurationText(str) {
  if (!str) return 0
  if (typeof str === 'number' && isFinite(str) && str > 0) return Math.round(str)
  if (typeof str !== 'string' || str === '--:--') return 0
  const clean = str.trim()
  if (/^\d+$/.test(clean)) return parseInt(clean, 10)
  const parts = clean.split(':').map(Number)
  if (parts.some((n) => isNaN(n))) return 0
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  return 0
}

const PLACEHOLDER_DURATIONS = new Set(['3:30', '3:42', '3:45', '3:00', '8:29', '8:08'])

function isSbrOrVbrBloat(baseDur, candDur) {
  return (
    typeof baseDur === 'number' &&
    typeof candDur === 'number' &&
    isFinite(baseDur) &&
    isFinite(candDur) &&
    baseDur > 0 &&
    candDur > 0 &&
    ((candDur >= baseDur * 1.85 && candDur <= baseDur * 2.25) || candDur >= baseDur * 2.6)
  )
}

export default function PlayerBar({
  currentTrack,
  isPlaying,
  setIsPlaying,
  onTogglePlay,
  onNext,
  onPrev,
  playbackMode,
  setPlaybackMode,
  onPushToSafari,
  safariNowPlaying,
  onSafariControl,
  onTrackResolved,
  isTrackFavorite,
  onToggleFavorite,
  onToggleQueue,
  queueCount = 0,
  isQueueOpen = false,
  isNowPlayingOpen,
  setIsNowPlayingOpen,
  crossfadeSec: externalCrossfadeSec,
  setCrossfadeSec: externalSetCrossfadeSec,
  isShuffle: externalIsShuffle,
  setIsShuffle: externalSetIsShuffle,
  onToggleShuffle: externalOnToggleShuffle,
  repeatMode: externalRepeatMode,
  setRepeatMode: externalSetRepeatMode,
  onCycleRepeat: externalOnCycleRepeat,
  onToggleLoopSong: externalOnToggleLoopSong,
  onUserSeek,
  isDesktop = false,
  playingFromTitle = '',
  rightPanelOpen = false,
  onToggleRightPanel,
  jamActive = false,
  jamReactions = [],
  onOpenJam,
  onGoToArtist,
  onStartRadio,
  onAddToPlaylist,
  upNextTrack = null
}) {
  const [internalNowPlaying, setInternalNowPlaying] = useState(false)
  const nowPlayingOpen = typeof isNowPlayingOpen === 'boolean' ? isNowPlayingOpen : internalNowPlaying
  const setNowPlayingOpen = setIsNowPlayingOpen || setInternalNowPlaying

  const [internalCrossfadeSec, setInternalCrossfadeSec] = useState(() => {
    try {
      const saved = localStorage.getItem('upbeat_crossfade_sec')
      return saved !== null ? Math.max(0, Math.min(12, parseInt(saved, 10) || 0)) : 5
    } catch {
      return 5
    }
  })
  const effectiveCrossfadeSec = typeof externalCrossfadeSec === 'number' ? externalCrossfadeSec : internalCrossfadeSec
  const handleChangeCrossfade = useCallback((val) => {
    const clean = Math.max(0, Math.min(12, Math.round(Number(val) || 0)))
    if (externalSetCrossfadeSec) {
      externalSetCrossfadeSec(clean)
    } else {
      setInternalCrossfadeSec(clean)
    }
    try {
      localStorage.setItem('upbeat_crossfade_sec', String(clean))
    } catch {}
  }, [externalSetCrossfadeSec])

  const [internalShuffle, setInternalShuffle] = useState(false)
  const isShuffle = typeof externalIsShuffle === 'boolean' ? externalIsShuffle : internalShuffle
  const setIsShuffle = externalSetIsShuffle || setInternalShuffle
  const handleToggleShuffle = externalOnToggleShuffle || (() => setIsShuffle((prev) => !prev))
  const [internalRepeatMode, setInternalRepeatMode] = useState(() => {
    try {
      const saved = localStorage.getItem('upbeat_repeat_mode')
      return saved === 'all' || saved === 'one' ? saved : 'off'
    } catch {
      return 'off'
    }
  }) // 'off', 'all', 'one'
  const repeatMode = externalRepeatMode || internalRepeatMode
  const setRepeatMode = externalSetRepeatMode || setInternalRepeatMode
  const [showVideo, setShowVideo] = useState(false)
  const [showLyrics, setShowLyrics] = useState(false)
  const [volume, setVolume] = useState(80)
  const [isMuted, setIsMuted] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [durationState, setDurationState] = useState({ key: '', val: 0 })
  const [isScrubbing, setIsScrubbing] = useState(false)
  const [scrubTime, setScrubTime] = useState(0)
  const [resolvedVid, setResolvedVid] = useState('')
  const [isLoadingStream, setIsLoadingStream] = useState(false)
  const [useIframeFallback, setUseIframeFallback] = useState(false)

  const [sleepTimer, setSleepTimer] = useState({
    active: false,
    mode: 'off', // 'off' | 'minutes' | 'end_of_track'
    targetTimestamp: null,
    totalDurationSec: 0,
    fadeOut: true,
    remainingSec: 0
  })
  const [isSleepModalOpen, setIsSleepModalOpen] = useState(false)
  const sleepTimerRef = useRef(sleepTimer)
  useEffect(() => {
    sleepTimerRef.current = sleepTimer
  }, [sleepTimer])

  const crossfadeSecRef = useRef(effectiveCrossfadeSec)
  const autoCrossfadeDurationMsRef = useRef(0)
  const volumeRef = useRef(volume)
  const isMutedRef = useRef(isMuted)
  const repeatModeRef = useRef(repeatMode)
  useEffect(() => {
    crossfadeSecRef.current = effectiveCrossfadeSec
  }, [effectiveCrossfadeSec])
  useEffect(() => {
    volumeRef.current = volume
    isMutedRef.current = isMuted
  }, [volume, isMuted])
  useEffect(() => {
    repeatModeRef.current = repeatMode
    try {
      localStorage.setItem('upbeat_repeat_mode', repeatMode)
    } catch {}
    const shouldLoop = repeatMode === 'one' && !(sleepTimer?.active && sleepTimer?.mode === 'end_of_track')
    ;[audioRefA.current, audioRefB.current].forEach((a) => {
      if (a) {
        try {
          a.loop = a === (activeDeckRef.current === 'A' ? audioRefA.current : audioRefB.current) && shouldLoop
        } catch {}
      }
    })
  }, [repeatMode, sleepTimer?.active, sleepTimer?.mode, resolvedVid])

  const audioRefA = useRef(null)
  const audioRefB = useRef(null)
  const activeDeckRef = useRef('A')
  const incomingDeckRef = useRef('')
  const fadeIntervalRef = useRef(null)
  const fadeOutAudioRef = useRef(null) // outgoing deck while a crossfade is running
  const upNextTrackRef = useRef(upNextTrack)
  upNextTrackRef.current = upNextTrack
  const standbyPreloadAttemptedVidRef = useRef('')

  const getActiveAudio = () => (activeDeckRef.current === 'A' ? audioRefA.current : audioRefB.current)
  const getInactiveAudio = () => (activeDeckRef.current === 'A' ? audioRefB.current : audioRefA.current)

  // Fully releases a deck. Clears dataset.vid first so unmount/error events are ignored.
  const unloadAudio = (audio) => {
    if (!audio) return
    audio.dataset.vid = ''
    delete audio.dataset.standbyVid
    delete audio.dataset.targetDur
    try {
      audio.playbackRate = 1.0
      audio.preservesPitch = true
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
    } catch {}
  }

  // Computes authoritative effective end duration for crossfade & stall checks:
  // rejects SBR 2x (1.85x-2.25x) / extreme VBR bloat (>= 2.6x) while allowing legitimate longer cuts.
  const computeEffectiveEndDuration = (targetDur, rawDur) => {
    const tDur = Number(targetDur) > 0 ? Number(targetDur) : 0
    const rDur = typeof rawDur === 'number' && isFinite(rawDur) && rawDur > 0 ? rawDur : 0
    if (tDur <= 0) return rDur
    if (rDur <= 0) return tDur
    if (isSbrOrVbrBloat(tDur, rDur)) return tDur
    if (rDur < tDur && tDur - rDur <= 45 && rDur > 15) return rDur
    return rDur > tDur ? rDur : tDur
  }

  // Instantly completes any running crossfade: stops the outgoing deck and restores the
  // incoming (active) deck to full volume. Prevents a stale fade from wiping a newly
  // loaded song or leaving the player stuck at a partial volume.
  const finishCrossfadeNow = () => {
    if (fadeIntervalRef.current) {
      clearInterval(fadeIntervalRef.current)
      fadeIntervalRef.current = null
    }
    incomingDeckRef.current = ''
    const outgoing = fadeOutAudioRef.current
    fadeOutAudioRef.current = null
    const active = getActiveAudio()
    if (outgoing && outgoing !== active) {
      unloadAudio(outgoing)
    }
    if (active) {
      try {
        active.volume = isMutedRef.current ? 0 : volumeRef.current / 100
      } catch {}
    }
  }

  const playerRef = useRef(null)
  const currentVidRef = useRef('')
  const fallbackQueueRef = useRef([])
  const endedTriggeredRef = useRef(false)
  const endedTriggeredTrackKeyRef = useRef('')
  const hasPrewarmedNextRef = useRef(false)
  const loadWatchdogRef = useRef(null)
  const loadWatchdogGraceRef = useRef(null)
  const errorRetryCountRef = useRef({})
  const nearEndStallTimerRef = useRef(null)
  const externalPauseTimerRef = useRef(null)
  const resolvedVidRef = useRef(resolvedVid)
  resolvedVidRef.current = resolvedVid
  const useIframeFallbackRef = useRef(useIframeFallback)
  useIframeFallbackRef.current = useIframeFallback
  const showVideoRef = useRef(showVideo)
  showVideoRef.current = showVideo

  const clearLoadWatchdog = () => {
    if (loadWatchdogRef.current) {
      clearTimeout(loadWatchdogRef.current)
      loadWatchdogRef.current = null
    }
    if (loadWatchdogGraceRef.current) {
      clearTimeout(loadWatchdogGraceRef.current)
      loadWatchdogGraceRef.current = null
    }
  }

  const clearNearEndStallCheck = () => {
    if (nearEndStallTimerRef.current) {
      clearTimeout(nearEndStallTimerRef.current)
      nearEndStallTimerRef.current = null
    }
  }

  const clearExternalPauseCheck = () => {
    if (externalPauseTimerRef.current) {
      clearTimeout(externalPauseTimerRef.current)
      externalPauseTimerRef.current = null
    }
  }

  const trackRef = useRef(currentTrack)
  const getTrackTriggerKey = (vid = resolvedVidRef.current) => {
    const t = trackRef.current
    return `${vid || ''}_${t?.video_id || ''}_${t?.title || ''}`
  }
  const isEndTriggered = (vid = resolvedVidRef.current) =>
    endedTriggeredRef.current || (endedTriggeredTrackKeyRef.current && endedTriggeredTrackKeyRef.current === getTrackTriggerKey(vid))
  const markEndTriggered = (vid = resolvedVidRef.current) => {
    endedTriggeredRef.current = true
    endedTriggeredTrackKeyRef.current = getTrackTriggerKey(vid)
  }
  const clearEndTriggered = () => {
    endedTriggeredRef.current = false
    endedTriggeredTrackKeyRef.current = ''
  }

  const isScrubbingRef = useRef(false)
  const scrubTimeRef = useRef(0)
  const lastNativeReportSecRef = useRef(0)
  const currentTimeRef = useRef(0)
  const lastUiTimeRef = useRef(-1)
  const isDocumentHiddenRef = useRef(false)
  const nowPlayingOpenRef = useRef(false)
  const showLyricsRef = useRef(false)

  useEffect(() => {
    nowPlayingOpenRef.current = Boolean(nowPlayingOpen)
    showLyricsRef.current = Boolean(showLyrics)
  }, [nowPlayingOpen, showLyrics])

  useEffect(() => {
    if (!nowPlayingOpen && showVideo) {
      showVideoRef.current = false
      setShowVideo(false)
    }
  }, [nowPlayingOpen, showVideo])

  const syncUiCurrentTime = (cur, force = false) => {
    currentTimeRef.current = cur
    if (isDocumentHiddenRef.current) return
    const minDelta = (nowPlayingOpenRef.current && showLyricsRef.current) ? 0.22 : 0.48
    if (force || cur < 0.3 || Math.abs(cur - lastUiTimeRef.current) >= minDelta) {
      lastUiTimeRef.current = cur
      setCurrentTime(cur)
    }
  }

  useEffect(() => {
    const handleVisChange = () => {
      isDocumentHiddenRef.current = document.hidden
      if (!document.hidden) {
        lastUiTimeRef.current = currentTimeRef.current
        setCurrentTime(currentTimeRef.current)
      }
    }
    document.addEventListener('visibilitychange', handleVisChange)
    return () => document.removeEventListener('visibilitychange', handleVisChange)
  }, [])

  // Global fix for HE-AAC / SBR 2x duration desync and player freeze bug
  const authoritativeDurationRef = useRef(0)
  const durationTrackKeyRef = useRef('')
  const hasVerifiedStreamDurRef = useRef(false)
  const isLoadingStreamRef = useRef(false)
  isLoadingStreamRef.current = isLoadingStream
  const playbackModeRef = useRef(playbackMode)
  playbackModeRef.current = playbackMode
  const onSafariControlRef = useRef(onSafariControl)
  onSafariControlRef.current = onSafariControl
  const safariNowPlayingRef = useRef(safariNowPlaying)
  safariNowPlayingRef.current = safariNowPlaying
  const lastCurPosRef = useRef(0)
  const lastCurChangeTimeRef = useRef(Date.now())

  const setDuration = useCallback((val) => {
    const nextVal = Number(val) || 0
    const nextKey = durationTrackKeyRef.current
    setDurationState((prev) => (prev.key === nextKey && prev.val === nextVal ? prev : { key: nextKey, val: nextVal }))
  }, [])

  const emitPlaybackSync = () => {
    try {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('upbeat-playback-sync'))
      }
    } catch {}
  }

  // Defends against the WebKit / Chromium HE-AAC SBR bug (2x duration) and
  // 32kbps partial VBR bitrate estimation bug (which falsely inflates 4:00 -> 15:32).
  const sanitizeDuration = (rawDur, targetEl = null) => {
    if (useIframeFallbackRef.current) return
    if (typeof rawDur !== 'number' || !isFinite(rawDur) || rawDur <= 0) return

    const roundedRaw = Math.round(rawDur)
    if (roundedRaw <= 0) return

    const authDur = authoritativeDurationRef.current
    const updateDeckTargetDur = (val) => {
      const deckEl = targetEl || getActiveAudio()
      if (deckEl && resolvedVidRef.current && deckEl.dataset.vid === resolvedVidRef.current) {
        deckEl.dataset.targetDur = String(val)
      }
    }

    if (authDur > 0) {
      // The authoritative duration is established from official YouTube track metadata
      // and /api/audio-info. If authDur was a bogus short value (e.g. <=60s) or an unverified
      // placeholder (e.g. 3:30) and the audio element reports a non-bloated duration, update authDur!
      const canOverridePlaceholder =
        !hasVerifiedStreamDurRef.current &&
        PLACEHOLDER_DURATIONS.has(trackRef.current?.duration_text) &&
        rawDur > 15 &&
        !isSbrOrVbrBloat(authDur, rawDur)
      const isLikelySbr2x = rawDur >= authDur * 1.85 && rawDur <= authDur * 2.25
      if ((authDur <= 60 && rawDur > 75 && !isLikelySbr2x) || canOverridePlaceholder) {
        if (roundedRaw !== authDur) {
          authoritativeDurationRef.current = roundedRaw
          setDuration(roundedRaw)
          updateDeckTargetDur(roundedRaw)
          emitPlaybackSync()
          return
        }
      }
      setDuration(authDur)
    } else {
      authoritativeDurationRef.current = roundedRaw
      setDuration(roundedRaw)
      updateDeckTargetDur(roundedRaw)
      emitPlaybackSync()
    }
  }

  const onNextRef = useRef(onNext)
  const onPrevRef = useRef(onPrev)
  const isPlayingRef = useRef(isPlaying)
  useEffect(() => {
    onNextRef.current = onNext
  }, [onNext])
  useEffect(() => {
    onPrevRef.current = onPrev
  }, [onPrev])
  useEffect(() => {
    isPlayingRef.current = isPlaying
  }, [isPlaying])
  useEffect(() => {
    isScrubbingRef.current = isScrubbing
  }, [isScrubbing])

  const track = currentTrack || (safariNowPlaying ? {
    title: safariNowPlaying.title || 'Safari Audio',
    artist: safariNowPlaying.artist || 'Safari',
    thumbnail: safariNowPlaying.thumbnail || '',
    video_id: safariNowPlaying.video_id || '',
    duration: Number(safariNowPlaying.duration || 0),
    fallback_ids: [],
    url: safariNowPlaying.url || ''
  } : null)
  trackRef.current = track

  const isSafariMode = playbackMode === 'safari'
  const displayIsPlaying =
    isSafariMode && typeof safariNowPlaying?.isPlaying === 'boolean'
      ? safariNowPlaying.isPlaying
      : isPlaying
  const currentTrackKey = track ? (track.video_id || `${track.title || ''}|${track.artist || ''}`) : ''
  if (durationTrackKeyRef.current !== currentTrackKey) {
    durationTrackKeyRef.current = currentTrackKey
    hasVerifiedStreamDurRef.current = false
    const cachedMeta = track?.video_id ? getCachedAudioSource(track.video_id) : null
    authoritativeDurationRef.current =
      parseDurationText(track?.duration_text) ||
      Number(track?.duration_sec || 0) ||
      Number(track?.duration || 0) ||
      Number(cachedMeta?.duration || 0)
  }
  const duration = durationState.key === currentTrackKey ? durationState.val : 0
  const effectiveDuration =
    duration > 0
      ? duration
      : (authoritativeDurationRef.current > 0
          ? authoritativeDurationRef.current
          : parseDurationText(track?.duration_text))
  const effectiveDurationRef = useRef(effectiveDuration)
  effectiveDurationRef.current = effectiveDuration
  const thumbUrl = (track ? artUrl(track) : '') || track?.thumbnail || (resolvedVid ? `https://i.ytimg.com/vi/${resolvedVid}/hqdefault.jpg` : '')
  const albumColor = useAlbumColor(thumbUrl)

  // Dynamic Subtle Playing-Song Ambient Aura across the App (~5% Touch)
  useEffect(() => {
    if (typeof document === 'undefined') return
    const root = document.documentElement
    if (track && albumColor && albumColor.rgb) {
      root.style.setProperty('--song-glow-1', `rgba(${albumColor.rgb}, 0.07)`)
      root.style.setProperty('--song-glow-2', `rgba(${albumColor.rgb}, 0.04)`)
      root.style.setProperty('--song-glow-3', `rgba(${albumColor.rgb}, 0.05)`)
      root.style.setProperty('--song-primary', albumColor.primary)
      root.style.setProperty('--song-accent', albumColor.accent || albumColor.primary)
      root.style.setProperty('--album', albumColor.primary)
    } else {
      root.style.setProperty('--song-glow-1', 'transparent')
      root.style.setProperty('--song-glow-2', 'transparent')
      root.style.setProperty('--song-glow-3', 'transparent')
      root.style.setProperty('--song-primary', '#F43F5E')
      root.style.setProperty('--song-accent', '#F43F5E')
      root.style.setProperty('--album', '#2A2A2F')
    }
  }, [track, albumColor])

  const miniArt = thumbUrl
  const swipeRef = useRef(null)
  const cycleRepeat = externalOnCycleRepeat || (() => setRepeatMode((m) => (m === 'off' ? 'all' : m === 'all' ? 'one' : 'off')))
  const handleToggleLoopSong = externalOnToggleLoopSong || (() => setRepeatMode((m) => (m === 'one' ? 'off' : 'one')))

  // Other surfaces (desktop right panel) can ask for the lyrics view
  useEffect(() => {
    const openLyrics = () => {
      setShowLyrics(true)
      setNowPlayingOpen(true)
    }
    window.addEventListener('upbeat-open-lyrics', openLyrics)
    return () => window.removeEventListener('upbeat-open-lyrics', openLyrics)
  }, [setNowPlayingOpen])
  const displayTime = Math.min(
    isScrubbing ? scrubTime : currentTime,
    effectiveDuration > 0 ? effectiveDuration : Infinity
  )
  const progressPct = effectiveDuration > 0 ? Math.min(100, (displayTime / effectiveDuration) * 100) : 0
  const volumeVal = isMuted ? 0 : volume
  const isFav = track && isTrackFavorite ? isTrackFavorite(track) : false
  const [downloadState, setDownloadState] = useState('idle')
  const [isDownloaded, setIsDownloaded] = useState(false)
  const [isPlayingOffline, setIsPlayingOffline] = useState(false)

  // Track whether currently selected track is downloaded
  useEffect(() => {
    let active = true
    const checkDl = async () => {
      const vid = track?.video_id || resolvedVid
      if (!vid) {
        if (active) setIsDownloaded(false)
        return
      }
      const downloaded = await isTrackDownloaded(vid)
      if (active) setIsDownloaded(downloaded)
    }
    checkDl()
    const unsub = subscribeOfflineChanges(() => checkDl())
    return () => {
      active = false
      unsub()
    }
  }, [track?.video_id, resolvedVid])

  const handleDownload = async (targetTrack = track) => {
    if (!targetTrack) return
    const vid = targetTrack.video_id || resolvedVid
    if (!vid) return

    setDownloadState('downloading')
    try {
      const fullTrack = {
        ...targetTrack,
        video_id: vid,
        thumbnail: targetTrack.thumbnail || thumbUrl || ''
      }

      // 1. Save directly into client IndexedDB offline storage (for instant offline playback on Mac & Android)
      await saveTrackOffline(fullTrack)

      // 2. Also trigger native file download (saves to ~/Downloads in macOS app or browser)
      const title = (fullTrack.title || 'Track').replace(/[\\/*?:"<>|]/g, '').trim()
      const artist = (fullTrack.artist || '').replace(/[\\/*?:"<>|]/g, '').trim()
      const cleanFileName = artist && !title.toLowerCase().includes(artist.toLowerCase())
        ? `${artist} - ${title}.m4a`
        : `${title}.m4a`

      let blobUrl = null
      try {
        blobUrl = await createOfflineAudioUrl(vid)
      } catch {}

      let downloadUrl = blobUrl || getTrackDownloadUrl(fullTrack)
      if (!downloadUrl) {
        const src = await getAudioSource(vid)
        downloadUrl = typeof src === 'string' ? src : src?.url
      }

      if (downloadUrl) {
        const a = document.createElement('a')
        a.href = downloadUrl
        a.download = cleanFileName
        document.body.appendChild(a)
        a.click()
        setTimeout(() => {
          try {
            document.body.removeChild(a)
            if (blobUrl) URL.revokeObjectURL(blobUrl)
          } catch {}
        }, 1500)
      }

      setDownloadState('success')
      setIsDownloaded(true)
      setTimeout(() => setDownloadState('idle'), 2200)
    } catch (err) {
      console.error('Download error:', err)
      setDownloadState('idle')
    }
  }

  // Centralized playback telemetry for Android media session and macOS WKScriptMessageHandler
  const notifyNativePlayback = useCallback((playing, curSec, durSec, customTrack, customThumb) => {
    const t = customTrack || track
    const title = t?.title || 'UpBeat'
    const artist = t?.artist || ''
    const thumb = customThumb || thumbUrl || (resolvedVid ? `https://i.ytimg.com/vi/${resolvedVid}/hqdefault.jpg` : '')
    const d = Math.round(durSec ?? (effectiveDurationRef.current || 0))
    const c = Math.round(curSec ?? (currentTimeRef.current || 0))

    // 1. Android Capacitor Native Media Session
    if (window.UpBeatNative?.updatePlayback) {
      try {
        window.UpBeatNative.updatePlayback(Boolean(playing), title, artist, thumb, d, c)
      } catch {}
    }

    // 2. macOS Native WKScriptMessageHandler
    if (window.webkit?.messageHandlers?.upbeatNative?.postMessage) {
      try {
        window.webkit.messageHandlers.upbeatNative.postMessage({
          isPlaying: Boolean(playing),
          title,
          artist,
          thumbnail: thumb,
          duration: d,
          currentTime: c
        })
      } catch {}
    }
  }, [track, thumbUrl, resolvedVid])
  const notifyNativePlaybackRef = useRef(notifyNativePlayback)
  notifyNativePlaybackRef.current = notifyNativePlayback

  const restoreVolume = useCallback(() => {
    const baseVol = isMuted ? 0 : volume / 100
    const activeAudio = getActiveAudio()
    if (activeAudio) {
      try {
        activeAudio.volume = baseVol
      } catch {}
    }
    const p = playerRef.current
    if (p && typeof p.setVolume === 'function') {
      try {
        p.setVolume(isMuted ? 0 : volume)
      } catch {}
    }
  }, [isMuted, volume])

  const handleTrackEnded = useCallback(() => {
    if (sleepTimerRef.current?.active && sleepTimerRef.current?.mode === 'end_of_track') {
      setSleepTimer({
        active: false,
        mode: 'off',
        targetTimestamp: null,
        totalDurationSec: 0,
        fadeOut: true,
        remainingSec: 0
      })
      const active = getActiveAudio()
      if (active) {
        try {
          active.pause()
          active.volume = isMutedRef.current ? 0 : volumeRef.current / 100
        } catch {}
      }
      const p = playerRef.current
      if (p && typeof p.pauseVideo === 'function') {
        try {
          p.pauseVideo()
          p.setVolume(isMutedRef.current ? 0 : volumeRef.current)
        } catch {}
      }
      isPlayingRef.current = false
      setIsPlaying(false)
      notifyNativePlaybackRef.current?.(false, currentTimeRef.current, effectiveDurationRef.current)
      return true
    }
    if (repeatModeRef.current === 'one') {
      clearEndTriggered()
      errorRetryCountRef.current = {}
      prematureRetryVidRef.current = ''
      lastCurPosRef.current = 0
      lastCurChangeTimeRef.current = Date.now()
      currentTimeRef.current = 0
      setCurrentTime(0)
      const active = getActiveAudio()
      if (!useIframeFallbackRef.current && active) {
        try {
          active.currentTime = 0
          active.play().catch(() => {})
        } catch {}
      } else if (playerRef.current && typeof playerRef.current.seekTo === 'function') {
        try {
          playerRef.current.seekTo(0, true)
          playerRef.current.playVideo()
        } catch {}
      }
      notifyNativePlaybackRef.current?.(true, 0, effectiveDurationRef.current)
      return true
    }
    return false
  }, [setIsPlaying])
  const handleTrackEndedRef = useRef(handleTrackEnded)
  handleTrackEndedRef.current = handleTrackEnded

  const handleSetSleepTimer = useCallback((type, fadeOut = true) => {
    restoreVolume()
    if (type === 'end_of_track') {
      setSleepTimer({
        active: true,
        mode: 'end_of_track',
        targetTimestamp: null,
        totalDurationSec: 0,
        fadeOut,
        remainingSec: 0
      })
    } else if (typeof type === 'number' && type > 0) {
      const sec = Math.round(type * 60)
      const target = Date.now() + sec * 1000
      setSleepTimer({
        active: true,
        mode: 'minutes',
        targetTimestamp: target,
        totalDurationSec: sec,
        fadeOut,
        remainingSec: sec
      })
    }
  }, [restoreVolume])

  const handleCancelSleepTimer = useCallback(() => {
    restoreVolume()
    setSleepTimer({
      active: false,
      mode: 'off',
      targetTimestamp: null,
      totalDurationSec: 0,
      fadeOut: true,
      remainingSec: 0
    })
  }, [restoreVolume])

  const handleAddSleepMinutes = useCallback((mins) => {
    restoreVolume()
    setSleepTimer((prev) => {
      if (!prev.active || prev.mode !== 'minutes' || !prev.targetTimestamp) return prev
      const addMs = mins * 60 * 1000
      const newTarget = prev.targetTimestamp + addMs
      const remaining = Math.max(0, Math.round((newTarget - Date.now()) / 1000))
      return {
        ...prev,
        targetTimestamp: newTarget,
        totalDurationSec: prev.totalDurationSec + mins * 60,
        remainingSec: remaining
      }
    })
  }, [restoreVolume])

  // Countdown timer effect
  useEffect(() => {
    if (!sleepTimer.active || sleepTimer.mode !== 'minutes' || !sleepTimer.targetTimestamp) {
      return
    }

    const interval = setInterval(() => {
      const now = Date.now()
      const remaining = Math.max(0, Math.round((sleepTimer.targetTimestamp - now) / 1000))

      setSleepTimer((prev) => {
        if (!prev.active || prev.mode !== 'minutes') return prev
        return { ...prev, remainingSec: remaining }
      })

      // Smooth volume fade-out over last 30 seconds
      const baseVol = isMutedRef.current ? 0 : volumeRef.current / 100
      if (sleepTimer.fadeOut && remaining <= 30 && remaining > 0) {
        const fadeFactor = remaining / 30
        const fadedVol = Math.max(0, Math.min(baseVol, baseVol * fadeFactor))
        const activeAudio = getActiveAudio()
        if (activeAudio) {
          try {
            activeAudio.volume = fadedVol
          } catch {}
        }
        const p = playerRef.current
        if (p && typeof p.setVolume === 'function') {
          try {
            p.setVolume(fadedVol * 100)
          } catch {}
        }
      }

      if (remaining <= 0) {
        clearInterval(interval)
        const activeAudio = getActiveAudio()
        if (activeAudio) {
          try {
            activeAudio.pause()
            activeAudio.volume = baseVol
          } catch {}
        }
        const p = playerRef.current
        if (p && typeof p.pauseVideo === 'function') {
          try {
            p.pauseVideo()
            p.setVolume(isMutedRef.current ? 0 : volumeRef.current)
          } catch {}
        }
        isPlayingRef.current = false
        setIsPlaying(false)
        notifyNativePlaybackRef.current?.(false, currentTimeRef.current, effectiveDurationRef.current)
        setSleepTimer({
          active: false,
          mode: 'off',
          targetTimestamp: null,
          totalDurationSec: 0,
          fadeOut: true,
          remainingSec: 0
        })
      }
    }, 1000)

    return () => clearInterval(interval)
  }, [sleepTimer.active, sleepTimer.mode, sleepTimer.targetTimestamp, sleepTimer.fadeOut, setIsPlaying])

  // Prime both audio decks on first user interaction so Safari never blocks background transitions
  const primedRef = useRef(false)
  const primeAudioEngines = useCallback(() => {
    if (primedRef.current) return
    primedRef.current = true
    const silentUri = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA'
    ;[audioRefA.current, audioRefB.current].forEach((audio) => {
      if (audio && !audio.getAttribute('src')) {
        audio.src = silentUri
        audio.play().then(() => {
          // Only reset if a real song hasn't been loaded into this deck meanwhile —
          // otherwise this would wipe the user's first song and leave the player silent.
          if (audio.src !== silentUri) return
          audio.pause()
          audio.currentTime = 0
          audio.removeAttribute('src')
          audio.load()
        }).catch(() => {})
      }
    })
  }, [])

  useEffect(() => {
    const handleGesture = () => primeAudioEngines()
    window.addEventListener('pointerdown', handleGesture, { once: true, passive: true })
    window.addEventListener('keydown', handleGesture, { once: true })
    return () => {
      window.removeEventListener('pointerdown', handleGesture)
      window.removeEventListener('keydown', handleGesture)
    }
  }, [primeAudioEngines])

  const pendingSeekSecRef = useRef(null)
  const deferredTrackSeekRef = useRef(null)
  const lastEffectTrackRef = useRef({ vid: '', title: '', artist: '' })
  const prematureRetryVidRef = useRef('')
  const isRecoveringStreamRef = useRef(false)
  const commitSeekRef = useRef(null)

  const isExpectedTrackVid = (expectedVid) => {
    if (!expectedVid) return true
    if (expectedVid === resolvedVidRef.current) return true
    return Boolean(resolvedVidRef.current && lastEffectTrackRef.current?.vid === expectedVid)
  }

  const commitSeek = (targetSec, fromRemoteJam = false, expectedVid = null) => {
    const sec = Math.max(0, Number(targetSec) || 0)
    if (!isExpectedTrackVid(expectedVid)) {
      deferredTrackSeekRef.current = { vid: expectedVid, sec }
      return
    }
    finishCrossfadeNow()
    clearNearEndStallCheck()
    currentTimeRef.current = sec
    setCurrentTime(sec)
    lastCurPosRef.current = sec
    lastCurChangeTimeRef.current = Date.now()
    clearEndTriggered()
    lastNativeReportSecRef.current = sec
    notifyNativePlaybackRef.current?.(Boolean(isPlayingRef.current), sec, effectiveDurationRef.current)
    restoreVolume()
    if (!fromRemoteJam && onUserSeek) {
      try {
        onUserSeek(sec)
      } catch {}
    }
    const activeAudio = getActiveAudio()
    if (!useIframeFallbackRef.current && activeAudio) {
      try {
        if (activeAudio.readyState >= 1 && activeAudio.dataset.vid === resolvedVidRef.current) {
          activeAudio.currentTime = sec
          pendingSeekSecRef.current = null
        } else {
          pendingSeekSecRef.current = sec
        }
      } catch {}
      emitPlaybackSync()
      return
    }
    const p = playerRef.current
    if (p && typeof p.seekTo === 'function') {
      try {
        p.seekTo(sec, true)
      } catch {}
    }
    emitPlaybackSync()
  }
  commitSeekRef.current = commitSeek

  const forcePauseDirect = (targetSec, expectedVid = null) => {
    isPlayingRef.current = false
    setIsPlaying(false)
    clearNearEndStallCheck()
    finishCrossfadeNow()
    ;[audioRefA.current, audioRefB.current].forEach((a) => {
      if (a) {
        try {
          a.playbackRate = 1.0
          a.pause()
        } catch {}
      }
    })
    if (playerRef.current && typeof playerRef.current.pauseVideo === 'function') {
      try {
        playerRef.current.pauseVideo()
      } catch {}
    }
    if (!isExpectedTrackVid(expectedVid)) {
      if (typeof targetSec === 'number' && !isNaN(targetSec) && targetSec >= 0) {
        deferredTrackSeekRef.current = { vid: expectedVid, sec: Math.max(0, Number(targetSec) || 0) }
      }
      if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
        try {
          navigator.mediaSession.playbackState = 'paused'
        } catch {}
      }
      emitPlaybackSync()
      return
    }
    if (typeof targetSec === 'number' && !isNaN(targetSec) && targetSec >= 0) {
      const sec = Math.max(0, Number(targetSec) || 0)
      currentTimeRef.current = sec
      setCurrentTime(sec)
      lastCurPosRef.current = sec
      const activeAudio = getActiveAudio()
      if (!useIframeFallbackRef.current && activeAudio) {
        try {
          if (activeAudio.readyState >= 1 && activeAudio.dataset.vid === resolvedVidRef.current) {
            if (Math.abs((activeAudio.currentTime || 0) - sec) > 0.15) {
              activeAudio.currentTime = sec
            }
            pendingSeekSecRef.current = null
          } else {
            pendingSeekSecRef.current = sec
          }
        } catch {}
      } else if (playerRef.current && typeof playerRef.current.seekTo === 'function') {
        try {
          playerRef.current.seekTo(sec, true)
        } catch {}
      }
    }
    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      try {
        navigator.mediaSession.playbackState = 'paused'
      } catch {}
    }
    notifyNativePlaybackRef.current?.(false, currentTimeRef.current || 0, effectiveDurationRef.current)
    emitPlaybackSync()
  }

  const forcePlayDirect = (targetSec, expectedVid = null) => {
    isPlayingRef.current = true
    setIsPlaying(true)
    lastCurChangeTimeRef.current = Date.now()
    clearExternalPauseCheck()
    if (!isExpectedTrackVid(expectedVid)) {
      clearNearEndStallCheck()
      finishCrossfadeNow()
      ;[audioRefA.current, audioRefB.current].forEach((a) => {
        if (a) {
          try {
            a.playbackRate = 1.0
            a.pause()
          } catch {}
        }
      })
      if (playerRef.current && typeof playerRef.current.pauseVideo === 'function') {
        try {
          playerRef.current.pauseVideo()
        } catch {}
      }
      if (typeof targetSec === 'number' && !isNaN(targetSec) && targetSec >= 0) {
        deferredTrackSeekRef.current = { vid: expectedVid, sec: Math.max(0, Number(targetSec) || 0) }
      }
      if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
        try {
          navigator.mediaSession.playbackState = 'playing'
        } catch {}
      }
      emitPlaybackSync()
      return
    }
    if (typeof targetSec === 'number' && !isNaN(targetSec) && targetSec >= 0) {
      if (Math.abs((currentTimeRef.current || 0) - targetSec) > 0.35) {
        commitSeekRef.current?.(targetSec, true, expectedVid)
      }
    }
    const activeAudio = getActiveAudio()
    if (!useIframeFallbackRef.current && activeAudio && activeAudio.getAttribute('src')) {
      try {
        activeAudio.play().catch(() => {})
      } catch {}
    } else if (useIframeFallbackRef.current && playerRef.current && typeof playerRef.current.playVideo === 'function') {
      try {
        playerRef.current.playVideo()
      } catch {}
    }
    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      try {
        navigator.mediaSession.playbackState = 'playing'
      } catch {}
    }
    notifyNativePlaybackRef.current?.(true, currentTimeRef.current || 0, effectiveDurationRef.current)
    emitPlaybackSync()
  }

  const forcePauseRef = useRef(forcePauseDirect)
  forcePauseRef.current = forcePauseDirect
  const forcePlayRef = useRef(forcePlayDirect)
  forcePlayRef.current = forcePlayDirect

  // Expose global controls for macOS menu bar, media keys, Jam sync engine, and external extensions
  useEffect(() => {
    const isSafariPlaying = () =>
      typeof safariNowPlayingRef.current?.isPlaying === 'boolean'
        ? safariNowPlayingRef.current.isPlaying
        : Boolean(isPlayingRef.current)

    window.UpBeatControls = {
      togglePlay: () => {
        if (playbackModeRef.current === 'safari') {
          onSafariControlRef.current?.('play_pause')
          return
        }
        if (isPlayingRef.current) {
          forcePauseRef.current?.()
        } else {
          forcePlayRef.current?.()
        }
      },
      play: (targetSec, expectedVid = null) => {
        if (playbackModeRef.current === 'safari') {
          if (!isSafariPlaying()) onSafariControlRef.current?.('play_pause')
          return
        }
        forcePlayRef.current?.(targetSec, expectedVid)
      },
      pause: (targetSec, expectedVid = null) => {
        if (playbackModeRef.current === 'safari') {
          if (isSafariPlaying()) onSafariControlRef.current?.('play_pause')
          return
        }
        forcePauseRef.current?.(targetSec, expectedVid)
      },
      forcePlay: (targetSec, expectedVid = null) => {
        if (playbackModeRef.current === 'safari') {
          if (!isSafariPlaying()) onSafariControlRef.current?.('play_pause')
          return
        }
        forcePlayRef.current?.(targetSec, expectedVid)
      },
      forcePause: (targetSec, expectedVid = null) => {
        if (playbackModeRef.current === 'safari') {
          if (isSafariPlaying()) onSafariControlRef.current?.('play_pause')
          return
        }
        forcePauseRef.current?.(targetSec, expectedVid)
      },
      next: () => {
        if (playbackModeRef.current === 'safari') {
          onSafariControlRef.current?.('next')
          return
        }
        onNextRef.current()
      },
      prev: () => {
        if (playbackModeRef.current === 'safari') {
          onSafariControlRef.current?.('prev')
          return
        }
        onPrevRef.current?.()
      },
      seekTo: (sec, fromRemoteJam = false, expectedVid = null) => commitSeekRef.current?.(sec, fromRemoteJam, expectedVid),
      seekBy: (deltaSec) => {
        const cur = currentTimeRef.current || 0
        const dur = authoritativeDurationRef.current || effectiveDurationRef.current || 0
        const rawNext = cur + (Number(deltaSec) || 0)
        const clamped = Math.max(0, dur > 0 ? Math.min(dur, rawNext) : rawNext)
        commitSeekRef.current?.(clamped, false)
        return clamped
      },
      getCurrentTime: () => currentTimeRef.current || 0,
      getTime: () => currentTimeRef.current || 0,
      getDuration: () => authoritativeDurationRef.current || 0,
      getPlaybackReadiness: () => {
        const activeEl = getActiveAudio()
        const isDeckForTrack = Boolean(resolvedVidRef.current && activeEl?.dataset?.vid === resolvedVidRef.current)
        return {
          vid: (lastEffectTrackRef.current?.vid && resolvedVidRef.current)
            ? lastEffectTrackRef.current.vid
            : resolvedVidRef.current,
          streamVid: resolvedVidRef.current,
          readyState: useIframeFallbackRef.current ? 4 : (isDeckForTrack ? (activeEl?.readyState ?? 0) : 0),
          isLoading: Boolean(isLoadingStreamRef.current),
          currentTime: currentTimeRef.current || 0
        }
      },
      toggleMute: () => {
        const nextMuted = !isMutedRef.current
        isMutedRef.current = nextMuted
        setIsMuted(nextMuted)
        const a = getActiveAudio()
        if (a && !fadeIntervalRef.current) {
          try {
            a.volume = nextMuted ? 0 : volumeRef.current / 100
          } catch {}
        }
        return nextMuted
      },
      setMuted: (muted) => {
        const nextMuted = Boolean(muted)
        isMutedRef.current = nextMuted
        setIsMuted(nextMuted)
        const a = getActiveAudio()
        if (a && !fadeIntervalRef.current) {
          try {
            a.volume = nextMuted ? 0 : volumeRef.current / 100
          } catch {}
        }
        return nextMuted
      },
      getMuted: () => Boolean(isMutedRef.current),
      setPlaybackRate: (rate) => {
        const a = getActiveAudio()
        if (a) {
          try {
            a.preservesPitch = true
            a.playbackRate = Number(rate) || 1.0
          } catch {}
        }
      }
    }
    return () => {
      delete window.UpBeatControls
    }
  }, [])

  // Pre-buffer upNextTrack onto the standby audio deck ONLY near the end of the current track
  // (or once active deck has buffered ahead), preventing early socket-pool exhaustion while
  // ensuring instant <15ms crossfades & zero delay at track boundaries on both Mac & Mobile.
  const prewarmStandbyNearEnd = useCallback(async (nextTrack) => {
    if (!nextTrack?.video_id || playbackMode !== 'app' || useIframeFallbackRef.current || showVideoRef.current) return
    if (!isPlayingRef.current || repeatModeRef.current === 'one') return
    if (sleepTimerRef.current?.active && sleepTimerRef.current?.mode === 'end_of_track') return
    const nextVid = nextTrack.video_id
    if (!nextVid || nextVid === resolvedVidRef.current) return
    const activeAudio = getActiveAudio()
    const standbyAudio = getInactiveAudio()
    if (!activeAudio || !activeAudio.getAttribute('src') || activeAudio.readyState < 3) return
    if (!standbyAudio || standbyAudio === fadeOutAudioRef.current || fadeIntervalRef.current || incomingDeckRef.current) return
    if (standbyAudio.dataset.standbyVid === nextVid && standbyAudio.getAttribute('src')) return
    if (standbyPreloadAttemptedVidRef.current === nextVid) return
    standbyPreloadAttemptedVidRef.current = nextVid

    let standbySrc = null
    try {
      standbySrc = await createOfflineAudioUrl(nextVid)
    } catch {}
    if (!standbySrc) {
      const cached = getCachedAudioSource(nextVid)
      standbySrc = typeof cached === 'string' ? cached : cached?.url || null
    }
    if (!standbySrc) {
      const prewarmed = await prewarmTrack(nextTrack)
      const freshCached = getCachedAudioSource(nextVid) || prewarmed
      standbySrc = typeof freshCached === 'string' ? freshCached : freshCached?.url || null
    }

    if (!standbySrc) {
      standbyPreloadAttemptedVidRef.current = ''
      return
    }
    if (playbackMode !== 'app' || useIframeFallbackRef.current || showVideoRef.current || !isPlayingRef.current) return
    if (nextVid !== upNextTrackRef.current?.video_id || nextVid === resolvedVidRef.current) return
    const latestStandby = getInactiveAudio()
    if (!latestStandby || latestStandby === fadeOutAudioRef.current || fadeIntervalRef.current || incomingDeckRef.current) return

    try {
      latestStandby.pause()
      latestStandby.preload = 'auto'
      latestStandby.volume = 0
      latestStandby.playbackRate = 1.0
      latestStandby.preservesPitch = true
      latestStandby.dataset.vid = ''
      latestStandby.dataset.standbyVid = nextVid
      delete latestStandby.dataset.targetDur
      if (latestStandby.getAttribute('src') !== standbySrc) {
        latestStandby.src = standbySrc
        latestStandby.load()
      }
    } catch {}
  }, [playbackMode])
  const prewarmStandbyNearEndRef = useRef(prewarmStandbyNearEnd)
  prewarmStandbyNearEndRef.current = prewarmStandbyNearEnd

  useEffect(() => {
    const activeVid = resolvedVid || track?.video_id
    pruneIdleAudioUrls([activeVid, upNextTrackRef.current?.video_id, fadeOutAudioRef.current?.dataset?.vid].filter(Boolean))
  }, [resolvedVid, track?.video_id])

  // Resolve video_id if track lacks one
  useEffect(() => {
    const prev = lastEffectTrackRef.current
    const curVid = track?.video_id || ''
    const curTitle = track?.title || ''
    const curArtist = track?.artist || ''
    if (
      track &&
      prev.vid === '' &&
      curVid &&
      curVid === resolvedVidRef.current &&
      prev.title === curTitle &&
      prev.artist === curArtist
    ) {
      lastEffectTrackRef.current = { vid: curVid, title: curTitle, artist: curArtist }
      return
    }
    lastEffectTrackRef.current = { vid: curVid, title: curTitle, artist: curArtist }

    clearEndTriggered()
    clearNearEndStallCheck()
    clearExternalPauseCheck()
    errorRetryCountRef.current = {}
    prematureRetryVidRef.current = ''
    isRecoveringStreamRef.current = false
    standbyPreloadAttemptedVidRef.current = ''
    pendingSeekSecRef.current = null
    let startSec = 0
    if (
      track &&
      deferredTrackSeekRef.current &&
      (!track.video_id || deferredTrackSeekRef.current.vid === track.video_id)
    ) {
      startSec = Math.max(0, Number(deferredTrackSeekRef.current.sec) || 0)
      pendingSeekSecRef.current = startSec
    }
    deferredTrackSeekRef.current = null
    currentTimeRef.current = startSec
    setCurrentTime(startSec)
    setScrubTime(startSec)
    isScrubbingRef.current = false
    setIsScrubbing(false)
    lastCurPosRef.current = startSec
    lastCurChangeTimeRef.current = Date.now()
    lastNativeReportSecRef.current = startSec
    setUseIframeFallback(false)

    const cachedMeta = track?.video_id ? getCachedAudioSource(track.video_id) : null
    const initialDur =
      parseDurationText(track?.duration_text) ||
      Number(track?.duration_sec || 0) ||
      Number(track?.duration || 0) ||
      Number(cachedMeta?.duration || 0)
    authoritativeDurationRef.current = initialDur
    setDuration(initialDur)
    const activeForInit = getActiveAudio()
    if (activeForInit && track?.video_id && activeForInit.dataset.vid === track.video_id) {
      activeForInit.dataset.targetDur = String(initialDur || 0)
    }

    if (!track) {
      resolvedVidRef.current = ''
      setResolvedVid('')
      fallbackQueueRef.current = []
      notifyNativePlayback(false, 0, 0, { title: 'UpBeat', artist: '' }, '')
      emitPlaybackSync()
      return
    }

    // Instantly isolate videoId so previous song's thumbnail NEVER leaks into track B
    if (track.video_id) {
      resolvedVidRef.current = track.video_id
      setResolvedVid(track.video_id)
      fallbackQueueRef.current = [...(track.fallback_ids || [])]
    } else {
      resolvedVidRef.current = ''
      setResolvedVid('')
      fallbackQueueRef.current = []
    }

    const immediateThumb =
      track.thumbnail ||
      (track.video_id ? `https://i.ytimg.com/vi/${track.video_id}/hqdefault.jpg` : '')

    // ZERO-LATENCY INSTANT SYNC: Send the new song to native platforms immediately!
    const isSafariTrackSync =
      playbackModeRef.current === 'safari' &&
      safariNowPlayingRef.current &&
      (!currentTrack || safariNowPlayingRef.current.video_id === track.video_id)
    const initNativePlaying =
      isSafariTrackSync && typeof safariNowPlayingRef.current.isPlaying === 'boolean'
        ? safariNowPlayingRef.current.isPlaying
        : Boolean(isPlayingRef.current)
    const initNativeCur =
      isSafariTrackSync && typeof safariNowPlayingRef.current.currentTime === 'number'
        ? safariNowPlayingRef.current.currentTime
        : startSec
    const initNativeDur =
      isSafariTrackSync && Number(safariNowPlayingRef.current.duration) > 0
        ? Number(safariNowPlayingRef.current.duration)
        : initialDur
    notifyNativePlayback(initNativePlaying, initNativeCur, initNativeDur, track, immediateThumb)
    emitPlaybackSync()

    let cancelled = false
    ;(async () => {
      const isHourTitle = /1\s*h(?:ou)?r|2\s*h(?:ou)?r/i.test(track?.title || '')
      const isMismatchedShortDur = isHourTitle && initialDur > 0 && initialDur < 1200

      // If track already has a valid video_id and is not a 1-hour/short duration mismatch, NEVER re-search!
      // Coalesce duration lookup through getAudioSource so Effect #1 and Effect #2 never double-fire /api/audio-info.
      if (track.video_id && !isMismatchedShortDur) {
        if (initialDur <= 0 && hasBackend()) {
          try {
            const info = await getAudioSource(track.video_id, track)
            const durSec = Number(info?.duration || 0)
            if (!cancelled && durSec > 0) {
              authoritativeDurationRef.current = durSec
              setDuration(durSec)
              const activeEl = getActiveAudio()
              if (activeEl && activeEl.dataset.vid === track.video_id) {
                activeEl.dataset.targetDur = String(Math.round(durSec))
              }
              notifyNativePlayback(Boolean(isPlayingRef.current), currentTimeRef.current, durSec, track, immediateThumb)
              emitPlaybackSync()
              if (onTrackResolved) {
                onTrackResolved(track, {
                  video_id: track.video_id,
                  duration: durSec,
                  duration_text: formatTime(durSec)
                })
              }
            }
          } catch {}
        }
        return
      }

      // Track lacks video_id OR has a mismatched short duration (e.g. 3:50 on a 1-hour mix):
      const q = `${track.title} ${track.artist}`
      let data = null
      if (hasBackend()) {
        try {
          const r = await fetch(`${getApiBase()}/search?q=${encodeURIComponent(q)}`)
          if (r.ok) data = await r.json()
        } catch {}
      }
      if (!data) {
        data = await searchYouTubeStandalone(q)
      }
      if (!cancelled && data?.video_id) {
        resolvedVidRef.current = data.video_id
        setResolvedVid(data.video_id)
        let resolvedDur = initialDur
        if (data.duration_text && data.duration_text !== '3:42' && data.duration_text !== '--:--') {
          const parsed = parseDurationText(data.duration_text)
          if (parsed > 0) {
            resolvedDur = parsed
            authoritativeDurationRef.current = parsed
            setDuration(parsed)
          }
        }
        fallbackQueueRef.current = [...(data.fallback_ids || [])]
        const resolvedThumb = data.thumbnail || `https://i.ytimg.com/vi/${data.video_id}/hqdefault.jpg`
        notifyNativePlayback(Boolean(isPlayingRef.current), currentTimeRef.current, resolvedDur, track, resolvedThumb)
        emitPlaybackSync()
        if (onTrackResolved) onTrackResolved(track, { ...data, replace_video_id: Boolean(isMismatchedShortDur) })
      }
    })()

    return () => {
      cancelled = true
    }
  }, [track?.title, track?.artist, track?.video_id])

  // Primary Engine: Native Dual-Deck HTML5 <audio> with configurable crossfade
  useEffect(() => {
    if (!resolvedVid || playbackMode !== 'app' || useIframeFallback) return

    hasPrewarmedNextRef.current = false

    // Any crossfade still running from the previous transition must be completed NOW,
    // otherwise its final tick would pause/unload the deck we are about to load into.
    finishCrossfadeNow()

    let cancelled = false
    const currentActive = getActiveAudio()
    const targetDeck = activeDeckRef.current === 'A' ? 'B' : 'A'
    const targetAudio = targetDeck === 'A' ? audioRefA.current : audioRefB.current
    const autoFadeMs = autoCrossfadeDurationMsRef.current
    autoCrossfadeDurationMsRef.current = 0

    if (!targetAudio) return

    if (playerRef.current && typeof playerRef.current.stopVideo === 'function') {
      try { playerRef.current.stopVideo() } catch {}
      currentVidRef.current = ''
    }

    const syncDeckLoop = (activeEl, otherEl) => {
      try {
        const shouldLoop = repeatModeRef.current === 'one' && !(sleepTimerRef.current?.active && sleepTimerRef.current?.mode === 'end_of_track')
        if (activeEl) activeEl.loop = shouldLoop
        if (otherEl && otherEl !== activeEl) otherEl.loop = false
      } catch {}
    }

    const tryNextFallback = () => {
      if (cancelled) return true
      if (fallbackQueueRef.current.length > 0) {
        setResolvedVid(fallbackQueueRef.current.shift())
        return true
      }
      return false
    }

    ;(async () => {
      // If the active audio is already playing this video, nothing to load
      if (currentActive?.dataset?.vid === resolvedVid && !currentActive.paused) {
        setIsLoadingStream(false)
        return
      }

      let streamSrc = null

      // Check if track is available in local offline storage (IndexedDB)
      try {
        const offlineUrl = await createOfflineAudioUrl(resolvedVid)
        if (cancelled) return
        if (offlineUrl) {
          streamSrc = offlineUrl
          setIsPlayingOffline(true)
        }
      } catch {}
      if (cancelled) return

      if (!streamSrc) {
        setIsPlayingOffline(false)
        setIsLoadingStream(true)
        try {
          const streamInfo = await getAudioSource(resolvedVid, track)
          if (cancelled) return
          streamSrc = typeof streamInfo === 'string' ? streamInfo : streamInfo?.url
          const streamDur = Math.round(Number(streamInfo?.duration || 0))
          const curAuth = authoritativeDurationRef.current
          const isPlaceholder = PLACEHOLDER_DURATIONS.has(track?.duration_text)
          const acceptStreamDur =
            streamDur > 0 &&
            (curAuth <= 0 ||
              (curAuth <= 60 && streamDur > 75) ||
              isPlaceholder ||
              (streamDur > 15 && Math.abs(streamDur - curAuth) >= 3 && !isSbrOrVbrBloat(curAuth, streamDur)))
          const nextStreamVid = streamInfo?.video_id || resolvedVid
          let acceptedDur = 0
          let didNotifyTrackResolved = false
          if (acceptStreamDur) {
            acceptedDur = streamDur
            authoritativeDurationRef.current = streamDur
            hasVerifiedStreamDurRef.current = true
            setDuration(streamDur)
            const activeEl = getActiveAudio()
            if (activeEl && activeEl.dataset.vid === resolvedVid) {
              activeEl.dataset.targetDur = String(streamDur)
            }
            notifyNativePlaybackRef.current?.(Boolean(isPlayingRef.current), currentTimeRef.current, streamDur)
            emitPlaybackSync()
            if (onTrackResolved && track) {
              onTrackResolved(track, {
                video_id: track.video_id || nextStreamVid,
                ...(nextStreamVid && track.video_id && nextStreamVid !== track.video_id
                  ? { alt_video_id: nextStreamVid }
                  : {}),
                duration: streamDur,
                duration_text: formatTime(streamDur)
              })
              didNotifyTrackResolved = true
            }
          }
          if (streamInfo?.video_id && streamInfo.video_id !== resolvedVid) {
            if (!didNotifyTrackResolved && onTrackResolved && track) {
              onTrackResolved(track, {
                video_id: track.video_id || streamInfo.video_id,
                ...(track.video_id && streamInfo.video_id !== track.video_id
                  ? { alt_video_id: streamInfo.video_id }
                  : {}),
                ...(acceptedDur > 0 ? { duration: acceptedDur, duration_text: formatTime(acceptedDur) } : {})
              })
            }
            if (!acceptStreamDur) {
              notifyNativePlaybackRef.current?.(
                Boolean(isPlayingRef.current),
                currentTimeRef.current,
                effectiveDurationRef.current
              )
              emitPlaybackSync()
            }
            resolvedVidRef.current = streamInfo.video_id
            setResolvedVid(streamInfo.video_id)
            return
          }
        } catch {} finally {
          if (!cancelled) setIsLoadingStream(false)
        }
        if (cancelled) return
      }

      if (!streamSrc) {
        setIsLoadingStream(false)
        if (tryNextFallback()) return
        if (!useIframeFallback) setUseIframeFallback(true)
        return
      }

      const resetDeckPlaybackProps = (el, { restoreVolume: shouldRestoreVol = false } = {}) => {
        if (!el) return
        el.dataset.targetDur = String(authoritativeDurationRef.current || 0)
        try {
          el.playbackRate = 1.0
          el.preservesPitch = true
          if (shouldRestoreVol && !fadeIntervalRef.current) {
            el.volume = isMutedRef.current ? 0 : volumeRef.current / 100
          }
        } catch {}
      }

      clearLoadWatchdog()
      if (isPlayingRef.current) {
        const triggerWatchdogRecovery = async () => {
          if (cancelled || !isPlayingRef.current || !targetAudio || targetAudio.dataset.vid !== resolvedVid) return
          if ((targetAudio.currentTime || 0) >= 0.1) return
          if (!targetAudio.paused && targetAudio.readyState >= 2) return

          console.warn('[UpBeat] Playback watchdog triggered for', resolvedVid)
          try {
            resetDeckPlaybackProps(targetAudio, { restoreVolume: true })
            await targetAudio.play()
            if ((targetAudio.currentTime || 0) >= 0.05 || targetAudio.readyState >= 2) return
          } catch (err) {
            if (err?.name === 'NotAllowedError') {
              setIsPlaying(false)
              isPlayingRef.current = false
              return
            }
            if (err?.name === 'AbortError') return
          }

          invalidateCachedAudioSource(resolvedVid)
          if (targetAudio.src && targetAudio.src.includes('/api/audio/')) {
            try {
              const refreshed = await getAudioSource(resolvedVid, track, { bypassCache: true })
              if (refreshed?.url && !cancelled && targetAudio.dataset.vid === resolvedVid) {
                targetAudio.src = refreshed.url
                targetAudio.load()
                resetDeckPlaybackProps(targetAudio, { restoreVolume: true })
                await targetAudio.play()
                return
              }
            } catch (err) {
              if (err?.name === 'NotAllowedError') {
                setIsPlaying(false)
                isPlayingRef.current = false
                return
              }
            }
            try {
              const direct = await resolveStandaloneAudio(resolvedVid, track, { bypassCache: true })
              if (direct?.url && !cancelled && targetAudio.dataset.vid === resolvedVid) {
                targetAudio.src = direct.url
                targetAudio.load()
                resetDeckPlaybackProps(targetAudio, { restoreVolume: true })
                await targetAudio.play()
                return
              }
            } catch {}
          } else {
            try {
              const direct = await resolveStandaloneAudio(resolvedVid, track, { bypassCache: true })
              if (direct?.url && !cancelled && targetAudio.dataset.vid === resolvedVid) {
                targetAudio.src = direct.url
                targetAudio.load()
                resetDeckPlaybackProps(targetAudio, { restoreVolume: true })
                await targetAudio.play()
                return
              }
            } catch {}
          }
          if (tryNextFallback()) return
          if (!useIframeFallback) {
            setUseIframeFallback(true)
            return
          }
          onNextRef.current()
        }

        loadWatchdogRef.current = setTimeout(() => {
          if (cancelled) return
          if (isPlayingRef.current && targetAudio && targetAudio.dataset.vid === resolvedVid) {
            if ((targetAudio.currentTime || 0) < 0.1 && (targetAudio.paused || targetAudio.readyState < 2)) {
              if (targetAudio.networkState === 2 && !targetAudio.error) {
                loadWatchdogGraceRef.current = setTimeout(triggerWatchdogRecovery, 4500)
                return
              }
              triggerWatchdogRecovery()
            }
          }
        }, 9000)
      }

      const targetVol = isMutedRef.current ? 0 : volumeRef.current / 100
      const isPrevPlaying =
        currentActive &&
        !currentActive.paused &&
        currentActive.currentTime > 0.5 &&
        !currentActive.ended &&
        currentActive.dataset.vid &&
        currentActive.dataset.vid !== resolvedVid

      const isDocumentHidden = typeof document !== 'undefined' && Boolean(document.hidden)
      const isNativeRuntime =
        typeof window !== 'undefined' &&
        Boolean(
          window.Capacitor?.isNativePlatform?.() ||
          window.UpBeatNative?.isDesktop ||
          window.webkit?.messageHandlers?.upbeatNative
        )

      if (isDocumentHidden && !isNativeRuntime && currentActive && isPlayingRef.current) {
        // Continuous background playback (mobile/desktop web browser tab hidden or minimized):
        // Directly reuse the active, already-blessed audio element to eliminate browser background autoplay blocks.
        // Includes post-onEnded transitions so the browser never blocks Deck B in a hidden tab!
        unloadAudio(targetAudio)
        activeDeckRef.current = currentActive === audioRefA.current ? 'A' : 'B'
        currentActive.dataset.vid = resolvedVid
        delete currentActive.dataset.standbyVid
        resetDeckPlaybackProps(currentActive)
        currentActive.src = streamSrc
        currentActive.volume = targetVol
        currentActive.load()
        try {
          await currentActive.play()
        } catch {
          tryNextFallback()
        }
        return
      }

      const alreadyPreloaded =
        targetAudio.dataset.standbyVid === resolvedVid &&
        targetAudio.getAttribute('src') === streamSrc &&
        !targetAudio.error &&
        (targetAudio.readyState >= 2 || targetAudio.networkState === 2)

      if (!alreadyPreloaded) {
        // Abort previous pending stream on rapid clicks to free socket bandwidth immediately
        if (targetAudio.src && targetAudio.src !== streamSrc) {
          try {
            targetAudio.pause()
            targetAudio.removeAttribute('src')
            targetAudio.load()
          } catch {}
        }

        targetAudio.dataset.vid = resolvedVid
        delete targetAudio.dataset.standbyVid
        resetDeckPlaybackProps(targetAudio)
        targetAudio.src = streamSrc
        targetAudio.load()
      } else {
        targetAudio.dataset.vid = resolvedVid
        delete targetAudio.dataset.standbyVid
        resetDeckPlaybackProps(targetAudio)
        if (targetAudio.readyState >= 1) {
          sanitizeDuration(targetAudio.duration, targetAudio)
          try {
            if (pendingSeekSecRef.current !== null && pendingSeekSecRef.current >= 0) {
              targetAudio.currentTime = pendingSeekSecRef.current
              pendingSeekSecRef.current = null
            } else {
              targetAudio.currentTime = 0
            }
          } catch {}
        }
      }

      const xfadeSec = Number(crossfadeSecRef.current) || 0
      const oldTargetDur = Number(currentActive?.dataset?.targetDur || 0)
      const oldEffEndDur = currentActive
        ? computeEffectiveEndDuration(oldTargetDur, currentActive.duration)
        : 0
      const prevRemSec =
        oldEffEndDur > 0
          ? Math.max(0, oldEffEndDur - (currentActive.currentTime || 0))
          : xfadeSec

      if (isPrevPlaying && isPlayingRef.current && xfadeSec > 0 && prevRemSec > 0.35) {
        // Configurable dual-deck crossfade:
        // - Full user-configured duration (2s–12s) when auto-transitioning at end of track
        // - Snappy <=1.5s blend when manually skipping mid-track
        const prevActiveDeck = activeDeckRef.current
        incomingDeckRef.current = targetDeck
        activeDeckRef.current = targetDeck
        syncDeckLoop(targetAudio, currentActive)
        fadeOutAudioRef.current = currentActive
        targetAudio.volume = 0
        let started = true
        try {
          await targetAudio.play()
        } catch (err) {
          if (!cancelled && err?.name === 'NotAllowedError') {
            incomingDeckRef.current = ''
            fadeOutAudioRef.current = null
            try {
              targetAudio.volume = targetVol
            } catch {}
            if (currentActive && currentActive !== targetAudio) {
              unloadAudio(currentActive)
            }
            setIsPlaying(false)
            isPlayingRef.current = false
            return
          }
          started = false
        }
        if (cancelled) {
          if (incomingDeckRef.current === targetDeck) {
            incomingDeckRef.current = ''
          }
          if (fadeOutAudioRef.current === currentActive && !fadeIntervalRef.current) {
            fadeOutAudioRef.current = null
          }
          if (
            targetAudio.dataset.vid === resolvedVid &&
            fadeOutAudioRef.current !== targetAudio &&
            (targetAudio.dataset.vid !== resolvedVidRef.current ||
              activeDeckRef.current !== targetDeck ||
              playbackModeRef.current !== 'app' ||
              useIframeFallbackRef.current)
          ) {
            unloadAudio(targetAudio)
          }
          return // a newer track owns the decks now — touch nothing
        }

        if (!started) {
          incomingDeckRef.current = ''
          fadeOutAudioRef.current = null
          activeDeckRef.current = prevActiveDeck
          // If dual-deck play was blocked (e.g. autoplay restriction on the idle deck),
          // reuse currentActive immediately so playback never dies!
          if (currentActive) {
            unloadAudio(targetAudio)
            activeDeckRef.current = currentActive === audioRefA.current ? 'A' : 'B'
            syncDeckLoop(currentActive, targetAudio)
            currentActive.dataset.vid = resolvedVid
            delete currentActive.dataset.standbyVid
            resetDeckPlaybackProps(currentActive)
            currentActive.src = streamSrc
            currentActive.volume = targetVol
            currentActive.load()
            try {
              await currentActive.play()
              return
            } catch {}
          }
          if (tryNextFallback()) return
          return
        }

        incomingDeckRef.current = ''
        clearLoadWatchdog()

        const oldAudio = currentActive
        const liveOldEffEndDur = oldAudio
          ? computeEffectiveEndDuration(oldTargetDur, oldAudio.duration)
          : 0
        const postPlayOldRemSec =
          liveOldEffEndDur > 0
            ? Math.max(0, liveOldEffEndDur - (oldAudio.currentTime || 0))
            : xfadeSec
        const canOverlapNow =
          oldAudio &&
          oldAudio !== targetAudio &&
          !oldAudio.paused &&
          !oldAudio.ended &&
          oldAudio.volume > 0.01 &&
          postPlayOldRemSec > 0.35

        if (!canOverlapNow) {
          // Outgoing track finished while incoming buffered — play at full volume immediately
          fadeOutAudioRef.current = null
          if (oldAudio && oldAudio !== targetAudio) {
            unloadAudio(oldAudio)
          }
          try {
            targetAudio.volume = isMutedRef.current ? 0 : volumeRef.current / 100
          } catch {}
          return
        }

        const oldStartVol = oldAudio.volume
        const fadeStart = Date.now()
        const requestedFadeMs = autoFadeMs > 0 ? autoFadeMs : Math.min(xfadeSec * 1000, 1500)
        const fadeDuration = Math.max(300, Math.min(requestedFadeMs, Math.round(postPlayOldRemSec * 1000)))
        fadeOutAudioRef.current = oldAudio

        fadeIntervalRef.current = setInterval(() => {
          if (!oldAudio || oldAudio.ended || oldAudio.paused) {
            finishCrossfadeNow()
            return
          }
          const elapsed = Date.now() - fadeStart
          const progress = Math.min(1, elapsed / fadeDuration)
          const liveTargetVol = isMutedRef.current ? 0 : volumeRef.current / 100

          // Equal-power cosine crossfade curve prevents volume dip in the middle of the overlap
          const fadeIn = Math.sin(progress * Math.PI * 0.5)
          const fadeOut = Math.cos(progress * Math.PI * 0.5)

          try {
            targetAudio.volume = Math.min(1, Math.max(0, liveTargetVol * fadeIn))
            oldAudio.volume = Math.min(1, Math.max(0, oldStartVol * fadeOut))
          } catch {}

          if (progress >= 1) finishCrossfadeNow()
        }, 40)
      } else {
        // Initial play, paused state, or crossfade off (or outgoing already ended): switch immediately at full volume
        if (currentActive && currentActive !== targetAudio) {
          unloadAudio(currentActive)
        }
        activeDeckRef.current = targetDeck
        syncDeckLoop(targetAudio, currentActive)
        incomingDeckRef.current = ''
        targetAudio.volume = targetVol
        if (isPlayingRef.current) {
          targetAudio.play().catch((err) => {
            if (cancelled || err?.name === 'AbortError') return
            if (err?.name === 'NotAllowedError') {
              setIsPlaying(false)
              isPlayingRef.current = false
              return
            }
            // Autoplay recovery: if target deck failed, try currentActive
            if (currentActive && currentActive !== targetAudio) {
              unloadAudio(targetAudio)
              activeDeckRef.current = currentActive === audioRefA.current ? 'A' : 'B'
              syncDeckLoop(currentActive, targetAudio)
              currentActive.dataset.vid = resolvedVid
              delete currentActive.dataset.standbyVid
              resetDeckPlaybackProps(currentActive)
              currentActive.src = streamSrc
              currentActive.volume = targetVol
              currentActive.load()
              currentActive.play().catch((err2) => {
                if (cancelled || err2?.name === 'AbortError') return
                if (err2?.name === 'NotAllowedError') {
                  setIsPlaying(false)
                  isPlayingRef.current = false
                  return
                }
                tryNextFallback()
              })
              return
            }
            tryNextFallback()
          })
        }
      }
    })()

    return () => {
      cancelled = true
      clearLoadWatchdog()
    }
  }, [resolvedVid, playbackMode, useIframeFallback])

  // Sync play/pause with HTML5 <audio> or YT.Player fallback
  useEffect(() => {
    if (playbackMode !== 'app' || showVideo) {
      finishCrossfadeNow()
      if (audioRefA.current) try { audioRefA.current.pause() } catch {}
      if (audioRefB.current) try { audioRefB.current.pause() } catch {}
      if (playerRef.current && typeof playerRef.current.pauseVideo === 'function') {
        try { playerRef.current.pauseVideo() } catch {}
      }
      return
    }

    if (useIframeFallback) {
      finishCrossfadeNow()
      unloadAudio(audioRefA.current)
      unloadAudio(audioRefB.current)
    }

    const activeAudio = getActiveAudio()
    if (!useIframeFallback && activeAudio && resolvedVid) {
      if (isPlaying) {
        lastCurChangeTimeRef.current = Date.now()
        clearExternalPauseCheck()
        if (activeAudio.getAttribute('src') && activeAudio.dataset.vid === resolvedVidRef.current) {
          // Restore full volume in case a pause interrupted a crossfade mid-way
          // (sleep timer's own final-30s fade is left alone).
          const st = sleepTimerRef.current
          const inSleepFade = st?.active && st?.fadeOut && st?.mode === 'minutes' && st?.remainingSec <= 30
          if (!fadeIntervalRef.current && !inSleepFade) {
            try { activeAudio.volume = isMuted ? 0 : volume / 100 } catch {}
          }
          activeAudio.play().catch(() => {})
        }
      } else {
        finishCrossfadeNow()
        if (audioRefA.current) try { audioRefA.current.pause() } catch {}
        if (audioRefB.current) try { audioRefB.current.pause() } catch {}
        if ('mediaSession' in navigator) {
          navigator.mediaSession.playbackState = 'paused'
        }
        notifyNativePlaybackRef.current?.(false, currentTimeRef.current, effectiveDurationRef.current)
      }
      return
    }

    const p = playerRef.current
    if (useIframeFallback && p && typeof p.getPlayerState === 'function') {
      try {
        const state = p.getPlayerState()
        if (isPlaying && state !== 1 && state !== 3) {
          p.playVideo()
        } else if (!isPlaying && state === 1) {
          p.pauseVideo()
        }
      } catch {}
    }
  }, [isPlaying, playbackMode, useIframeFallback, showVideo])

  // Sync volume
  useEffect(() => {
    const activeAudio = getActiveAudio()
    if (activeAudio && !fadeIntervalRef.current) {
      activeAudio.volume = isMuted ? 0 : volume / 100
    }
    const p = playerRef.current
    if (p && typeof p.setVolume === 'function') {
      try {
        p.setVolume(isMuted ? 0 : volume)
      } catch {}
    }
  }, [volume, isMuted])

  // Load YouTube IFrame API only if needed for fallback or video preview
  useEffect(() => {
    if (!useIframeFallback && !showVideo) return
    if (window.YT && window.YT.Player) return
    const existing = document.getElementById('yt-iframe-api-script')
    if (!existing) {
      const tag = document.createElement('script')
      tag.id = 'yt-iframe-api-script'
      tag.src = 'https://www.youtube.com/iframe_api'
      tag.onerror = () => {
        if (useIframeFallbackRef.current) {
          onNextRef.current()
        }
      }
      document.body.appendChild(tag)
    }
  }, [useIframeFallback, showVideo])

  // Secondary YT.Player fallback
  useEffect(() => {
    if (!resolvedVid || playbackMode !== 'app' || !useIframeFallback) return

    let cancelled = false
    let pollTimer = null
    let startupTimeout = null

    const clearStartupTimeout = () => {
      if (startupTimeout) {
        clearTimeout(startupTimeout)
        startupTimeout = null
      }
    }

    const scheduleIframeWatchdog = (vid) => {
      clearStartupTimeout()
      if (!isPlayingRef.current) return
      startupTimeout = setTimeout(() => {
        if (!cancelled && useIframeFallbackRef.current && currentVidRef.current === vid && !isEndTriggered(vid)) {
          try {
            const st = playerRef.current?.getPlayerState?.()
            if (st === 1 || st === 3) return
          } catch {}
          markEndTriggered(vid)
          onNextRef.current()
        }
      }, 10000)
    }

    const initOrLoad = () => {
      if (cancelled) return
      if (!window.YT || !window.YT.Player) {
        pollTimer = setTimeout(initOrLoad, 200)
        return
      }

      if (!playerRef.current) {
        currentVidRef.current = resolvedVid
        scheduleIframeWatchdog(resolvedVid)
        playerRef.current = new window.YT.Player('argon-yt-player-mount', {
          height: '100%',
          width: '100%',
          videoId: resolvedVid,
          playerVars: {
            autoplay: isPlayingRef.current ? 1 : 0,
            controls: 1,
            rel: 0,
            modestbranding: 1,
            playsinline: 1
          },
          events: {
            onReady: (e) => {
              const targetVid = resolvedVidRef.current || resolvedVid
              currentVidRef.current = targetVid
              e.target.setVolume(isMutedRef.current ? 0 : volumeRef.current)
              if (targetVid && targetVid !== resolvedVid && typeof e.target.loadVideoById === 'function') {
                scheduleIframeWatchdog(targetVid)
                if (isPlayingRef.current) e.target.loadVideoById(targetVid)
                else e.target.cueVideoById(targetVid)
                return
              }
              if (isPlayingRef.current) {
                e.target.playVideo()
              }
            },
            onStateChange: (e) => {
              if (e.data === 0) {
                clearStartupTimeout()
                const activeVid = resolvedVidRef.current
                if (useIframeFallbackRef.current && activeVid && currentVidRef.current === activeVid && !isEndTriggered(activeVid)) {
                  markEndTriggered(activeVid)
                  if (handleTrackEndedRef.current?.()) return
                  onNextRef.current()
                }
              } else if (e.data === 1) {
                if (!useIframeFallbackRef.current) return
                clearStartupTimeout()
                clearEndTriggered()
                isPlayingRef.current = true
                setIsPlaying(true)
                const dur = e.target.getDuration()
                if (dur) setDuration(dur)
              } else if (e.data === 2) {
                if (!useIframeFallbackRef.current) return
                clearStartupTimeout()
                isPlayingRef.current = false
                setIsPlaying(false)
              }
            },
            onError: () => {
              clearStartupTimeout()
              const activeVid = resolvedVidRef.current
              if (useIframeFallbackRef.current && activeVid && currentVidRef.current === activeVid) {
                onNextRef.current()
              }
            }
          }
        })
      } else if (typeof playerRef.current.loadVideoById === 'function') {
        if (currentVidRef.current !== resolvedVid) {
          currentVidRef.current = resolvedVid
          clearEndTriggered()
          scheduleIframeWatchdog(resolvedVid)
          if (isPlayingRef.current) {
            playerRef.current.loadVideoById(resolvedVid)
          } else {
            playerRef.current.cueVideoById(resolvedVid)
          }
        }
      }
    }

    initOrLoad()
    return () => {
      cancelled = true
      if (pollTimer) clearTimeout(pollTimer)
      clearStartupTimeout()
    }
  }, [resolvedVid, playbackMode, useIframeFallback])

  // Optimized progress ticker: 250ms when app is active; 1500ms when hidden/in-background to save battery & CPU
  useEffect(() => {
    if (!isPlaying || playbackMode !== 'app' || showVideo) return
    lastCurChangeTimeRef.current = Date.now()

    let timerId = null
    let isCancelled = false

    const tick = () => {
      if (isCancelled || isScrubbingRef.current || showVideoRef.current) return

      const activeVid = resolvedVidRef.current
      const activeTrack = trackRef.current

      if (!useIframeFallbackRef.current) {
        const audio = getActiveAudio()
        if (!audio || !activeVid || audio.dataset.vid !== activeVid) return
        const cur = audio.currentTime
        const rawDur = audio.duration
        const targetDur =
          duration > 0
            ? duration
            : (authoritativeDurationRef.current > 0
                ? authoritativeDurationRef.current
                : parseDurationText(activeTrack?.duration_text))

        if (typeof cur === 'number' && !isNaN(cur) && cur >= 0) {
          syncUiCurrentTime(cur)

          // Track progress advancement for stall / frozen detection
          if (Math.abs(cur - lastCurPosRef.current) > 0.05) {
            lastCurPosRef.current = cur
            lastCurChangeTimeRef.current = Date.now()
            clearNearEndStallCheck()
          }

          // Native playback IPC: report periodically (every 5 seconds) to avoid spamming the Android UI thread
          if (Math.abs(cur - lastNativeReportSecRef.current) >= 5) {
            lastNativeReportSecRef.current = cur
            if (isPlayingRef.current) {
              notifyNativePlaybackRef.current?.(true, cur, targetDur)
            }
          }
        }

        // Sanitize audio duration to prevent 2x SBR bug from inflating UI
        if (typeof rawDur === 'number' && isFinite(rawDur) && rawDur > 0) {
          sanitizeDuration(rawDur)
        }

        // Multi-tier End-of-Track and Freeze Protection:
        // Must be currently playing the resolvedVid, cur must have progressed (> 0.5s),
        // and targetDur must be established (> 5s).
        const effectiveEndDur = computeEffectiveEndDuration(targetDur, rawDur)
        const timeSinceAdvance = Date.now() - (lastCurChangeTimeRef.current || Date.now())
        const isEnded = Boolean(audio.ended)
        const reachedTargetEnd = effectiveEndDur > 5 && cur >= effectiveEndDur - 0.4
        const stalledNearEnd =
          effectiveEndDur > 5 &&
          cur > 5 &&
          timeSinceAdvance >= 1500 &&
          (cur >= effectiveEndDur - 4.0 || (typeof rawDur === 'number' && isFinite(rawDur) && rawDur > 5 && cur >= rawDur - 2.5))
        let atBufferedTailEof = false
        try {
          if (cur > 10 && timeSinceAdvance >= 2000 && effectiveEndDur > 20 && cur >= effectiveEndDur * 0.88 && audio.buffered && audio.buffered.length > 0) {
            const bufEnd = audio.buffered.end(audio.buffered.length - 1)
            if (bufEnd > 0 && cur >= bufEnd - 0.35 && cur >= effectiveEndDur - 15) {
              atBufferedTailEof = true
            }
          }
        } catch {}
        const authDur = authoritativeDurationRef.current
        const hasSbr2xMismatch =
          authDur > 20 &&
          typeof rawDur === 'number' &&
          isFinite(rawDur) &&
          rawDur >= authDur * 1.75 &&
          rawDur <= authDur * 2.25
        const isSbr2xFreeze =
          hasSbr2xMismatch &&
          rawDur > 20 &&
          cur > 5 &&
          Math.abs(cur - rawDur / 2) <= 3.0 &&
          timeSinceAdvance >= 1800
        const midTrackStall = cur > 1 && timeSinceAdvance >= 6000

        if (midTrackStall && isPlayingRef.current && !showVideoRef.current) {
          if (audio.paused) {
            audio.play().catch(() => {})
          }
          if (
            cur > 3 &&
            (effectiveEndDur <= 0 || cur < effectiveEndDur - 12) &&
            prematureRetryVidRef.current !== activeVid &&
            !isRecoveringStreamRef.current
          ) {
            recoverStreamAtCurrentTime(audio, activeDeckRef.current, activeVid)
          }
          const isNativeRuntime = Boolean(
            window.Capacitor?.isNativePlatform?.() ||
            window.UpBeatNative?.isDesktop ||
            window.webkit?.messageHandlers?.upbeatNative
          )
          const skipThreshold = isNativeRuntime
            ? 22000
            : (audio.networkState === 2 ? 18000 : 14000)
          if (!isRecoveringStreamRef.current && timeSinceAdvance >= skipThreshold && !isEndTriggered(activeVid)) {
            console.warn('[UpBeat] Mid-track stall recovery: advancing track')
            markEndTriggered(activeVid)
            if (handleTrackEndedRef.current?.()) return
            onNextRef.current()
            return
          }
        }

        // Near-end standby deck pre-buffering (within last ~14-16s so Deck B is readyState >= 3 before crossfade/end)
        const xfade = Number(crossfadeSecRef.current) || 0
        const isEndSleep = sleepTimerRef.current?.active && sleepTimerRef.current?.mode === 'end_of_track'
        const preloadLeadSec = Math.max(xfade + 10, 14)
        if (
          cur > 8 &&
          !isEndSleep &&
          repeatModeRef.current !== 'one' &&
          effectiveEndDur > preloadLeadSec + 4 &&
          cur >= effectiveEndDur - preloadLeadSec &&
          cur < effectiveEndDur - xfade - 0.5 &&
          upNextTrackRef.current?.video_id &&
          !(typeof document !== 'undefined' && document.hidden)
        ) {
          prewarmStandbyNearEndRef.current?.(upNextTrackRef.current)
        }

        // Early Overlap Crossfade Trigger: start next song `xfadeSec` seconds before current song ends
        if (
          xfade > 0 &&
          Boolean(upNextTrackRef.current) &&
          repeatModeRef.current !== 'one' &&
          !isEndSleep &&
          effectiveEndDur > xfade + 6 &&
          cur >= effectiveEndDur - xfade &&
          cur > 2 &&
          !isEndTriggered(activeVid)
        ) {
          markEndTriggered(activeVid)
          autoCrossfadeDurationMsRef.current = xfade * 1000
          onNextRef.current()
          return
        }

        if ((isEnded || reachedTargetEnd || stalledNearEnd || atBufferedTailEof || isSbr2xFreeze) && !isEndTriggered(activeVid) && cur > 0.5) {
          markEndTriggered(activeVid)
          if (handleTrackEndedRef.current?.()) return
          onNextRef.current()
        }
        return
      }

      const p = playerRef.current
      if (useIframeFallbackRef.current && p && typeof p.getCurrentTime === 'function') {
        try {
          const cur = p.getCurrentTime()
          if (typeof cur === 'number' && !isNaN(cur) && cur >= 0) {
            syncUiCurrentTime(cur)
          }
          if (typeof p.getDuration === 'function') {
            const dur = p.getDuration()
            if (typeof dur === 'number' && isFinite(dur) && dur > 0) {
              sanitizeDuration(dur)
              const effectiveDur = duration > 0 ? duration : (authoritativeDurationRef.current || parseDurationText(activeTrack?.duration_text))
              if (cur >= effectiveDur - 0.3 && effectiveDur > 5 && !isEndTriggered(activeVid)) {
                markEndTriggered(activeVid)
                if (handleTrackEndedRef.current?.()) return
                onNextRef.current()
              }
            }
          }
        } catch {}
      }
    }

    const scheduleNextTick = () => {
      const delay = isDocumentHiddenRef.current ? 1500 : 250
      timerId = setTimeout(() => {
        tick()
        if (!isCancelled) {
          scheduleNextTick()
        }
      }, delay)
    }

    scheduleNextTick()

    return () => {
      isCancelled = true
      if (timerId) clearTimeout(timerId)
    }
  }, [isPlaying, playbackMode, useIframeFallback, showVideo, duration, resolvedVid, track])

  // Sync Android Foreground Media Service + Android Auto + macOS + Lock Screen MediaSession
  // NOTE: currentTime is accessed via currentTimeRef to avoid running this heavy IPC effect 4 times/sec
  useEffect(() => {
    const activeSafari = isSafariMode ? safariNowPlaying : null
    const nativePlaying =
      activeSafari && typeof activeSafari.isPlaying === 'boolean'
        ? activeSafari.isPlaying
        : Boolean(isPlaying)
    const nativeCur =
      activeSafari && typeof activeSafari.currentTime === 'number' && isFinite(activeSafari.currentTime)
        ? activeSafari.currentTime
        : currentTimeRef.current
    const nativeDur =
      activeSafari && Number(activeSafari.duration) > 0
        ? Number(activeSafari.duration)
        : effectiveDuration
    const nativeTrack = activeSafari
      ? {
          ...(track || {}),
          title: activeSafari.title || track?.title || 'Safari Audio',
          artist: activeSafari.artist || track?.artist || 'Safari',
          thumbnail: activeSafari.thumbnail || track?.thumbnail || '',
          video_id: activeSafari.video_id || track?.video_id || ''
        }
      : track
    const nativeThumb =
      activeSafari?.thumbnail || thumbUrl || (resolvedVid ? `https://i.ytimg.com/vi/${resolvedVid}/hqdefault.jpg` : '')

    notifyNativePlaybackRef.current?.(nativePlaying, nativeCur, nativeDur, nativeTrack, nativeThumb)

    const hasNativeMediaShell = Boolean(
      window.webkit?.messageHandlers?.upbeatNative ||
      window.UpBeatNative?.updatePlayback
    )

    if (!hasNativeMediaShell && typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      try {
        if (nativeTrack && typeof window.MediaMetadata !== 'undefined') {
          const artUrl = nativeTrack.thumbnail || (resolvedVid ? `https://i.ytimg.com/vi/${resolvedVid}/hqdefault.jpg` : '')
          navigator.mediaSession.metadata = new window.MediaMetadata({
            title: nativeTrack.title || 'UpBeat',
            artist: nativeTrack.artist || 'UpBeat Curator',
            album: 'UpBeat',
            artwork: artUrl ? [{ src: artUrl, sizes: '480x360', type: 'image/jpeg' }] : []
          })
        }
        navigator.mediaSession.playbackState = nativePlaying ? 'playing' : 'paused'
        navigator.mediaSession.setActionHandler('play', () => {
          if (playbackModeRef.current === 'safari') {
            const safariPlaying =
              typeof safariNowPlayingRef.current?.isPlaying === 'boolean'
                ? safariNowPlayingRef.current.isPlaying
                : Boolean(isPlayingRef.current)
            if (!safariPlaying) onSafariControlRef.current?.('play_pause')
            return
          }
          forcePlayRef.current?.()
        })
        navigator.mediaSession.setActionHandler('pause', () => {
          if (playbackModeRef.current === 'safari') {
            const safariPlaying =
              typeof safariNowPlayingRef.current?.isPlaying === 'boolean'
                ? safariNowPlayingRef.current.isPlaying
                : Boolean(isPlayingRef.current)
            if (safariPlaying) onSafariControlRef.current?.('play_pause')
            return
          }
          forcePauseRef.current?.()
        })
        navigator.mediaSession.setActionHandler('previoustrack', () => {
          if (playbackModeRef.current === 'safari') {
            onSafariControlRef.current?.('prev')
            return
          }
          onPrevRef.current?.()
        })
        navigator.mediaSession.setActionHandler('nexttrack', () => {
          if (playbackModeRef.current === 'safari') {
            onSafariControlRef.current?.('next')
            return
          }
          onNextRef.current()
        })
        navigator.mediaSession.setActionHandler('seekto', (details) => {
          if (details && typeof details.seekTime === 'number') {
            commitSeekRef.current?.(details.seekTime)
          }
        })
        navigator.mediaSession.setActionHandler('seekforward', (details) => {
          const offset = details?.seekOffset || 10
          commitSeekRef.current?.(currentTimeRef.current + offset)
        })
        navigator.mediaSession.setActionHandler('seekbackward', (details) => {
          const offset = details?.seekOffset || 10
          commitSeekRef.current?.(Math.max(0, currentTimeRef.current - offset))
        })

        if ('setPositionState' in navigator.mediaSession && nativeDur > 0 && nativeCur >= 0) {
          try {
            navigator.mediaSession.setPositionState({
              duration: Math.max(1, nativeDur),
              playbackRate: nativePlaying ? 1 : 0,
              position: Math.min(nativeDur, Math.max(0, nativeCur))
            })
          } catch {}
        }
      } catch {}
    }
  }, [
    isPlaying,
    isSafariMode,
    safariNowPlaying,
    track?.title,
    track?.artist,
    track?.thumbnail,
    resolvedVid,
    thumbUrl,
    effectiveDuration
  ])

  // Listen for in-car seek commands from Android Auto
  useEffect(() => {
    const onCarSeek = (e) => {
      if (typeof e?.detail === 'number') {
        commitSeekRef.current?.(e.detail)
      }
    }
    window.addEventListener('upbeat-car-seek', onCarSeek)
    return () => window.removeEventListener('upbeat-car-seek', onCarSeek)
  }, [])

  useEffect(() => () => {
    clearNearEndStallCheck()
    clearExternalPauseCheck()
  }, [])

  const recoverStreamAtCurrentTime = async (audioEl, deck, vid) => {
    if (!audioEl || !vid) return false
    if (isRecoveringStreamRef.current) return false
    if (prematureRetryVidRef.current === vid) return false
    isRecoveringStreamRef.current = true
    lastCurChangeTimeRef.current = Date.now()
    prematureRetryVidRef.current = vid
    invalidateCachedAudioSource(vid)

    const resumeAt = audioEl.currentTime || currentTimeRef.current || 0
    pendingSeekSecRef.current = resumeAt > 1 ? resumeAt : null

    try {
      let nextUrl = ''
      const curSrc = audioEl.src || ''
      if (hasBackend() || curSrc.includes('/api/audio/')) {
        const refreshed = await getAudioSource(vid, trackRef.current, { bypassCache: true })
        nextUrl = refreshed?.url || ''
        if (!nextUrl && curSrc.includes('/api/audio/')) {
          try {
            const origin = typeof window !== 'undefined' && window.location?.origin
              ? window.location.origin
              : 'http://localhost'
            const u = new URL(curSrc, origin)
            u.searchParams.set('retry', String(Date.now()))
            nextUrl = curSrc.startsWith('/') ? `${u.pathname}${u.search}` : u.toString()
          } catch {
            const stripped = curSrc.replace(/([?&])retry=[^&]*&?/g, '$1').replace(/[?&]$/, '')
            const sep = stripped.includes('?') ? '&' : '?'
            nextUrl = `${stripped}${sep}retry=${Date.now()}`
          }
        }
      } else {
        const direct = await resolveStandaloneAudio(vid, trackRef.current, { bypassCache: true })
        nextUrl = direct?.url || ''
      }
      if (
        activeDeckRef.current !== deck ||
        audioEl.dataset.vid !== resolvedVidRef.current ||
        !isPlayingRef.current ||
        showVideoRef.current ||
        useIframeFallbackRef.current
      ) {
        if (pendingSeekSecRef.current === resumeAt) pendingSeekSecRef.current = null
        return false
      }
      if (
        Math.abs((audioEl.currentTime || 0) - resumeAt) > 0.35 &&
        !audioEl.paused &&
        audioEl.readyState >= 3 &&
        !audioEl.error
      ) {
        pendingSeekSecRef.current = null
        return true
      }
      if (!nextUrl) {
        return false
      }
      audioEl.dataset.targetDur = String(authoritativeDurationRef.current || 0)
      try {
        audioEl.playbackRate = 1.0
        audioEl.preservesPitch = true
      } catch {}
      lastCurChangeTimeRef.current = Date.now()
      audioEl.src = nextUrl
      audioEl.load()
      if (isPlayingRef.current && !showVideoRef.current) {
        audioEl.play().catch(() => {})
      }
      return true
    } catch {
      return false
    } finally {
      isRecoveringStreamRef.current = false
    }
  }

  const scheduleNearEndStallCheck = (audioEl, deck, vid) => {
    if (!audioEl || !vid) return
    const cur = audioEl.currentTime || 0
    const targetDur = duration > 0 ? duration : (authoritativeDurationRef.current || parseDurationText(trackRef.current?.duration_text))
    const rawDur = audioEl.duration
    const effectiveEndDur = computeEffectiveEndDuration(targetDur, rawDur)

    // Mid-stream stall recovery (e.g. upstream stream drop or transient 403 at any position)
    if (
      cur > 3 &&
      (effectiveEndDur <= 0 || cur < effectiveEndDur - 12) &&
      prematureRetryVidRef.current !== vid &&
      !nearEndStallTimerRef.current
    ) {
      const midStallWaitMs = audioEl.networkState === 2 && !audioEl.error ? 9000 : 4000
      nearEndStallTimerRef.current = setTimeout(() => {
        nearEndStallTimerRef.current = null
        if (
          activeDeckRef.current !== deck ||
          !isPlayingRef.current ||
          isScrubbingRef.current ||
          showVideoRef.current ||
          useIframeFallbackRef.current
        ) {
          return
        }
        if (audioEl.dataset.vid !== resolvedVidRef.current || audioEl.dataset.vid !== vid) return
        const liveCur = audioEl.currentTime || 0
        if (audioEl.readyState < 3 && Math.abs(liveCur - cur) < 0.25) {
          recoverStreamAtCurrentTime(audioEl, deck, vid)
        }
      }, midStallWaitMs)
      return
    }

    if (!(effectiveEndDur > 5 && cur > 5 && cur >= effectiveEndDur - 4.0) || isEndTriggered(vid)) {
      return
    }
    if (nearEndStallTimerRef.current) return
    nearEndStallTimerRef.current = setTimeout(() => {
      nearEndStallTimerRef.current = null
      if (
        activeDeckRef.current !== deck ||
        !isPlayingRef.current ||
        isScrubbingRef.current ||
        showVideoRef.current ||
        useIframeFallbackRef.current
      ) {
        return
      }
      if (audioEl.dataset.vid !== resolvedVidRef.current || audioEl.dataset.vid !== vid) return
      const liveCur = audioEl.currentTime || 0
      const liveRawDur = audioEl.duration
      const liveTargetDur = authoritativeDurationRef.current || parseDurationText(trackRef.current?.duration_text)
      const liveEndDur = computeEffectiveEndDuration(liveTargetDur, liveRawDur)
      const stalledTime = Date.now() - (lastCurChangeTimeRef.current || 0)
      if (
        liveEndDur > 5 &&
        liveCur > 5 &&
        liveCur >= liveEndDur - 4.0 &&
        (audioEl.ended || audioEl.paused || audioEl.readyState < 3 || stalledTime >= 1400) &&
        !isEndTriggered(vid)
      ) {
        markEndTriggered(vid)
        if (handleTrackEndedRef.current?.()) return
        onNextRef.current()
      }
    }, 1500)
  }

  const handleScrubStart = () => {
    clearNearEndStallCheck()
    isScrubbingRef.current = true
    scrubTimeRef.current = currentTimeRef.current
    setIsScrubbing(true)
    setScrubTime(currentTime)
  }

  const handleScrubChange = (e) => {
    const val = Number(e.target.value)
    if (isScrubbingRef.current) {
      scrubTimeRef.current = val
      setScrubTime(val)
    } else {
      commitSeek(val)
    }
  }

  const handleScrubEnd = (e) => {
    if (!isScrubbingRef.current) return
    const val = Number(e?.target?.value ?? scrubTimeRef.current)
    isScrubbingRef.current = false
    setIsScrubbing(false)
    commitSeek(val)
  }

  return (
    <>
      {['A', 'B'].map((deck) => (
        <audio
          key={deck}
          ref={deck === 'A' ? audioRefA : audioRefB}
          preload="auto"
          referrerPolicy="no-referrer"
          onTimeUpdate={(e) => {
            if (activeDeckRef.current === deck && e.currentTarget.dataset.vid === resolvedVid && !useIframeFallback && !isScrubbingRef.current) {
              const cur = e.currentTarget.currentTime || 0
              syncUiCurrentTime(cur)
              if (cur > 0.5) {
                clearLoadWatchdog()
              }
              if (Math.abs(cur - lastCurPosRef.current) > 0.05) {
                clearNearEndStallCheck()
              }
              if (cur > 5 && !hasPrewarmedNextRef.current) {
                hasPrewarmedNextRef.current = true
                if (upNextTrackRef.current?.video_id) {
                  prewarmTrack(upNextTrackRef.current)
                }
              }
              const targetDur = duration > 0 ? duration : (authoritativeDurationRef.current || parseDurationText(track?.duration_text))
              const rawDur = e.currentTarget.duration
              const effectiveEndDur = computeEffectiveEndDuration(targetDur, rawDur)
              const xfade = Number(crossfadeSecRef.current) || 0
              const isEndSleep = sleepTimerRef.current?.active && sleepTimerRef.current?.mode === 'end_of_track'
              const preloadLeadSec = Math.max(xfade + 10, 14)

              if (
                cur > 8 &&
                !isEndSleep &&
                repeatModeRef.current !== 'one' &&
                effectiveEndDur > preloadLeadSec + 4 &&
                cur >= effectiveEndDur - preloadLeadSec &&
                cur < effectiveEndDur - xfade - 0.5 &&
                upNextTrackRef.current?.video_id &&
                !(typeof document !== 'undefined' && document.hidden)
              ) {
                prewarmStandbyNearEndRef.current?.(upNextTrackRef.current)
              }

              if (isEndSleep) {
                if (sleepTimerRef.current?.fadeOut && effectiveEndDur > 15 && cur >= effectiveEndDur - 15) {
                  const factor = Math.max(0, (effectiveEndDur - cur) / 15)
                  const baseVol = isMuted ? 0 : volume / 100
                  e.currentTarget.volume = baseVol * factor
                }
              } else {
                if (
                  xfade > 0 &&
                  Boolean(upNextTrackRef.current) &&
                  repeatModeRef.current !== 'one' &&
                  effectiveEndDur > xfade + 6 &&
                  cur >= effectiveEndDur - xfade &&
                  cur > 2 &&
                  !isEndTriggered(e.currentTarget.dataset.vid)
                ) {
                  markEndTriggered(e.currentTarget.dataset.vid)
                  autoCrossfadeDurationMsRef.current = xfade * 1000
                  onNextRef.current()
                }
              }
            }
          }}
          onLoadedMetadata={(e) => {
            if (useIframeFallbackRef.current) return
            const isTargetDeck = (activeDeckRef.current === deck || incomingDeckRef.current === deck) && e.currentTarget.dataset.vid === resolvedVidRef.current
            if (!isTargetDeck) return
            setIsLoadingStream(false)
            sanitizeDuration(e.currentTarget.duration, e.currentTarget)
            if (pendingSeekSecRef.current !== null && pendingSeekSecRef.current >= 0) {
              try {
                if (pendingSeekSecRef.current > 0 || Math.abs((e.currentTarget.currentTime || 0) - pendingSeekSecRef.current) > 0.05) {
                  e.currentTarget.currentTime = pendingSeekSecRef.current
                }
                pendingSeekSecRef.current = null
              } catch {}
            }
            emitPlaybackSync()
            if (isPlayingRef.current && !showVideoRef.current && e.currentTarget.paused && !fadeIntervalRef.current) {
              e.currentTarget.play().catch(() => {})
            }
          }}
          onLoadedData={(e) => {
            if (useIframeFallbackRef.current) return
            const isTargetDeck = (activeDeckRef.current === deck || incomingDeckRef.current === deck) && e.currentTarget.dataset.vid === resolvedVidRef.current
            if (!isTargetDeck) return
            setIsLoadingStream(false)
            if (isPlayingRef.current && !showVideoRef.current && e.currentTarget.paused && !fadeIntervalRef.current) {
              e.currentTarget.play().catch(() => {})
            }
          }}
          onCanPlay={(e) => {
            if (useIframeFallbackRef.current) return
            const isTargetDeck = (activeDeckRef.current === deck || incomingDeckRef.current === deck) && e.currentTarget.dataset.vid === resolvedVidRef.current
            if (!isTargetDeck) return
            setIsLoadingStream(false)
            clearNearEndStallCheck()
            if (isPlayingRef.current && !showVideoRef.current && e.currentTarget.paused && !fadeIntervalRef.current) {
              e.currentTarget.play().catch(() => {})
            }
          }}
          onDurationChange={(e) => {
            if (activeDeckRef.current === deck && e.currentTarget.dataset.vid === resolvedVidRef.current) {
              sanitizeDuration(e.currentTarget.duration)
            }
          }}
          onPlay={(e) => {
            if (useIframeFallbackRef.current) return
            const isTargetDeck = (activeDeckRef.current === deck || incomingDeckRef.current === deck) && e.currentTarget.dataset.vid === resolvedVidRef.current
            if (!isTargetDeck || !isPlayingRef.current || showVideoRef.current) {
              try {
                e.currentTarget.pause()
              } catch {}
              return
            }
            setIsLoadingStream(false)
            if ((e.currentTarget.currentTime || 0) >= 0.25) {
              clearLoadWatchdog()
            }
            clearNearEndStallCheck()
            clearExternalPauseCheck()
            setIsPlaying(true)
            isPlayingRef.current = true
            lastCurChangeTimeRef.current = Date.now()
            notifyNativePlaybackRef.current?.(true, e.currentTarget.currentTime || 0, effectiveDurationRef.current)
          }}
          onPause={(e) => {
            const audioEl = e.currentTarget
            // Synthetic pause events fired by the browser during buffering, source changes,
            // or deck swaps must NEVER immediately flip the user's playback state to paused.
            // If the active deck remains paused for 500ms while healthy, treat it as an external OS pause.
            if (
              activeDeckRef.current === deck &&
              audioEl.dataset.vid === resolvedVidRef.current &&
              !useIframeFallbackRef.current &&
              !audioEl.ended &&
              !audioEl.error &&
              audioEl.readyState >= 2 &&
              isPlayingRef.current &&
              !showVideoRef.current &&
              !fadeIntervalRef.current &&
              !isRecoveringStreamRef.current &&
              !isScrubbingRef.current
            ) {
              clearExternalPauseCheck()
              const pausedVid = audioEl.dataset.vid
              externalPauseTimerRef.current = setTimeout(() => {
                externalPauseTimerRef.current = null
                if (
                  activeDeckRef.current !== deck ||
                  audioEl.dataset.vid !== resolvedVidRef.current ||
                  audioEl.dataset.vid !== pausedVid ||
                  useIframeFallbackRef.current
                ) {
                  return
                }
                if (
                  audioEl.paused &&
                  !audioEl.ended &&
                  !audioEl.error &&
                  audioEl.readyState >= 2 &&
                  isPlayingRef.current &&
                  !isRecoveringStreamRef.current &&
                  !fadeIntervalRef.current &&
                  !showVideoRef.current &&
                  !isScrubbingRef.current
                ) {
                  isPlayingRef.current = false
                  setIsPlaying(false)
                  clearNearEndStallCheck()
                  const pausePos = audioEl.currentTime || currentTimeRef.current || 0
                  notifyNativePlaybackRef.current?.(false, pausePos, effectiveDurationRef.current)
                  if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
                    try {
                      navigator.mediaSession.playbackState = 'paused'
                    } catch {}
                  }
                }
              }, 500)
            }
          }}
          onWaiting={(e) => {
            if (activeDeckRef.current === deck && e.currentTarget.dataset.vid === resolvedVidRef.current) {
              scheduleNearEndStallCheck(e.currentTarget, deck, e.currentTarget.dataset.vid)
            }
          }}
          onStalled={(e) => {
            if (activeDeckRef.current === deck && e.currentTarget.dataset.vid === resolvedVidRef.current) {
              scheduleNearEndStallCheck(e.currentTarget, deck, e.currentTarget.dataset.vid)
            }
          }}
          onEnded={async (e) => {
            clearNearEndStallCheck()
            const curVid = e.currentTarget.dataset.vid
            if (activeDeckRef.current === deck && curVid === resolvedVidRef.current && !isEndTriggered(curVid)) {
              const endedAt = e.currentTarget.currentTime || 0
              const effDur = effectiveDurationRef.current || 0
              if (endedAt > 3 && endedAt < 45 && effDur > 60 && prematureRetryVidRef.current !== curVid) {
                const recovered = await recoverStreamAtCurrentTime(e.currentTarget, deck, curVid)
                if (recovered) return
              }
              markEndTriggered(curVid)
              if (handleTrackEndedRef.current?.()) return
              onNextRef.current()
            }
          }}
          onError={async (e) => {
            const audioEl = e.currentTarget
            if (!audioEl) return
            const failedStandby = audioEl.dataset.standbyVid
            if (!audioEl.dataset.vid && failedStandby && standbyPreloadAttemptedVidRef.current === failedStandby) {
              standbyPreloadAttemptedVidRef.current = ''
              return
            }
            const erroredVid = audioEl.dataset.vid
            if (!erroredVid || erroredVid !== resolvedVidRef.current) return
            if (activeDeckRef.current !== deck && incomingDeckRef.current !== deck) return

            setIsLoadingStream(false)
            clearLoadWatchdog()
            const failedSrc = audioEl.src || ''
            const retries = Number(errorRetryCountRef.current[erroredVid] || 0)

            // Capture position BEFORE cache invalidation & async awaits (never copy outgoing time onto incoming deck)
            const isActiveNonIncoming = activeDeckRef.current === deck && incomingDeckRef.current !== deck
            const resumeAt = audioEl.currentTime || (isActiveNonIncoming ? currentTimeRef.current : 0) || 0
            if (resumeAt > 1) pendingSeekSecRef.current = resumeAt
            invalidateCachedAudioSource(erroredVid)

            if (retries < 1) {
              errorRetryCountRef.current[erroredVid] = retries + 1
              try {
                let candidateEntry = null
                if (failedSrc.includes('/api/audio/')) {
                  candidateEntry = await getAudioSource(erroredVid, trackRef.current, { bypassCache: true })
                }
                if (!candidateEntry?.url || candidateEntry.url === failedSrc) {
                  candidateEntry = await resolveStandaloneAudio(erroredVid, trackRef.current, { bypassCache: true })
                }
                if (
                  candidateEntry?.url &&
                  candidateEntry.url !== failedSrc &&
                  audioEl.dataset.vid === resolvedVidRef.current
                ) {
                  audioEl.dataset.targetDur = String(authoritativeDurationRef.current || 0)
                  try {
                    audioEl.playbackRate = 1.0
                    audioEl.preservesPitch = true
                    if (!fadeIntervalRef.current) {
                      audioEl.volume = isMutedRef.current ? 0 : volumeRef.current / 100
                    }
                  } catch {}
                  audioEl.src = candidateEntry.url
                  audioEl.load()
                  if (isPlayingRef.current && !showVideoRef.current) {
                    audioEl.play().catch((playErr) => {
                      if (playErr?.name === 'NotAllowedError') {
                        setIsPlaying(false)
                        isPlayingRef.current = false
                      }
                    })
                  }
                  return
                }
              } catch {}
            }

            if (audioEl.dataset.vid !== resolvedVidRef.current) return
            if (fallbackQueueRef.current.length > 0) {
              const nextAlt = fallbackQueueRef.current.shift()
              setResolvedVid(nextAlt)
            } else if (!useIframeFallbackRef.current) {
              setUseIframeFallback(true)
            } else {
              onNextRef.current()
            }
          }}
        />
      ))}

      {/* Optional Video Container */}
      <div
        className={
          showVideo && track && playbackMode === 'app' && !nowPlayingOpen
            ? 'fixed bottom-28 sm:bottom-20 right-3 sm:right-6 z-40 w-72 sm:w-80 aspect-video rounded-lg overflow-hidden border border-indigo-500/40 bg-black shadow-2xl'
            : 'fixed bottom-0 right-0 w-[1px] h-[1px] opacity-0 pointer-events-none overflow-hidden'
        }
      >
        <div id="argon-yt-player-mount" className="w-full h-full" />
      </div>

      {isDesktop ? (
        <footer
          className="relative h-[88px] pl-3 pr-4 grid grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)_minmax(0,1fr)] items-center gap-4 select-none shrink-0 transition-all duration-700"
          style={{
            background: track
              ? `linear-gradient(90deg, color-mix(in srgb, ${albumColor.primary} 6%, #0A0A0B) 0%, color-mix(in srgb, ${albumColor.primary} 5%, #0A0A0B) 50%, color-mix(in srgb, ${albumColor.accent || albumColor.primary} 6%, #0A0A0B) 100%)`
              : '#000000',
            borderTop: track ? `1px solid rgba(${albumColor.rgb}, 0.14)` : '1px solid rgba(255,255,255,0.06)',
          }}
        >
          {track && (
            <div className="absolute left-0 right-0 top-0 h-[1.5px] bg-white/[0.04] pointer-events-none overflow-hidden" aria-hidden="true">
              <div
                className="h-full transition-all duration-300"
                style={{
                  width: `${progressPct}%`,
                  background: `linear-gradient(to right, ${albumColor.primary}, ${albumColor.accent || albumColor.primary})`,
                  opacity: 0.75,
                }}
              />
            </div>
          )}
          {/* Song */}
          <div className="flex items-center gap-3.5 min-w-0">
            {track ? (
              <>
                <button
                  type="button"
                  onClick={() => setNowPlayingOpen(true)}
                  aria-label="Open full-screen player"
                  title="Open full-screen player"
                  className="relative w-14 h-14 rounded-[10px] overflow-hidden shrink-0 bg-s2 cursor-pointer transition-shadow duration-500"
                  style={{
                    boxShadow: displayIsPlaying ? `0 4px 18px rgba(${albumColor.rgb}, 0.22)` : 'none',
                    border: `1px solid rgba(${albumColor.rgb}, 0.18)`,
                  }}
                >
                  {miniArt ? <img src={miniArt} alt="" className="w-full h-full object-cover" /> : <Music className="w-5 h-5 text-t3 m-auto" />}
                </button>
                <div className="min-w-0">
                  <button type="button" onClick={() => setNowPlayingOpen(true)} className="block max-w-full text-[15px] font-bold truncate hover:underline cursor-pointer text-left">
                    {track.title}
                  </button>
                  <button
                    type="button"
                    onClick={() => onGoToArtist?.(firstArtist(track.artist))}
                    className="block max-w-full text-[13px] text-t2 truncate hover:underline hover:text-t1 cursor-pointer text-left"
                  >
                    {track.artist}
                  </button>
                </div>
                {onToggleFavorite && (
                  <BarButton label={isFav ? 'Remove from liked songs' : 'Like'} onClick={() => onToggleFavorite(track)} active={isFav}>
                    <Heart className={`w-5 h-5 ${isFav ? 'fill-accent text-accent' : ''}`} />
                  </BarButton>
                )}
              </>
            ) : (
              <span className="text-sm text-t3 pl-2">Pick something to play</span>
            )}
          </div>

          {/* Transport */}
          <div className="flex flex-col items-center gap-1 min-w-0">
            <div className="flex items-center gap-3">
              <BarButton label={isShuffle ? 'Shuffle on' : 'Shuffle off'} onClick={handleToggleShuffle} active={isShuffle} dot={isShuffle} disabled={!track}>
                <Shuffle className="w-[18px] h-[18px]" />
              </BarButton>
              <BarButton label="Previous" onClick={isSafariMode ? () => onSafariControl?.('prev') : onPrev} disabled={!track} active>
                <SkipBack className="w-5 h-5 fill-current" />
              </BarButton>
              <button
                type="button"
                onClick={isSafariMode ? () => onSafariControl?.('play_pause') : onTogglePlay}
                disabled={!track}
                aria-label={displayIsPlaying ? 'Pause' : 'Play'}
                title={displayIsPlaying ? 'Pause (Space)' : 'Play (Space)'}
                className="w-10 h-10 rounded-full bg-white text-[#0A0A0B] flex items-center justify-center hover:scale-105 transition-all cursor-pointer disabled:opacity-40"
                style={{
                  boxShadow: track && displayIsPlaying ? `0 0 18px rgba(${albumColor.rgb}, 0.25)` : 'none',
                }}
              >
                {isLoadingStream ? <Loader2 className="w-5 h-5 animate-spin" /> : displayIsPlaying ? <Pause className="w-5 h-5 fill-current" /> : <Play className="w-5 h-5 fill-current ml-0.5" />}
              </button>
              <BarButton label="Next" onClick={isSafariMode ? () => onSafariControl?.('next') : onNext} disabled={!track} active>
                <SkipForward className="w-5 h-5 fill-current" />
              </BarButton>
              <BarButton label={repeatMode === 'one' ? 'Repeat one' : repeatMode === 'all' ? 'Repeat all' : 'Repeat off'} onClick={cycleRepeat} active={repeatMode !== 'off'} dot={repeatMode !== 'off'} disabled={!track}>
                {repeatMode === 'one' ? <Repeat1 className="w-[18px] h-[18px] text-accent" /> : <Repeat className="w-[18px] h-[18px]" />}
              </BarButton>
            </div>
            <div className="w-full max-w-[600px] flex items-center gap-2.5 text-xs text-t3 font-semibold tabular-nums">
              <span className="w-10 text-right">{formatTime(displayTime)}</span>
              <input
                type="range"
                aria-label="Seek"
                min="0"
                max={effectiveDuration > 0 ? effectiveDuration : 100}
                step="0.25"
                value={Math.min(displayTime, effectiveDuration > 0 ? effectiveDuration : 100)}
                onPointerDown={handleScrubStart}
                onTouchStart={handleScrubStart}
                onChange={handleScrubChange}
                onPointerUp={handleScrubEnd}
                onPointerCancel={handleScrubEnd}
                onTouchEnd={handleScrubEnd}
                onTouchCancel={handleScrubEnd}
                onMouseUp={handleScrubEnd}
                disabled={!track || isSafariMode}
                className="ub-range sm flex-1"
                style={{ '--pct': `${progressPct}%`, '--range-fill': track ? albumColor.primary : 'var(--t1)' }}
              />
              <span className="w-10">
                {effectiveDuration > 0 ? formatTime(effectiveDuration) : track?.duration_text && track.duration_text !== '--:--' ? track.duration_text : '0:00'}
              </span>
            </div>
          </div>

          {/* Tools */}
          <div className="flex items-center justify-end gap-0.5 min-w-0">
            <BarButton
              label={repeatMode === 'one' ? 'Disable song loop (L)' : 'Loop this song (L)'}
              onClick={handleToggleLoopSong}
              active={repeatMode === 'one'}
              dot={repeatMode === 'one'}
              disabled={!track}
            >
              <Repeat1 className={`w-[18px] h-[18px] ${repeatMode === 'one' ? 'text-accent' : ''}`} />
            </BarButton>
            <BarButton
              label="Lyrics"
              disabled={!track}
              active={nowPlayingOpen && showLyrics}
              onClick={() => {
                if (nowPlayingOpen && showLyrics) {
                  setShowLyrics(false)
                  setNowPlayingOpen(false)
                } else {
                  setShowLyrics(true)
                  setNowPlayingOpen(true)
                }
              }}
            >
              <MessageSquareQuote className="w-5 h-5" />
            </BarButton>
            <BarButton label={rightPanelOpen ? 'Hide up next' : 'Show up next'} onClick={onToggleRightPanel} active={rightPanelOpen} badge={queueCount || null}>
              <ListMusic className="w-5 h-5" />
            </BarButton>
            <BarButton label={jamActive ? 'Jam is live' : 'Listen with friends'} onClick={onOpenJam} active={jamActive} live={jamActive}>
              <Users className="w-5 h-5" />
            </BarButton>
            <BarButton
              label={sleepTimer.active ? (sleepTimer.mode === 'end_of_track' ? 'Sleep timer: end of song' : `Sleep timer: ${Math.ceil(sleepTimer.remainingSec / 60)} min left`) : 'Sleep timer'}
              onClick={() => setIsSleepModalOpen(true)}
              active={sleepTimer.active}
              badge={sleepTimer.active && sleepTimer.mode === 'minutes' ? `${Math.ceil(sleepTimer.remainingSec / 60)}` : null}
            >
              <Moon className="w-5 h-5" />
            </BarButton>
            <BarButton label={isMuted || volume === 0 ? 'Unmute' : 'Mute'} onClick={() => setIsMuted(!isMuted)}>
              {isMuted || volume === 0 ? <VolumeX className="w-5 h-5" /> : <Volume2 className="w-5 h-5" />}
            </BarButton>
            <input
              type="range"
              aria-label="Volume"
              min="0"
              max="100"
              value={volumeVal}
              onChange={(e) => {
                setVolume(Number(e.target.value))
                setIsMuted(false)
              }}
              className="ub-range sm w-24 mr-1"
              style={{ '--pct': `${volumeVal}%`, '--range-fill': track ? albumColor.primary : 'var(--t1)' }}
            />
            <BarButton label="Full-screen player" onClick={() => setNowPlayingOpen(true)} disabled={!track}>
              <Maximize2 className="w-[18px] h-[18px]" />
            </BarButton>
          </div>
        </footer>
      ) : track ? (
        <footer
          className="relative h-16 flex items-center gap-1 pl-3.5 pr-1.5 select-none shrink-0 transition-colors duration-500"
          style={{
            background: `linear-gradient(90deg, color-mix(in srgb, ${albumColor.primary} 7%, #121214) 0%, color-mix(in srgb, ${albumColor.accent || albumColor.primary} 5%, #121214) 100%)`,
            borderTop: `1px solid rgba(${albumColor.rgb}, 0.16)`,
          }}
          onTouchStart={(e) => {
            const t = e.touches[0]
            swipeRef.current = { x: t.clientX, y: t.clientY, at: Date.now() }
          }}
          onTouchEnd={(e) => {
            const start = swipeRef.current
            swipeRef.current = null
            if (!start) return
            const t = e.changedTouches[0]
            const dx = t.clientX - start.x
            const dy = t.clientY - start.y
            if (Date.now() - start.at > 600) return
            if (Math.abs(dx) > 60 && Math.abs(dy) < 40) {
              if (dx < 0) (isSafariMode ? () => onSafariControl?.('next') : onNext)()
              else (isSafariMode ? () => onSafariControl?.('prev') : onPrev)()
            } else if (dy < -40 && Math.abs(dx) < 40) {
              setNowPlayingOpen(true)
            }
          }}
        >
          <div className="absolute left-0 right-0 top-0 h-[2px] bg-white/10" aria-hidden="true">
            <div
              className="h-full transition-all duration-300"
              style={{
                width: `${progressPct}%`,
                background: `linear-gradient(to right, ${albumColor.primary}, ${albumColor.accent || albumColor.primary})`,
              }}
            />
          </div>
          <button
            type="button"
            onClick={() => setNowPlayingOpen(true)}
            aria-label={`Open player: ${track.title}`}
            className="flex items-center gap-3 flex-1 min-w-0 h-full text-left cursor-pointer"
          >
            <span className="w-11 h-11 rounded-[10px] overflow-hidden shrink-0 bg-s2 flex items-center justify-center">
              {miniArt ? <img src={miniArt} alt="" className="w-full h-full object-cover" /> : <Music className="w-5 h-5 text-t3" />}
            </span>
            <span className="min-w-0">
              <span className="block text-[15px] font-bold truncate">{track.title}</span>
              <span className="block text-[13px] text-white/70 truncate">
                {jamActive ? 'Jam · ' : ''}
                {track.artist}
              </span>
            </span>
          </button>
          <button
            type="button"
            onClick={handleToggleLoopSong}
            aria-label={repeatMode === 'one' ? 'Disable song loop' : 'Loop this song'}
            aria-pressed={repeatMode === 'one'}
            className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0 cursor-pointer transition-colors ${
              repeatMode === 'one' ? 'text-accent bg-accent/15' : 'text-white/75'
            }`}
          >
            <Repeat1 className="w-[18px] h-[18px]" />
          </button>
          {onToggleFavorite && (
            <button
              type="button"
              onClick={() => onToggleFavorite(track)}
              aria-label={isFav ? 'Remove from liked songs' : 'Like'}
              className="w-11 h-11 rounded-full flex items-center justify-center shrink-0 cursor-pointer"
            >
              <Heart className={`w-[22px] h-[22px] ${isFav ? 'fill-accent text-accent' : 'text-white/80'}`} />
            </button>
          )}
          <button
            type="button"
            onClick={isSafariMode ? () => onSafariControl?.('play_pause') : onTogglePlay}
            aria-label={displayIsPlaying ? 'Pause' : 'Play'}
            className="w-11 h-11 rounded-full flex items-center justify-center shrink-0 cursor-pointer"
          >
            {isLoadingStream ? <Loader2 className="w-6 h-6 animate-spin" /> : displayIsPlaying ? <Pause className="w-6 h-6 fill-current" /> : <Play className="w-6 h-6 fill-current ml-0.5" />}
          </button>
        </footer>
      ) : null}

      {/* Spotify & YouTube Music Style Full Now Playing Screen */}
      <NowPlayingView
        isOpen={nowPlayingOpen}
        onClose={() => setNowPlayingOpen(false)}
        track={track}
        resolvedVid={resolvedVid}
        isPlaying={displayIsPlaying}
        isLoadingStream={isLoadingStream}
        onTogglePlay={isSafariMode ? () => onSafariControl?.('play_pause') : onTogglePlay}
        onNext={isSafariMode ? () => onSafariControl?.('next') : onNext}
        onPrev={isSafariMode ? () => onSafariControl?.('prev') : onPrev}
        effectiveDuration={effectiveDuration}
        displayTime={displayTime}
        progressPct={progressPct}
        handleScrubStart={handleScrubStart}
        handleScrubChange={handleScrubChange}
        handleScrubEnd={handleScrubEnd}
        albumColor={albumColor}
        isFav={isFav}
        onToggleFavorite={onToggleFavorite}
        downloadState={downloadState}
        isDownloaded={isDownloaded}
        handleDownload={handleDownload}
        onToggleQueue={onToggleQueue}
        queueCount={queueCount}
        playbackMode={playbackMode}
        onPushToSafari={onPushToSafari}
        showVideo={showVideo}
        setShowVideo={setShowVideo}
        isShuffle={isShuffle}
        setIsShuffle={setIsShuffle}
        onToggleShuffle={handleToggleShuffle}
        repeatMode={repeatMode}
        setRepeatMode={setRepeatMode}
        onCycleRepeat={cycleRepeat}
        onToggleLoopSong={handleToggleLoopSong}
        volume={volume}
        setVolume={setVolume}
        isMuted={isMuted}
        setIsMuted={setIsMuted}
        isPlayingOffline={isPlayingOffline}
        showLyrics={showLyrics}
        setShowLyrics={setShowLyrics}
        onSeek={commitSeek}
        sleepTimer={sleepTimer}
        onOpenSleepTimer={() => setIsSleepModalOpen(true)}
        playingFromTitle={playingFromTitle}
        onGoToArtist={onGoToArtist}
        onStartRadio={onStartRadio}
        onAddToPlaylist={onAddToPlaylist}
        jamActive={jamActive}
        jamReactions={jamReactions}
        onOpenJam={onOpenJam}
      />

      <SleepTimerModal
        isOpen={isSleepModalOpen}
        onClose={() => setIsSleepModalOpen(false)}
        sleepTimer={sleepTimer}
        onSetTimer={handleSetSleepTimer}
        onCancelTimer={handleCancelSleepTimer}
        onAddMinutes={handleAddSleepMinutes}
        crossfadeSec={effectiveCrossfadeSec}
        onChangeCrossfade={handleChangeCrossfade}
        albumColor={albumColor}
      />
    </>
  )
}

function firstArtist(artist = '') {
  return String(artist).split(/,|&| feat\.| ft\.| x /i)[0].trim()
}

function BarButton({ label, onClick, children, active = false, disabled = false, dot = false, badge = null, live = false }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      aria-pressed={active || undefined}
      className={`relative w-10 h-10 rounded-full flex items-center justify-center shrink-0 cursor-pointer transition-colors disabled:opacity-40 disabled:cursor-default ${
        live ? 'text-live' : active ? 'text-t1' : 'text-t2 hover:text-t1'
      }`}
    >
      {children}
      {dot && <span className="absolute bottom-1 left-1/2 -ml-[2px] w-1 h-1 rounded-full bg-current" />}
      {badge !== null && badge !== undefined && badge !== 0 && (
        <span className="absolute top-0.5 right-0 min-w-4 h-4 px-1 rounded-full bg-t1 text-[#0A0A0B] text-[10px] font-extrabold flex items-center justify-center">{badge}</span>
      )}
    </button>
  )
}
