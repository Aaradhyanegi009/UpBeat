/**
 * Audio playback state machine, queue/shuffle management, next/prev navigation, and favorite toggling.
 */
import { useState, useRef, useMemo, useCallback } from 'react'
import { sameTrack } from '../ui/AppContext'
import { jamManager } from '../jamEngine'
import {
  getApiBase,
  hasBackend,
  formatDurationSeconds,
  fisherYatesShuffle,
  fetchRelatedCompanionTracks,
  directSearchStandalone
} from '../standaloneApi'

export function useAudioPlayback({
  playlist,
  setPlaylist,
  favorites,
  setFavorites,
  extractedTracks,
  offlineTracks,
  queue,
  setQueue,
  activeTab,
  setPlayingFrom,
  remoteJamGuardRef,
  onPushToSafari,
  showNotify
}) {
  const [currentTrack, setCurrentTrack] = useState(null)
  const [currentTrackIdx, setCurrentTrackIdx] = useState(0)
  const [isPlaying, setIsPlaying] = useState(false)
  const [playbackMode, setPlaybackMode] = useState('app')
  const [activePlaybackContext, setActivePlaybackContext] = useState(null)
  const [isShuffle, setIsShuffle] = useState(false)
  const [repeatMode, setRepeatModeState] = useState(() => {
    try {
      const saved = localStorage.getItem('upbeat_repeat_mode')
      return saved === 'all' || saved === 'one' ? saved : 'off'
    } catch {
      return 'off'
    }
  })
  const [crossfadeSec, setCrossfadeSecState] = useState(() => {
    try {
      const saved = localStorage.getItem('upbeat_crossfade_sec')
      return saved !== null ? Math.max(0, Math.min(12, parseInt(saved, 10) || 0)) : 5
    } catch {
      return 5
    }
  })
  const [autoplay, setAutoplayState] = useState(() => {
    try {
      return localStorage.getItem('upbeat_autoplay') === 'true'
    } catch {
      return false
    }
  })

  const currentTrackRef = useRef(currentTrack)
  const isPlayingRef = useRef(isPlaying)
  const queueRef = useRef(queue)
  const repeatModeRef = useRef(repeatMode)
  const isShuffleRef = useRef(isShuffle)
  const autoplayRef = useRef(autoplay)
  const activePlaybackContextRef = useRef(activePlaybackContext)
  const originalQueueRef = useRef(null)
  const originalContextRef = useRef(null)
  const handleNextRef = useRef(null)
  const handlePrevRef = useRef(null)
  const autoplayTokenRef = useRef(0)
  const autoplayBusyRef = useRef(false)

  currentTrackRef.current = currentTrack
  isPlayingRef.current = isPlaying
  queueRef.current = queue
  repeatModeRef.current = repeatMode
  isShuffleRef.current = isShuffle
  autoplayRef.current = autoplay
  activePlaybackContextRef.current = activePlaybackContext

  const setRepeatMode = useCallback((valOrFn) => {
    const prev = repeatModeRef.current
    const raw = typeof valOrFn === 'function' ? valOrFn(prev) : valOrFn
    const next = raw === 'all' || raw === 'one' ? raw : 'off'
    repeatModeRef.current = next
    setRepeatModeState(next)
    try {
      localStorage.setItem('upbeat_repeat_mode', next)
    } catch {}
    try {
      if (typeof window !== 'undefined' && typeof window.UpBeatNative?.syncRepeatMode === 'function') {
        window.UpBeatNative.syncRepeatMode(next)
      }
    } catch {}
  }, [])

  const setCrossfadeSec = useCallback((val) => {
    const clean = Math.max(0, Math.min(12, Math.round(Number(val) || 0)))
    setCrossfadeSecState(clean)
    try {
      localStorage.setItem('upbeat_crossfade_sec', String(clean))
    } catch {}
  }, [])

  const setAutoplay = useCallback((valOrFn) => {
    const prev = autoplayRef.current
    const raw = typeof valOrFn === 'function' ? valOrFn(prev) : valOrFn
    const next = Boolean(raw)
    autoplayRef.current = next
    setAutoplayState(next)
    try {
      localStorage.setItem('upbeat_autoplay', next ? 'true' : 'false')
    } catch {}
  }, [])

  const toggleAutoplay = useCallback(() => {
    const next = !autoplayRef.current
    setAutoplay(next)
    showNotify?.(next ? 'Autoplay radio on' : 'Autoplay radio off', 'info')
  }, [setAutoplay, showNotify])

  const isTrackFavorite = useCallback((track) => {
    if (!track || !favorites.length) return false
    const tVid = (track.video_id || '').trim()
    const tTitle = (track.title || '').trim().toLowerCase()
    const tArtist = (track.artist || '').trim().toLowerCase()
    return favorites.some((f) => {
      if (tVid && f.video_id && f.video_id === tVid) return true
      return (
        (f.title || '').trim().toLowerCase() === tTitle &&
        (f.artist || '').trim().toLowerCase() === tArtist
      )
    })
  }, [favorites])

  const handleToggleFavorite = useCallback(async (track) => {
    if (!track) return
    if (hasBackend()) {
      try {
        const res = await fetch(`${getApiBase()}/favorites/toggle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ track })
        })
        const ct = res.headers.get('content-type') || ''
        if (res.ok && ct.includes('application/json')) {
          const data = await res.json()
          setFavorites(data.favorites || [])
          showNotify(
            data.is_favorite ? 'Added to liked songs' : 'Removed from liked songs',
            'info',
            data.is_favorite ? null : { label: 'Undo', onClick: () => handleToggleFavorite(track) }
          )
          return
        }
      } catch {}
    }

    const alreadyLiked = isTrackFavorite(track)
    const nextFavs = alreadyLiked
      ? favorites.filter(
          (f) =>
            !(
              (track.video_id && f.video_id === track.video_id) ||
              ((f.title || '').toLowerCase() === (track.title || '').toLowerCase() &&
                (f.artist || '').toLowerCase() === (track.artist || '').toLowerCase())
            )
        )
      : [{ ...track, liked_at: Math.floor(Date.now() / 1000) }, ...favorites]
    setFavorites(nextFavs)
    showNotify(
      !alreadyLiked ? 'Added to liked songs' : 'Removed from liked songs',
      'info',
      alreadyLiked
        ? {
            label: 'Undo',
            onClick: () => setFavorites((cur) => (cur.some((f) => sameTrack(f, track)) ? cur : [track, ...cur]))
          }
        : null
    )
  }, [favorites, isTrackFavorite, setFavorites, showNotify])

  const getActiveTrackList = useCallback(() => {
    if (activePlaybackContext && activePlaybackContext.length > 0) return activePlaybackContext
    if (activeTab === 'library') return extractedTracks
    if (activeTab === 'favorites') return favorites
    if (activeTab === 'offline') return offlineTracks
    return playlist?.tracks || []
  }, [activePlaybackContext, activeTab, extractedTracks, favorites, offlineTracks, playlist])

  const handlePlayTrack = useCallback((track, idxOrList, customList) => {
    if (!track) return
    if (jamManager.state.active && !jamManager.state.isHost && jamManager.state.djMode === 'host_only' && !remoteJamGuardRef.current) {
      jamManager.emitQueueAdd(track)
      setQueue((prev) => [...prev, track])
      showNotify(`Host Only DJ mode: Added "${track.title}" to shared Jam queue`, 'info')
      return
    }

    let listToUse = null
    let actualIdx = 0
    if (Array.isArray(idxOrList)) {
      listToUse = idxOrList
      const found = listToUse.findIndex(
        (t) =>
          (t.video_id && track.video_id && t.video_id === track.video_id) ||
          (t.title === track.title && t.artist === track.artist)
      )
      actualIdx = found >= 0 ? found : 0
    } else if (typeof idxOrList === 'number') {
      actualIdx = idxOrList
      if (Array.isArray(customList) && customList.length > 0) listToUse = customList
    }

    if (listToUse && listToUse.length > 0) {
      setActivePlaybackContext(listToUse)
    } else if (activeTab === 'library') {
      setActivePlaybackContext(extractedTracks)
    } else if (activeTab === 'favorites') {
      setActivePlaybackContext(favorites)
    } else if (activeTab === 'offline') {
      setActivePlaybackContext(offlineTracks)
    } else {
      setActivePlaybackContext(playlist?.tracks || [])
    }

    const isSame =
      currentTrack &&
      ((currentTrack.video_id && currentTrack.video_id === track.video_id) ||
        (currentTrack.title === track.title && currentTrack.artist === track.artist))
    if (isSame) {
      const nextPlay = !isPlayingRef.current
      isPlayingRef.current = nextPlay
      setIsPlaying(nextPlay)
      const curTime = window.UpBeatControls?.getCurrentTime?.() || 0
      if (!nextPlay) window.UpBeatControls?.forcePause?.(curTime)
      else window.UpBeatControls?.forcePlay?.()
      if (jamManager.state.active && !remoteJamGuardRef.current) {
        jamManager.broadcastPlayState(nextPlay, curTime, currentTrackRef.current || track)
      }
      return
    }

    autoplayTokenRef.current++
    autoplayBusyRef.current = false
    currentTrackRef.current = track
    isPlayingRef.current = true
    setCurrentTrack(track)
    setCurrentTrackIdx(actualIdx)
    setIsPlaying(true)
    if (jamManager.state.active && !jamManager.state.isHost && !remoteJamGuardRef.current) {
      jamManager.emitPlaybackControl('SELECT_TRACK', { track, currentTime: 0 })
    }
    if (playbackMode === 'safari' && onPushToSafari) {
      onPushToSafari(track)
    }
  }, [activeTab, currentTrack, extractedTracks, favorites, offlineTracks, onPushToSafari, playbackMode, playlist, remoteJamGuardRef, setQueue, showNotify])

  const handleTogglePlay = useCallback(() => {
    if (jamManager.state.active && !jamManager.state.isHost && jamManager.state.djMode === 'host_only' && !remoteJamGuardRef.current) {
      showNotify('Host Only DJ mode is active — ask the host to enable Open Party mode', 'info')
      return
    }
    if (!currentTrack && playlist?.tracks?.length > 0) {
      const firstTrack = playlist.tracks[0]
      currentTrackRef.current = firstTrack
      isPlayingRef.current = true
      setCurrentTrack(firstTrack)
      setCurrentTrackIdx(0)
      setIsPlaying(true)
      if (jamManager.state.active && !remoteJamGuardRef.current) {
        jamManager.broadcastPlayState(true, 0, firstTrack)
      }
      return
    }
    const next = !isPlayingRef.current
    isPlayingRef.current = next
    setIsPlaying(next)
    const curTime = window.UpBeatControls?.getCurrentTime?.() || 0
    if (!next) window.UpBeatControls?.forcePause?.(curTime)
    else window.UpBeatControls?.forcePlay?.()
    if (jamManager.state.active && !remoteJamGuardRef.current) {
      jamManager.broadcastPlayState(next, curTime, currentTrackRef.current)
    }
  }, [currentTrack, playlist, remoteJamGuardRef, showNotify])

  const handleNext = useCallback((fromRemote = false) => {
    if (jamManager.state.active && !jamManager.state.isHost && !fromRemote && !remoteJamGuardRef.current) {
      if (jamManager.state.djMode === 'host_only') {
        showNotify('Host Only DJ mode is active', 'info')
        return
      }
      jamManager.emitPlaybackControl('NEXT', {})
    }
    if (queue.length > 0) {
      autoplayTokenRef.current++
      autoplayBusyRef.current = false
      const nextTrack = queue[0]
      setQueue((prev) => prev.slice(1))
      currentTrackRef.current = nextTrack
      isPlayingRef.current = true
      setCurrentTrack(nextTrack)
      setIsPlaying(true)
      if (playbackMode === 'safari' && onPushToSafari) onPushToSafari(nextTrack)
      return
    }
    const list = getActiveTrackList()
    if (!list || list.length === 0) return

    let curIdx = typeof currentTrackIdx === 'number' ? currentTrackIdx : 0
    if (
      currentTrack &&
      (curIdx < 0 ||
        curIdx >= list.length ||
        (list[curIdx]?.video_id !== currentTrack.video_id && list[curIdx]?.title !== currentTrack.title))
    ) {
      const found = list.findIndex(
        (t) =>
          (t.video_id && currentTrack.video_id && t.video_id === currentTrack.video_id) ||
          (t.title === currentTrack.title && t.artist === currentTrack.artist)
      )
      if (found >= 0) curIdx = found
    }

    let nextIdx = curIdx + 1
    if (nextIdx >= list.length) {
      if (repeatModeRef.current !== 'all') {
        if (autoplayRef.current && currentTrack) {
          if (autoplayBusyRef.current) return
          autoplayBusyRef.current = true
          const reqToken = ++autoplayTokenRef.current
          const anchor = currentTrack
          const snapshotList = [...list]
          return (async () => {
            try {
              let related = []
              try {
                related = await Promise.race([
                  fetchRelatedCompanionTracks([anchor], 12),
                  new Promise((resolve) => setTimeout(() => resolve([]), 4500))
                ])
              } catch {}
              let fresh = (related || []).filter(
                (cand) =>
                  cand &&
                  (cand.video_id || cand.title) &&
                  !sameTrack(cand, anchor) &&
                  !snapshotList.some((existing) => sameTrack(existing, cand))
              )
              if (!fresh.length) {
                try {
                  const q = `${anchor.artist || ''} ${anchor.title || ''} radio mix`.trim()
                  if (q) {
                    const searchRes = await directSearchStandalone(q, 'songs')
                    const searchCandidates = searchRes?.tracks || searchRes?.song_results || []
                    fresh = searchCandidates.filter(
                      (cand) =>
                        cand &&
                        (cand.video_id || cand.title) &&
                        !sameTrack(cand, anchor) &&
                        !snapshotList.some((existing) => sameTrack(existing, cand))
                    )
                  }
                } catch {}
              }
              if (autoplayTokenRef.current !== reqToken || !autoplayRef.current) {
                return
              }
              if (fresh.length > 0) {
                const seenNew = new Set()
                const uniqueFresh = []
                for (const item of fresh) {
                  const key = item.video_id || `${item.title}::${item.artist || ''}`
                  if (seenNew.has(key)) continue
                  seenNew.add(key)
                  uniqueFresh.push(item)
                }
                const extendedList = [...snapshotList, ...uniqueFresh]
                activePlaybackContextRef.current = extendedList
                setActivePlaybackContext(extendedList)
                if (originalContextRef.current) {
                  const toAppendOrig = uniqueFresh.filter(
                    (nt) => !originalContextRef.current.some((et) => sameTrack(et, nt))
                  )
                  if (toAppendOrig.length) {
                    originalContextRef.current = [...originalContextRef.current, ...toAppendOrig]
                  }
                }
                setPlaylist?.((prev) => {
                  if (!prev || !Array.isArray(prev.tracks)) return prev
                  const toAppend = uniqueFresh.filter(
                    (nt) => !prev.tracks.some((et) => sameTrack(et, nt))
                  )
                  if (!toAppend.length) return prev
                  return { ...prev, tracks: [...prev.tracks, ...toAppend] }
                })
                const nextAutoTrack = uniqueFresh[0]
                currentTrackRef.current = nextAutoTrack
                isPlayingRef.current = true
                setCurrentTrack(nextAutoTrack)
                setCurrentTrackIdx(snapshotList.length)
                setIsPlaying(true)
                if (playbackMode === 'safari' && onPushToSafari) onPushToSafari(nextAutoTrack)
                return
              }
            } finally {
              if (autoplayTokenRef.current === reqToken) {
                autoplayBusyRef.current = false
              }
            }
            if (autoplayTokenRef.current === reqToken) {
              isPlayingRef.current = false
              setIsPlaying(false)
              try {
                window.UpBeatControls?.forcePause?.()
              } catch {}
            }
          })()
        }
        isPlayingRef.current = false
        setIsPlaying(false)
        try {
          window.UpBeatControls?.forcePause?.()
        } catch {}
        return
      }
      nextIdx = 0
    }
    autoplayTokenRef.current++
    autoplayBusyRef.current = false
    const nextTrack = list[nextIdx]
    if (!nextTrack) return
    currentTrackRef.current = nextTrack
    isPlayingRef.current = true
    setCurrentTrack(nextTrack)
    setCurrentTrackIdx(nextIdx)
    setIsPlaying(true)
    if (playbackMode === 'safari' && onPushToSafari) onPushToSafari(nextTrack)
  }, [currentTrack, currentTrackIdx, getActiveTrackList, onPushToSafari, playbackMode, queue, remoteJamGuardRef, setPlaylist, setQueue, showNotify])

  handleNextRef.current = handleNext

  const handlePrev = useCallback((fromRemote = false) => {
    if (jamManager.state.active && !jamManager.state.isHost && !fromRemote && !remoteJamGuardRef.current) {
      if (jamManager.state.djMode === 'host_only') {
        showNotify('Host Only DJ mode is active', 'info')
        return
      }
      jamManager.emitPlaybackControl('PREV', {})
    }
    const list = getActiveTrackList()
    if (!list || list.length === 0) return

    let curIdx = typeof currentTrackIdx === 'number' ? currentTrackIdx : 0
    if (
      currentTrack &&
      (curIdx < 0 ||
        curIdx >= list.length ||
        (list[curIdx]?.video_id !== currentTrack.video_id && list[curIdx]?.title !== currentTrack.title))
    ) {
      const found = list.findIndex(
        (t) =>
          (t.video_id && currentTrack.video_id && t.video_id === currentTrack.video_id) ||
          (t.title === currentTrack.title && t.artist === currentTrack.artist)
      )
      if (found >= 0) curIdx = found
    }

    const prevIdx = (curIdx - 1 + list.length) % list.length
    const prevTrack = list[prevIdx]
    if (!prevTrack) return
    autoplayTokenRef.current++
    autoplayBusyRef.current = false
    currentTrackRef.current = prevTrack
    isPlayingRef.current = true
    setCurrentTrack(prevTrack)
    setCurrentTrackIdx(prevIdx)
    setIsPlaying(true)
    if (playbackMode === 'safari' && onPushToSafari) onPushToSafari(prevTrack)
  }, [currentTrack, currentTrackIdx, getActiveTrackList, onPushToSafari, playbackMode, remoteJamGuardRef, showNotify])

  handlePrevRef.current = handlePrev

  const handlePlayNext = useCallback((track) => {
    if (!track) return
    setQueue((prev) => [track, ...prev.filter((t) => !sameTrack(t, track))])
    if (jamManager.state.active && !jamManager.state.isHost) jamManager.emitQueueAdd(track)
    showNotify(`"${track.title}" plays next`, 'info')
  }, [setQueue, showNotify])

  const handleAddToQueue = useCallback((track) => {
    if (!track) return
    setQueue((prev) => [...prev, track])
    if (jamManager.state.active && !jamManager.state.isHost) jamManager.emitQueueAdd(track)
    showNotify('Added to queue', 'info', {
      label: 'Undo',
      onClick: () => setQueue((q) => { const i = q.lastIndexOf(track); return i >= 0 ? q.filter((_, j) => j !== i) : q })
    })
  }, [setQueue, showNotify])

  const handleRemoveFromQueue = useCallback((idx) => {
    setQueue((prev) => prev.filter((_, i) => i !== idx))
  }, [setQueue])

  const reorderQueue = useCallback((fromIdx, toIdx) => {
    setQueue((prev) => {
      if (!Array.isArray(prev) || prev.length < 2) return prev
      const from = Number(fromIdx)
      const to = Number(toIdx)
      if (!Number.isInteger(from) || !Number.isInteger(to)) return prev
      if (from < 0 || from >= prev.length || to < 0 || to >= prev.length || from === to) {
        return prev
      }
      const next = [...prev]
      const [moved] = next.splice(from, 1)
      next.splice(to, 0, moved)
      return next
    })
  }, [setQueue])

  const handleClearQueue = useCallback(() => {
    setQueue([])
    showNotify('Playback queue cleared', 'info')
  }, [setQueue, showNotify])

  const handleToggleShuffle = useCallback((forcedState) => {
    const nextState = typeof forcedState === 'boolean' ? forcedState : !isShuffleRef.current
    if (typeof forcedState === 'boolean' && nextState === isShuffleRef.current) return
    isShuffleRef.current = nextState
    setIsShuffle(nextState)

    const curQueue = queueRef.current || []
    const curCtx = activePlaybackContextRef.current
    const curTrack = currentTrackRef.current

    if (nextState) {
      originalQueueRef.current = [...curQueue]
      originalContextRef.current = curCtx ? [...curCtx] : null
      if (curQueue.length > 0) setQueue(fisherYatesShuffle(curQueue))
      if (curCtx && curCtx.length > 1) {
        const remaining = curCtx.filter((t) => !sameTrack(t, curTrack))
        const shuffled = fisherYatesShuffle(remaining)
        setActivePlaybackContext(curTrack ? [curTrack, ...shuffled] : shuffled)
        setCurrentTrackIdx(0)
      }
      showNotify('Shuffle on', 'info')
    } else {
      if (originalQueueRef.current !== null) {
        const origQ = originalQueueRef.current
        const pool = curQueue.map((item, idx) => ({ item, idx, used: false }))
        const restored = []
        let firstMatchedIdx = Infinity
        for (const origTrack of origQ) {
          const match = pool.find((p) => !p.used && (p.item === origTrack || sameTrack(p.item, origTrack)))
          if (match) {
            match.used = true
            restored.push(match.item)
            if (match.idx < firstMatchedIdx) firstMatchedIdx = match.idx
          }
        }
        const frontAdded = pool.filter((p) => !p.used && p.idx < firstMatchedIdx).map((p) => p.item)
        const backAdded = pool.filter((p) => !p.used && p.idx >= firstMatchedIdx).map((p) => p.item)
        setQueue([...frontAdded, ...restored, ...backAdded])
        originalQueueRef.current = null
      }
      if (originalContextRef.current) {
        const origCtx = originalContextRef.current
        setActivePlaybackContext(origCtx)
        if (curTrack) {
          const idx = origCtx.findIndex((t) => sameTrack(t, curTrack))
          if (idx >= 0) setCurrentTrackIdx(idx)
        }
        originalContextRef.current = null
      }
      showNotify('Shuffle off', 'info')
    }
  }, [setQueue, showNotify])

  const handleShufflePlayAll = useCallback((customTracks) => {
    const target = customTracks || playlist?.tracks || []
    if (!target || target.length === 0) return
    autoplayTokenRef.current++
    autoplayBusyRef.current = false
    const shuffled = fisherYatesShuffle(target)
    originalContextRef.current = [...target]
    setActivePlaybackContext(shuffled)
    currentTrackRef.current = shuffled[0]
    isPlayingRef.current = true
    isShuffleRef.current = true
    setCurrentTrack(shuffled[0])
    setCurrentTrackIdx(0)
    setQueue(shuffled.slice(1))
    setIsShuffle(true)
    setIsPlaying(true)
    if (playbackMode === 'safari' && onPushToSafari) onPushToSafari(shuffled[0])
  }, [onPushToSafari, playbackMode, playlist, setQueue])

  const playList = useCallback((tracks, { shuffle = false, from = null } = {}) => {
    const list = (tracks || []).filter(Boolean)
    if (!list.length) return
    autoplayTokenRef.current++
    autoplayBusyRef.current = false
    if (shuffle) {
      if (jamManager.state.active && !jamManager.state.isHost && jamManager.state.djMode === 'host_only' && !remoteJamGuardRef.current) {
        jamManager.emitQueueAdd(list[0])
        setQueue((prev) => [...prev, list[0]])
        showNotify(`Host Only DJ mode: Added "${list[0].title}" to shared Jam queue`, 'info')
        return
      }
      const shuffled = fisherYatesShuffle(list)
      originalContextRef.current = [...list]
      setActivePlaybackContext(shuffled)
      isShuffleRef.current = true
      currentTrackRef.current = shuffled[0]
      isPlayingRef.current = true
      setIsShuffle(true)
      setCurrentTrack(shuffled[0])
      setCurrentTrackIdx(0)
      setIsPlaying(true)
      if (jamManager.state.active && !jamManager.state.isHost && !remoteJamGuardRef.current) {
        jamManager.emitPlaybackControl('SELECT_TRACK', { track: shuffled[0], currentTime: 0 })
      }
      if (playbackMode === 'safari' && onPushToSafari) onPushToSafari(shuffled[0])
    } else {
      isShuffleRef.current = false
      setIsShuffle(false)
      originalContextRef.current = null
      if (sameTrack(currentTrack, list[0])) {
        setActivePlaybackContext(list)
        setCurrentTrackIdx(0)
        isPlayingRef.current = true
        setIsPlaying(true)
      } else {
        handlePlayTrack(list[0], 0, list)
      }
    }
    setPlayingFrom?.(from)
  }, [currentTrack, handlePlayTrack, onPushToSafari, playbackMode, remoteJamGuardRef, setPlayingFrom, setQueue, showNotify])

  const handleUserSeek = useCallback((targetSec) => {
    if (!jamManager.state.active || remoteJamGuardRef.current) return
    if (jamManager.state.isHost) {
      jamManager.broadcastHostSync({ currentTime: targetSec })
    } else if (jamManager.state.djMode !== 'host_only') {
      jamManager.emitPlaybackControl('SEEK', { currentTime: targetSec })
    }
  }, [remoteJamGuardRef])

  const handleTrackResolved = useCallback((track, resolvedData) => {
    if (!track || !resolvedData) return
    const badDurs = new Set(['3:42', '3:30', '--:--', '3:00', '8:29', '8:08'])
    let resolvedDurText = ''
    if (resolvedData.duration && resolvedData.duration > 0) {
      resolvedDurText = formatDurationSeconds(resolvedData.duration)
    } else if (resolvedData.duration_text && !badDurs.has(resolvedData.duration_text)) {
      resolvedDurText = resolvedData.duration_text
    }

    const applyResolvedTrack = (entry) => {
      const isMatch =
        entry.video_id && track.video_id
          ? entry.video_id === track.video_id || Boolean(resolvedData.replace_video_id && entry.video_id === resolvedData.video_id)
          : (!entry.video_id && entry.title === track.title && entry.artist === track.artist) ||
            Boolean(entry.video_id && !track.video_id && (entry.video_id === resolvedData.video_id || (entry.title === track.title && entry.artist === track.artist)))
      if (!isMatch) return entry
      const finalDur = resolvedDurText || (badDurs.has(entry.duration_text) ? '' : entry.duration_text)
      const newVid =
        !entry.video_id || resolvedData.replace_video_id
          ? (resolvedData.video_id || entry.video_id)
          : entry.video_id
      if (entry.video_id === newVid && entry.duration_text === finalDur && (entry.thumbnail || !resolvedData.thumbnail)) {
        return entry
      }
      return {
        ...entry,
        video_id: newVid,
        fallback_ids: resolvedData.fallback_ids?.length ? resolvedData.fallback_ids : entry.fallback_ids,
        thumbnail: resolvedData.thumbnail || entry.thumbnail,
        duration_text: finalDur
      }
    }

    setPlaylist((prev) => {
      if (!prev || !prev.tracks) return prev
      let changed = false
      const nextTracks = prev.tracks.map((t) => {
        const next = applyResolvedTrack(t)
        if (next !== t) changed = true
        return next
      })
      return changed ? { ...prev, tracks: nextTracks } : prev
    })

    setCurrentTrack((cur) => (cur ? applyResolvedTrack(cur) : cur))
  }, [setPlaylist])

  const upNext = useMemo(() => {
    const ctx = activePlaybackContext || []
    const idx = ctx.findIndex((t) => sameTrack(t, currentTrack))
    const rest = idx >= 0 ? ctx.slice(idx + 1) : []
    const wrapped = repeatMode === 'all' && idx > 0 ? ctx.slice(0, idx) : []
    return [...queue, ...rest, ...wrapped].slice(0, 60)
  }, [activePlaybackContext, currentTrack, queue, repeatMode])

  const cycleRepeatMode = useCallback(() => {
    const prev = repeatModeRef.current
    const next = prev === 'off' ? 'all' : prev === 'all' ? 'one' : 'off'
    setRepeatMode(next)
    showNotify(
      next === 'one' ? 'Looping current song' : next === 'all' ? 'Repeat all' : 'Repeat off',
      'info'
    )
  }, [setRepeatMode, showNotify])

  const toggleLoopSong = useCallback((targetTrack = null) => {
    if (targetTrack && !sameTrack(targetTrack, currentTrackRef.current)) {
      const baseList = activePlaybackContext && activePlaybackContext.length
        ? [targetTrack, ...activePlaybackContext.filter((t) => !sameTrack(t, targetTrack))]
        : [targetTrack]
      handlePlayTrack(targetTrack, 0, baseList)
      setRepeatMode('one')
      showNotify(`Looping "${targetTrack.title}"`, 'info')
      return
    }
    const next = repeatModeRef.current === 'one' ? 'off' : 'one'
    setRepeatMode(next)
    const label = currentTrackRef.current?.title
    showNotify(next === 'one' ? `Looping "${label || 'current song'}"` : 'Song loop off', 'info')
  }, [activePlaybackContext, handlePlayTrack, setRepeatMode, showNotify])

  return {
    currentTrack,
    setCurrentTrack,
    currentTrackIdx,
    setCurrentTrackIdx,
    isPlaying,
    setIsPlaying,
    playbackMode,
    setPlaybackMode,
    activePlaybackContext,
    setActivePlaybackContext,
    isShuffle,
    setIsShuffle,
    repeatMode,
    setRepeatMode,
    repeatModeRef,
    crossfadeSec,
    setCrossfadeSec,
    autoplay,
    autoplayRef,
    setAutoplay,
    toggleAutoplay,
    currentTrackRef,
    isPlayingRef,
    queueRef,
    handleNextRef,
    handlePrevRef,
    upNext,
    isTrackFavorite,
    handleToggleFavorite,
    handlePlayTrack,
    handleTogglePlay,
    getActiveTrackList,
    handleNext,
    handlePlayNext,
    handleAddToQueue,
    handleRemoveFromQueue,
    reorderQueue,
    handleClearQueue,
    handleToggleShuffle,
    cycleRepeatMode,
    toggleLoopSong,
    handleShufflePlayAll,
    handlePrev,
    handleUserSeek,
    handleTrackResolved,
    playList
  }
}
