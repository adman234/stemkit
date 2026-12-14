import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AppSettings, ChordData, LyricsData, NoteData, Song, SongKey, StemId, StemPanMap } from '../../../shared/types'
import { DEFAULT_STEMS } from '../../../shared/types'
import { decodeStem, engine, decodePayload, type BufferMap } from '../lib/engine'
import { buildStemMeta } from '../lib/stems'
import { fmtTime } from '../lib/format'
import { SongThumb } from '../lib/thumbs'
import { YouTubeHost, type YTState } from '../lib/youtube'
import { LocalVideoHost, type VideoHost } from '../lib/video'
import { StemLane } from './StemLane'
import { ChordTimeline } from './ChordTimeline'
import { NoteRoll } from './NoteRoll'
import { LyricsPanel } from './LyricsPanel'
import { StageView } from './StageView'
import { Transport, type PresetId } from './Transport'
import { useWakeLock } from '../lib/wakeLock'
import { useMediaQuery } from '../lib/media'
import { isAudible, toggleAudible as flipAudible } from '../lib/mix'
import { DownloadIcon, ExternalIcon, GuitarIcon, MicIcon, MoreIcon } from './Icons'
import { Sheet } from './Sheet'
import { tuningsFor } from '../lib/tab'
import {
  DEFAULT_NOTE_MODEL,
  DRUM_KIT,
  NOTE_MODELS,
  TRANSCRIBABLE,
  splitLabel,
  type NoteModelId
} from '../../../shared/engines'
import { transposeKey } from '../../../shared/keys'
import { shiftedTitle, transposeChordLabel, transposeChords, transposeNotes } from '../../../shared/transpose'
import { ExportDialog } from './ExportDialog'
import { exportMixed, exportOriginal, exportSeparate, type OnProgress } from '../lib/exporter'
import { MIX_ID, initialSelection, type ExportMode } from '../../../shared/export-rules'

// number keys 1-9 then 0 mute the lane shown in that position, top to bottom
const STEM_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0']

type BufferCacheMap = BufferMap

// the buttons under the song's details
const ACTION =
  'tap no-drag glass rounded-xl px-4 py-2.5 text-[13px] font-medium text-white/70 hover:text-white hover:bg-white/10 transition-colors flex items-center gap-2'

// a row in the phone's song menu
const MENU_ITEM =
  'no-drag w-full min-h-12 px-3 rounded-xl flex items-center gap-3 text-left text-[14px] font-medium text-white/80 hover:bg-white/[0.06] active:bg-white/10 disabled:opacity-40 transition-colors'

// where the lyrics came from and how closely they follow the singing, for the
// small badge in the lyrics header
function lyricsSourceLabel(data: LyricsData): string {
  const source = data.source === 'lrclib' ? 'LRCLIB' : data.source
  const timing = data.aligned ? 'word-timed' : data.synced ? 'line-timed' : 'untimed'
  return source ? `${source} · ${timing}` : timing
}

// which note model the roll shows and transcribes with, kept across songs
const NOTE_MODEL_KEY = 'stemkit.notes.model'
function loadNoteModel(): NoteModelId {
  try {
    const v = localStorage.getItem(NOTE_MODEL_KEY)
    return NOTE_MODELS.some((m) => m.id === v) ? (v as NoteModelId) : DEFAULT_NOTE_MODEL
  } catch {
    return DEFAULT_NOTE_MODEL
  }
}

type Progress = (done: number, total: number, note?: string) => void

const bufferCache = new Map<string, Promise<BufferCacheMap>>()

/* Fetch and decode the stems a few at a time. Decoding is the slow part on a
   phone, and run side by side the stems spread across its cores: six stems
   took 1.9s together on an Android phone's Chrome against about 0.7s each one
   after another. A cap stays because every stem in flight holds its encoded
   and decoded copies at once, which a song split into a dozen parts would
   otherwise multiply. */
async function loadBuffers(song: Song, onProgress: Progress): Promise<BufferCacheMap> {
  const stems = song.stems?.length ? song.stems : DEFAULT_STEMS
  const fetchStem = window.stemkit.getStemBuffer
  if (!fetchStem) {
    // the desktop app hands over every stem in one go
    return decodePayload(await window.stemkit.getBuffers(song.videoId), onProgress)
  }
  /* What a browser says it can decode and what it manages are not always the
     same thing, so each format is tried in turn and the first one that
     actually produces audio wins. The last of them is the WAV, which the app
     decodes itself and so cannot be refused. */
  const formats = window.stemkit.stemFormats?.() ?? ['wav']
  const out: BufferCacheMap = {}
  const failed: string[] = []
  let bytes = 0
  let done = 0
  const used = new Set<string>()
  const started = performance.now()
  // the first stems can wait on the server making its playback copies, which
  // happens once per song: say so rather than looking stuck
  const slow = setTimeout(() => {
    if (done === 0) onProgress(0, stems.length, 'the server is preparing this song for playback')
  }, 3000)

  const loadOne = async (stem: string): Promise<void> => {
    const tried: string[] = []
    for (const format of formats) {
      let loadedStem
      // decoding detaches the bytes, so their size is counted first
      let size = 0
      try {
        loadedStem = await fetchStem(song.videoId, stem, format)
        size = loadedStem.bytes.byteLength
        out[stem as StemId] = await decodeStem(loadedStem.bytes.buffer as ArrayBuffer)
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err)
        tried.push(`${format}: ${why}`)
        if (loadedStem) console.warn(`[stemkit] ${stem} would not decode as ${format} (${why})`)
        continue
      }
      bytes += size
      used.add(format)
      break
    }
    // a stem no format could play is worth naming; the rest still play
    if (!out[stem as StemId]) failed.push(`${stem} (${tried.join(', ')})`)
    done++
    const seconds = (performance.now() - started) / 1000
    const formatsUsed = [...used].join('+')
    const summary = `${(bytes / 1048576).toFixed(0)} MB in ${seconds.toFixed(1)}s · ${formatsUsed || 'nothing'}${
      used.has('wav') ? ' · full quality audio, which is slower to load' : ''
    }`
    onProgress(done, stems.length, failed.length ? `${summary} · ${failed.length} failed` : summary)
  }

  const lanes = Math.max(2, Math.min(6, (navigator.hardwareConcurrency || 4) - 1))
  let next = 0
  try {
    await Promise.all(
      Array.from({ length: Math.min(lanes, stems.length) }, async () => {
        while (next < stems.length) await loadOne(stems[next++])
      })
    )
  } finally {
    clearTimeout(slow)
  }
  if (failed.length && !Object.keys(out).length) throw new Error(failed.join(' · '))
  if (failed.length) onProgress(stems.length, stems.length, `could not play ${failed.join(' · ')}`)
  // stems finish in any order; hand them back in the song's own
  const ordered: BufferCacheMap = {}
  for (const stem of stems) if (out[stem as StemId]) ordered[stem as StemId] = out[stem as StemId]
  return ordered
}

// one decoded song is a few hundred MB of Float32 PCM sitting in the renderer,
// so this is a small LRU rather than an accumulating one: it keeps a jump back
// to the previous song free without holding a copy of everything ever opened
const CACHE_LIMIT = 2

function getDecoded(song: Song, onProgress: Progress): Promise<BufferCacheMap> {
  const videoId = song.videoId
  const cached = bufferCache.get(videoId)
  if (cached) {
    // re-insert so the entry is last again (Map iterates in insertion order)
    bufferCache.delete(videoId)
    bufferCache.set(videoId, cached)
    return cached
  }
  const entry = loadBuffers(song, onProgress).catch((err) => {
    bufferCache.delete(videoId)
    throw err
  })
  bufferCache.set(videoId, entry)
  while (bufferCache.size > CACHE_LIMIT) {
    const oldest = bufferCache.keys().next()
    if (oldest.done) break
    bufferCache.delete(oldest.value)
  }
  return entry
}

/* A split peaks at several GB in the engine process, so whatever is left over
   from browsing has to go when one starts — otherwise the song you last played
   is what gets the next separation killed. */
export function releaseBufferCache(): void {
  bufferCache.clear()
  engine.release()
}

interface Props {
  song: Song
  settings?: AppSettings
}

export function Player({ song, settings }: Props): React.ReactElement {
  const containerRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<VideoHost | null>(null)
  const posRef = useRef(0)
  const playingRef = useRef(false)

  const [ytReady, setYtReady] = useState(false)
  const [decoding, setDecoding] = useState(true)
  const [decodeError, setDecodeError] = useState<string | null>(null)
  const [loaded, setLoaded] = useState<{ done: number; total: number; note?: string } | null>(null)
  const [reloads, setReloads] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [duration, setDuration] = useState(song.duration || 0)
  const [bump, setBump] = useState(0)
  const [buffers, setBuffers] = useState<BufferMap>({})
  const [videoPct, setVideoPct] = useState<number | null>(null)
  const [videoError, setVideoError] = useState<string | null>(null)
  const [videoStuck, setVideoStuck] = useState(false)
  const [chords, setChords] = useState<ChordData | null>(null)
  const [chordsBusy, setChordsBusy] = useState(false)
  const [chordsError, setChordsError] = useState<string | null>(null)
  // the stem shown in the note roll, which model reads it, and the result
  const [noteStem, setNoteStem] = useState<StemId | null>(null)
  const [noteModel, setNoteModel] = useState<NoteModelId>(loadNoteModel)
  const [notes, setNotes] = useState<NoteData | null>(null)
  // busy and reload are keyed by `${stem}:${model}`
  const [notesBusy, setNotesBusy] = useState<Set<string>>(new Set())
  const [notesLoading, setNotesLoading] = useState(false)
  const [notesReload, setNotesReload] = useState(0)
  const [notesError, setNotesError] = useState<string | null>(null)

  // lyrics found online and timed to the singing
  const [lyrics, setLyrics] = useState<LyricsData | null>(null)
  const [lyricsBusy, setLyricsBusy] = useState(false)
  const [lyricsError, setLyricsError] = useState<string | null>(null)
  const [lyricsNotFound, setLyricsNotFound] = useState(false)
  const [lyricsForm, setLyricsForm] = useState<{ artist: string; track: string } | null>(null)

  const [vols, setVols] = useState<Partial<Record<StemId, number>>>({})
  const [pans, setPans] = useState<StemPanMap>({})
  const [panError, setPanError] = useState<string | null>(null)
  const pansRef = useRef<StemPanMap>({})
  const panSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingPan = useRef<{ videoId: string; pans: StemPanMap } | null>(null)
  const panGeneration = useRef(0)
  const panRevision = useRef(0)
  const [mutes, setMutes] = useState<Set<StemId>>(new Set())
  const [solos, setSolos] = useState<Set<StemId>>(new Set())
  const [master, setMaster] = useState(0.9)
  // the speaker button silences everything without losing the level it had
  const [masterMuted, setMasterMuted] = useState(false)
  const lastMaster = useRef(0.9)
  const [songKey, setSongKey] = useState<SongKey | undefined>(song.key)
  const songIdRef = useRef(song.videoId)
  songIdRef.current = song.videoId
  const [semitones, setSemitones] = useState(0)
  const [pitchError, setPitchError] = useState<string | null>(null)
  const [preset, setPreset] = useState<PresetId | 'custom'>('all')
  const [exportOpen, setExportOpen] = useState(false)
  // the phone's song menu: export, video, YouTube and the rest
  const [menuOpen, setMenuOpen] = useState(false)
  const closeMenu = useCallback(() => setMenuOpen(false), [])
  // the dialog closes on success, so the result is reported here
  const [exportNotice, setExportNotice] = useState<{ text: string; path: string } | null>(null)

  const stemMeta = useMemo(() => buildStemMeta(Object.keys(buffers) as StemId[]), [buffers])

  // a phone dims and locks mid song unless told to stay awake
  useWakeLock(playing)

  // a touch device held sideways gets the stage view; "Full view" turns it off
  // until the phone is turned upright and sideways again
  const landscapePhone = useMediaQuery('(orientation: landscape) and (max-height: 500px) and (pointer: coarse)')
  const [stageOff, setStageOff] = useState(false)
  useEffect(() => {
    if (!landscapePhone) setStageOff(false)
  }, [landscapePhone])
  const stage = landscapePhone && !stageOff
  // below the md breakpoint the transport docks to the bottom of the screen
  const narrow = useMediaQuery('(max-width: 767px)')

  // local files have no video: the cover slot shows a placeholder instead
  const isLocal = song.source === 'local'
  const youtubeUrl = isLocal ? null : `https://www.youtube.com/watch?v=${song.videoId}`
  // split with Thumbnail picked and no video fetched since: the cover image
  // stands in, rather than streaming the video from YouTube
  const thumbnailOnly = isLocal || (song.options?.picture === 'thumbnail' && !song.video)
  const addedLabel = new Date(song.addedAt).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  })

  useEffect(() => {
    const generation = ++panGeneration.current
    setPans({})
    pansRef.current = {}
    setPanError(null)
    posRef.current = 0
    setPlaying(false)
    playingRef.current = false
    setYtReady(false)
    setVideoPct(null)
    setVideoError(null)
    setDecodeError(null)
    setBuffers({})
    setDuration(song.duration || 0)
    setVols({})
    setMutes(new Set())
    setSolos(new Set())
    setPreset('all')
    setExportOpen(false)
    setExportNotice(null)
    engine.stopAll()
    // the engine applies pitch lazily, so the UI keeps its own value
    setSemitones(0)
    setPitchError(null)
    void engine.setPitch(0)

    let cancelled = false
    window.stemkit
      .getPitch(song.videoId)
      .catch(() => 0)
      .then((n) => {
        if (cancelled) return
        setSemitones(n)
        return engine.setPitch(n).then(() => {
          if (!cancelled) setPitchError(engine.pitchError)
        })
      })
      .catch(() => {})
    setSongKey(song.key)
    // the songs list is not reloaded after detection or an override, so
    // song.key can be stale: detectKey returns the stored key cheaply and
    // only detects when none exists
    const hadKey = song.key !== undefined
    window.stemkit
      .detectKey(song.videoId)
      .then((k) => {
        if (!cancelled) setSongKey(k)
      })
      .catch(() => {
        // detection is best-effort: show '?' rather than analysing forever,
        // but keep a key we already had
        if (!cancelled && !hadKey) setSongKey({ detected: null })
      })
    const flushPan = (): void => {
      if (panSaveTimer.current !== null) clearTimeout(panSaveTimer.current)
      panSaveTimer.current = null
      const pending = pendingPan.current
      pendingPan.current = null
      if (pending) void window.stemkit.setStemPan(pending.videoId, pending.pans).catch(() => {})
    }
    window.addEventListener('beforeunload', flushPan)
    setDecoding(true)
    setLoaded(null)
    Promise.all([
      getDecoded(song, (done, total, note) => {
        if (!cancelled) setLoaded((prev) => ({ done, total, note: note === undefined ? prev?.note : note || undefined }))
      }),
      window.stemkit.getStemPan(song.videoId).catch(() => {
        if (!cancelled) setPanError('Could not load saved pan settings. Using center.')
        return {} as StemPanMap
      })
    ])
      .then(([decoded, savedPan]) => {
        if (cancelled) return
        const initialPans = Object.fromEntries(Object.keys(decoded).map((id) => {
          const value = savedPan[id as StemId]
          return [id, typeof value === 'number' && Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0]
        })) as StemPanMap
        pansRef.current = initialPans
        setPans(initialPans)
        setBuffers(decoded)
        engine.setBuffers(decoded)
        setVols(Object.fromEntries(Object.keys(decoded).map((id) => [id, 1])))
        const d = engine.trackDuration()
        if (d > 0) setDuration(d)
        setDecoding(false)
      })
      .catch((err) => {
        if (cancelled) return
        setDecoding(false)
        setDecodeError(err instanceof Error ? err.message : String(err))
      })

    return () => {
      cancelled = true
      if (panGeneration.current === generation) ++panGeneration.current
      window.removeEventListener('beforeunload', flushPan)
      flushPan()
      engine.stopAll()
      hostRef.current?.destroy()
      hostRef.current = null
    }
  }, [song.videoId, reloads])

  useEffect(() => {
    if (thumbnailOnly) {
      hostRef.current?.destroy()
      hostRef.current = null
      return
    }
    if (decoding || decodeError) return
    const wantsLocal = !!song.video
    if (hostRef.current) {
      // already running the right source
      if (hostRef.current instanceof LocalVideoHost === wantsLocal) return
      hostRef.current.destroy()
      hostRef.current = null
      setYtReady(false)
    }
    let disposed = false
    const container = containerRef.current
    if (!container) return

    const host: VideoHost = wantsLocal ? new LocalVideoHost() : new YouTubeHost()
    hostRef.current = host
    setVideoStuck(false)
    void host
      .mount(container, song.videoId, (state: YTState) => {
        if (disposed || !engine.hasBuffers()) return
        if (state === 'playing' && !playingRef.current) host.pause()
      })
      .then(() => {
        if (disposed) return
        setYtReady(true)
        // the source can change mid-song (the video finished downloading):
        // pick the picture up where the stems already are
        if (playingRef.current) {
          host.seek(posRef.current)
          host.play()
        }
      })

    return () => {
      disposed = true
    }
  }, [song.videoId, song.video, decoding, decodeError, thumbnailOnly])

  useEffect(() => {
    setChords(null)
    setChordsError(null)
    if (!song.chords || !window.stemkit.getChords) return
    let alive = true
    void window.stemkit.getChords(song.videoId).then((data) => {
      if (alive) setChords(data)
    })
    return () => {
      alive = false
    }
  }, [song.videoId, song.chords])

  /* Stems that can be turned into notes, the likeliest home of a guitar
     part first: the guitar stem, or "other" on a four stem split */
  const noteStems = useMemo(
    () =>
      (['guitar', 'other', 'piano', 'bass', 'vocals'] as StemId[]).filter(
        (s) => TRANSCRIBABLE.includes(s) && (song.stems ?? DEFAULT_STEMS).includes(s)
      ),
    [song.stems]
  )
  const notesDone = song.notes ?? []
  const shownNoteStem = noteStem ?? noteStems.find((s) => notesDone.includes(s)) ?? null
  // nothing transcribed yet: the first stem worth it gets a button by the exports
  const offerTranscribe = notesDone.length === 0 && !shownNoteStem && noteStems.length > 0 && !!window.stemkit.transcribe

  useEffect(() => {
    setNoteStem(null)
    setNotesBusy(new Set())
    setNotesError(null)
  }, [song.videoId])

  useEffect(() => {
    setNotes(null)
    if (!shownNoteStem || !window.stemkit.getNotes) return
    let alive = true
    setNotesLoading(true)
    void window.stemkit.getNotes(song.videoId, shownNoteStem, noteModel).then((data) => {
      if (!alive) return
      setNotes(data)
      setNotesLoading(false)
    })
    return () => {
      alive = false
    }
  }, [song.videoId, shownNoteStem, noteModel, notesReload])

  useEffect(() => {
    if (!window.stemkit.onNotesEvent) return
    return window.stemkit.onNotesEvent((ev) => {
      if (ev.videoId !== song.videoId) return
      const key = `${ev.stem}:${ev.model ?? DEFAULT_NOTE_MODEL}`
      setNotesBusy((prev) => {
        const next = new Set(prev)
        if (ev.running) next.add(key)
        else next.delete(key)
        return next
      })
      if (ev.error) setNotesError(ev.error)
      else if (ev.running) setNotesError(null)
      // reload the roll when the model it is showing finishes
      else if (ev.ready && ev.stem === shownNoteStem && (ev.model ?? DEFAULT_NOTE_MODEL) === noteModel) {
        setNotesReload((n) => n + 1)
      }
    })
  }, [song.videoId, shownNoteStem, noteModel])

  const startTranscribe = (stem: StemId, model: NoteModelId = noteModel): void => {
    setNoteStem(stem)
    setNoteModel(model)
    setNotesError(null)
    setNotesBusy((prev) => new Set(prev).add(`${stem}:${model}`))
    void window.stemkit.transcribe?.(song.videoId, stem, model)
  }

  const chooseNoteModel = (model: NoteModelId): void => {
    setNoteModel(model)
    try {
      localStorage.setItem(NOTE_MODEL_KEY, model)
    } catch {}
  }

  // lyrics only make sense with a vocals stem to sing over
  const canLyrics = (song.stems ?? DEFAULT_STEMS).includes('vocals') && !!window.stemkit.getLyrics

  useEffect(() => {
    setLyrics(null)
    setLyricsNotFound(false)
    setLyricsError(null)
    setLyricsForm(null)
    if (!song.lyrics || !window.stemkit.getLyrics) return
    let alive = true
    void window.stemkit.getLyrics(song.videoId).then((data) => {
      if (alive) setLyrics(data)
    })
    return () => {
      alive = false
    }
  }, [song.videoId, song.lyrics])

  useEffect(() => {
    if (!window.stemkit.onLyricsEvent) return
    return window.stemkit.onLyricsEvent((ev) => {
      if (ev.videoId !== song.videoId) return
      if (ev.error) {
        setLyricsBusy(false)
        setLyricsError(ev.error)
      } else if (ev.notFound) {
        setLyricsBusy(false)
        setLyricsNotFound(true)
      } else if (ev.ready) {
        setLyricsBusy(false)
        setLyricsError(null)
        setLyricsNotFound(false)
        void window.stemkit.getLyrics?.(song.videoId).then(setLyrics)
      } else if (ev.running) {
        setLyricsBusy(true)
        setLyricsError(null)
        setLyricsNotFound(false)
      }
    })
  }, [song.videoId])

  const findLyrics = (hint?: { artist?: string; track?: string }): void => {
    setLyricsBusy(true)
    setLyricsError(null)
    setLyricsNotFound(false)
    void window.stemkit.findLyrics?.(song.videoId, hint)
  }

  useEffect(() => {
    if (!window.stemkit.onChordsEvent) return
    return window.stemkit.onChordsEvent((ev) => {
      if (ev.videoId !== song.videoId) return
      if (ev.error) {
        setChordsError(ev.error)
        setChordsBusy(false)
      } else if (ev.ready) {
        setChordsBusy(false)
        setChordsError(null)
        void window.stemkit.getChords?.(song.videoId).then(setChords)
      } else if (ev.running) {
        setChordsBusy(true)
        setChordsError(null)
      }
    })
  }, [song.videoId])

  useEffect(() => {
    if (!window.stemkit.onVideoEvent) return
    return window.stemkit.onVideoEvent((ev) => {
      if (ev.videoId !== song.videoId) return
      if (ev.error) {
        setVideoError(ev.error)
        setVideoPct(null)
      } else if (ev.ready) {
        setVideoPct(null)
        setVideoError(null)
      } else if (typeof ev.pct === 'number') {
        setVideoPct(ev.pct)
        setVideoError(null)
      }
    })
  }, [song.videoId])

  useEffect(() => {
    engine.applyMix(vols, mutes, solos, masterMuted ? 0 : master, pans)
  }, [vols, mutes, solos, master, masterMuted, pans])

  // moving the slider sets the level and always unmutes
  const changeMaster = (v: number): void => {
    setMaster(v)
    if (v > 0) {
      lastMaster.current = v
      setMasterMuted(false)
    }
  }

  // one tap mutes, the next gives back the level from before; a slider
  // dragged all the way down counts as muted and comes back to its last level
  const toggleMasterMute = (): void => {
    if (masterMuted) setMasterMuted(false)
    else if (master === 0) setMaster(lastMaster.current > 0 ? lastMaster.current : 0.9)
    else {
      lastMaster.current = master
      setMasterMuted(true)
    }
  }

  const changePan = (id: StemId, value: number): void => {
    const next = { ...pansRef.current, [id]: value }
    pansRef.current = next
    setPans(next)
    const generation = panGeneration.current
    const revision = ++panRevision.current
    pendingPan.current = { videoId: song.videoId, pans: next }
    if (panSaveTimer.current !== null) clearTimeout(panSaveTimer.current)
    panSaveTimer.current = setTimeout(() => {
      panSaveTimer.current = null
      const pending = pendingPan.current
      pendingPan.current = null
      if (!pending) return
      void window.stemkit.setStemPan(pending.videoId, pending.pans).then(() => {
        if (generation === panGeneration.current && revision === panRevision.current) setPanError(null)
      }).catch(() => {
        if (generation === panGeneration.current && revision === panRevision.current) {
          setPanError('Could not save pan settings. Your live pan is still applied.')
        }
      })
    }, 250)
  }

  useEffect(() => {
    if (!playing) return
    let raf = 0
    const tick = (): void => {
      posRef.current = engine.expected()

      const dur = engine.trackDuration()
      if (dur > 0 && posRef.current >= dur - 0.03) {
        posRef.current = dur
        engine.stopAll()
        playingRef.current = false
        setPlaying(false)
        hostRef.current?.pause()
        setBump((n) => n + 1)
        return
      }

      hostRef.current?.sync(posRef.current, playingRef.current)
    }
    const loop = (): void => {
      tick()
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    const backup = setInterval(tick, 400)
    return () => {
      cancelAnimationFrame(raf)
      clearInterval(backup)
    }
  }, [playing])

  useEffect(() => {
    const id = setInterval(() => {
      const host = hostRef.current
      const d = host?.duration() ?? 0
      if (d > 0) {
        setDuration((prev) => (Math.abs(prev - d) > 0.5 ? d : prev))
      }
      setVideoStuck(host instanceof YouTubeHost && host.desynced())
    }, 600)
    return () => clearInterval(id)
  }, [])

  const togglePlay = useCallback((): void => {
    if (decoding || decodeError) return
    if (playingRef.current) {
      playingRef.current = false
      engine.setPlaying(false, posRef.current)
      hostRef.current?.pause()
      setPlaying(false)
    } else {
      playingRef.current = true
      engine.resume()
      engine.setPlaying(true, posRef.current)
      hostRef.current?.play()
      setPlaying(true)
    }
  }, [decoding, decodeError])

  /* A phone that switches to another app should stop, not carry on playing
     into whatever comes next. A desktop tab in the background is a different
     thing: people leave music running there on purpose. */
  useEffect(() => {
    if (settings?.pauseWhenHidden === false) return
    if (!window.matchMedia('(pointer: coarse)').matches) return
    const onHidden = (): void => {
      if (document.visibilityState !== 'hidden' || !playingRef.current) return
      playingRef.current = false
      engine.setPlaying(false, posRef.current)
      hostRef.current?.pause()
      setPlaying(false)
    }
    document.addEventListener('visibilitychange', onHidden)
    return () => document.removeEventListener('visibilitychange', onHidden)
  }, [settings?.pauseWhenHidden])

  const seekTo = useCallback(
    (t: number): void => {
      const clamped = Math.max(0, Math.min(duration > 0 ? duration - 0.05 : t, t))
      posRef.current = clamped
      engine.setPlaying(playingRef.current, clamped)
      hostRef.current?.seek(clamped)
      setBump((n) => n + 1)
    },
    [duration]
  )

  const getPosition = useCallback((): number => {
    void bump
    return posRef.current
  }, [bump])

  const exportStem = useCallback(
    (stem: string): void => {
      void window.stemkit.exportStem(song.videoId, stem)
    },
    [song.videoId]
  )

  // the web version has no folder to show: the export is a download, started
  // right away, and the button fetches it again
  const downloads = window.stemkit.exportDownloads === true
  const finishExport = (text: string, path: string): void => {
    setExportNotice({ text, path })
    if (downloads) void window.stemkit.exportReveal(path).catch(() => {})
  }

  const runExport = async (
    mode: ExportMode,
    selected: Set<string>,
    shifted: boolean,
    onProgress: OnProgress
  ): Promise<boolean> => {
    const opts = {
      videoId: song.videoId,
      title: song.title,
      stems: stemMeta.map((s) => s.id),
      selected: [...selected],
      vols,
      pans,
      semitones: shifted ? semitones : 0
    }
    // null means the user cancelled the picker. The original mix is exclusive
    // in the dialog, so either button exports just that one file.
    if (mode === 'mixed' || selected.has(MIX_ID)) {
      const path = selected.has(MIX_ID)
        ? await exportOriginal(opts, onProgress)
        : await exportMixed(opts, onProgress)
      if (path === null) return false
      finishExport(downloads ? 'Export downloaded' : `Exported to ${path}`, path)
      return true
    }
    const result = await exportSeparate(opts, onProgress)
    if (result === null) return false
    const files = result.count === 1 ? '1 file' : `${result.count} files`
    finishExport(
      downloads ? `Exported ${files} as a zip` : `Exported ${files} to ${result.path}`,
      result.path
    )
    return true
  }

  const applyPreset = (p: PresetId): void => {
    setPreset(p)
    setMutes(new Set())
    if (p === 'all') setSolos(new Set())
    else if (p === 'karaoke')
      setSolos(new Set<StemId>(stemMeta.filter((s) => s.id !== 'vocals').map((s) => s.id)))
    else if (p === 'acapella') setSolos(new Set<StemId>(['vocals']))
    else if (p === 'drumnbass')
      setSolos(new Set<StemId>((['drums', ...DRUM_KIT, 'bass'] as StemId[]).filter((id) => stemMeta.some((s) => s.id === id))))
  }

  const toggleMute = useCallback(
    (id: StemId): void => {
      setPreset('custom')
      const turningOn = !mutes.has(id)
      if (turningOn && solos.has(id)) {
        setSolos((prev) => {
          const next = new Set(prev)
          next.delete(id)
          return next
        })
      }
      setMutes((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    },
    [mutes, solos]
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      // the dialog's buttons and checkboxes own Space and the number keys
      if (exportOpen) return
      if (e.target instanceof HTMLInputElement) return
      if (e.code === 'Space') {
        e.preventDefault()
        togglePlay()
        return
      }
      const lane = STEM_KEYS.indexOf(e.key)
      if (lane !== -1 && lane < stemMeta.length && !e.altKey && !e.ctrlKey && !e.metaKey) {
        toggleMute(stemMeta[lane].id)
      } else if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
        if (decoding || decodeError) return
        e.preventDefault()
        const step = e.shiftKey ? 15 : 5
        seekTo(posRef.current + (e.code === 'ArrowLeft' ? -step : step))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [togglePlay, toggleMute, stemMeta, seekTo, decoding, decodeError, exportOpen])

  // the stage view's chips: flip what is heard, whatever set the solos
  const toggleAudible = (id: StemId): void => {
    setPreset('custom')
    const next = flipAudible(
      stemMeta.map((s) => s.id),
      mutes,
      solos,
      id
    )
    setMutes(next.mutes)
    setSolos(next.solos)
  }

  const toggleSolo = (id: StemId): void => {
    setPreset('custom')
    const turningOn = !solos.has(id)
    if (turningOn && mutes.has(id)) {
      setMutes((prev) => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    }
    setSolos((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  // everything shown follows the pitch shift: the stored data stays as heard
  const shownChords = useMemo(() => (chords ? transposeChords(chords, semitones) : null), [chords, semitones])
  const shownNotes = useMemo(() => (notes ? transposeNotes(notes, semitones) : null), [notes, semitones])
  const originalKey = songKey?.override ?? songKey?.detected ?? null
  const shownKey = originalKey ? transposeKey(originalKey, semitones) : null

  const reloadStems = (): void => {
    bufferCache.delete(song.videoId)
    setDecodeError(null)
    setReloads((n) => n + 1)
  }

  const detectChords = (): void => {
    setChordsError(null)
    setChordsBusy(true)
    void window.stemkit.detectChords?.(song.videoId)
  }

  const fetchVideo = (): void => {
    setVideoError(null)
    setVideoPct(0)
    void window.stemkit.fetchVideo?.(song.videoId)
  }

  const openLyricsSearch = (): void =>
    setLyricsForm({ artist: song.artist ?? '', track: song.track ?? song.title })

  const canExport = !decoding && !decodeError && stemMeta.length > 0
  const transcribeBusy = noteStems.length > 0 && notesBusy.has(`${noteStems[0]}:${noteModel}`)
  const transcribeLabel =
    noteStems.length === 0
      ? ''
      : transcribeBusy
        ? `Transcribing the ${noteStems[0]}…`
        : tuningsFor(noteStems[0]).length
          ? `Transcribe ${noteStems[0] === 'other' ? 'the other stem' : `the ${noteStems[0]}`} to tab`
          : `Transcribe the ${noteStems[0]} to notes`

  return (
    <>
    {stage && (
      <StageView
        title={song.title}
        playing={playing}
        duration={duration}
        getPosition={getPosition}
        onTogglePlay={togglePlay}
        onSeek={seekTo}
        chords={shownChords}
        lyrics={lyrics}
        lyricsBusy={lyricsBusy}
        canLyrics={canLyrics}
        onFindLyrics={() => findLyrics()}
        stems={stemMeta}
        audible={(id) => isAudible(id, mutes, solos)}
        onToggleStem={toggleAudible}
        onExit={() => setStageOff(true)}
      />
    )}
    {/* kept mounted behind the stage view: the video host lives in it */}
    <div className={`h-full flex flex-col ${stage ? 'hidden' : ''}`}>
      {/* a phone shows the title in the app bar above, so this header is for
          wider screens and for a phone held sideways out of the stage view */}
      <header
        className={`drag-region h-12 md:h-14 shrink-0 items-center justify-between gap-3 px-4 md:px-6 ${
          landscapePhone ? 'flex' : 'hidden md:flex'
        }`}
      >
        <h2 className="text-sm font-semibold truncate">{song.title}</h2>
        {landscapePhone && stageOff && (
          <button
            onClick={() => setStageOff(false)}
            className="tap no-drag shrink-0 px-2 text-[12px] font-semibold text-violet-300 hover:text-violet-200 transition-colors"
          >
            Stage view
          </button>
        )}
      </header>

      {/* overflow-x-hidden: the glow behind the video is wider than the page */}
      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-3 md:px-6 pt-3 md:pt-0 md:pb-6">
        <div className="w-full flex flex-col">
          <div className="flex flex-col md:flex-row md:items-start gap-3 md:gap-4">
            {/* a cover image on its own is not worth a third of a phone's
                screen: there it shrinks into the song card instead */}
            <div
              className={`relative w-full md:w-auto md:h-[220px] 2xl:h-[300px] aspect-video shrink-0 ${
                thumbnailOnly ? 'hidden md:block' : ''
              }`}
            >
              <div className="absolute -inset-4 bg-violet-500/10 blur-3xl rounded-full pointer-events-none" />
              <div className="absolute inset-0 rounded-xl overflow-hidden ring-1 ring-white/10 bg-black shadow-2xl shadow-black/60">
                <div ref={containerRef} className="absolute inset-0 [&_iframe]:w-full [&_iframe]:h-full" />
                {thumbnailOnly && (
                  <SongThumb
                    videoId={song.videoId}
                    className="absolute inset-0 w-full h-full object-cover"
                    iconClassName="w-10 h-10 text-white/25"
                  />
                )}
                {!ytReady && !thumbnailOnly && (
                  <div className="absolute inset-0 flex items-center justify-center animate-pulse">
                    <span className="text-[10px] text-white/40 tracking-widest uppercase">loading…</span>
                  </div>
                )}
                {decodeError && (
                  <div className="absolute inset-x-3 bottom-3 flex justify-center rise-in">
                    <div className="glass rounded-lg px-3 py-1.5 text-xs text-rose-300 break-words">
                      {decodeError}
                    </div>
                  </div>
                )}
              </div>
            </div>

            <aside className="flex-1 min-w-0 self-stretch md:min-h-[220px] 2xl:min-h-[300px] glass rounded-2xl px-3.5 md:px-6 py-3 md:py-5 rise-in flex flex-col justify-between gap-3">
              <div className="flex items-center gap-3 md:gap-4">
                <SongThumb
                  videoId={song.videoId}
                  className={`${
                    thumbnailOnly ? 'flex' : 'hidden sm:flex'
                  } w-[72px] h-[40px] sm:w-24 lg:w-32 sm:h-[54px] lg:h-[72px] rounded-lg object-cover bg-white/5 shrink-0`}
                  iconClassName="w-7 h-7 text-white/25"
                />
                <div className="min-w-0 flex-1">
                  <h3 className="hidden md:block text-xl font-semibold leading-snug truncate">{song.title}</h3>
                  <p className="text-[11.5px] md:text-xs text-white/45 md:mt-1.5 font-mono leading-relaxed md:truncate">
                    {fmtTime(song.duration)}
                    <span className="hidden md:inline">
                      {' '}· added {addedLabel}
                      {song.took ? ` · split in ${fmtTime(song.took)}` : ''}
                    </span>
                    {song.options ? ` · ${splitLabel(song.options)}` : ''}
                    {shownKey ? ` · ${shownKey}` : ''}
                  </p>
                  {loaded?.note && <p className="text-[11px] text-white/45 mt-1 break-words">{loaded.note}</p>}
                </div>
                <span className="hidden md:inline shrink-0 text-xs px-3 py-1.5 rounded-full bg-white/5 text-white/50 font-medium">
                  {decoding && loaded
                    ? `loading ${loaded.done} of ${loaded.total}`
                    : `${stemMeta.length || song.stems?.length || 0} stems`}
                </span>
                <button
                  onClick={() => setMenuOpen(true)}
                  aria-label="Song actions"
                  aria-haspopup="dialog"
                  className="md:hidden no-drag shrink-0 w-11 h-11 -mr-1 rounded-full bg-white/[0.06] text-white/70 hover:text-white flex items-center justify-center transition-colors"
                >
                  <MoreIcon className="w-5 h-5" />
                </button>
              </div>
              {decoding && loaded && (
                <p className="md:hidden text-[11px] text-white/45 font-mono -mt-1">
                  loading {loaded.done} of {loaded.total} stems
                </p>
              )}

              {decodeError && (
                <div className="rounded-xl bg-rose-500/10 border border-rose-400/20 px-3 py-2 text-xs text-rose-200 break-words">
                  {decodeError}
                  <button onClick={reloadStems} className="tap no-drag ml-2 underline hover:text-white">
                    Try again
                  </button>
                </div>
              )}

              {/* the lanes below say the same on a phone */}
              <div className="hidden md:flex items-center gap-x-6 gap-y-2 flex-wrap">
                {stemMeta.length <= 6 && stemMeta.map((meta) => (
                  <span key={meta.id} className="flex items-center gap-2 text-[14px] text-white/75">
                    <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: meta.color }} />
                    <span className="capitalize">{meta.label}</span>
                  </span>
                ))}
              </div>

              {/* steps that add something to the song stay in view; the rest of
                  the actions sit in the menu on a phone */}
              <div className="flex flex-wrap items-center gap-2 empty:hidden">
                {!song.chords && window.stemkit.detectChords && (
                  <button onClick={detectChords} disabled={chordsBusy} className={`${ACTION} disabled:opacity-60`}>
                    {chordsBusy ? 'Working out the chords…' : 'Detect key and chords'}
                  </button>
                )}
                {offerTranscribe && (
                  <button
                    onClick={() => startTranscribe(noteStems[0])}
                    disabled={transcribeBusy}
                    className={`${ACTION} disabled:opacity-60`}
                  >
                    <GuitarIcon className="w-4 h-4" />
                    {transcribeLabel}
                  </button>
                )}
                {canLyrics && !lyrics && (
                  <button
                    onClick={() => findLyrics()}
                    disabled={lyricsBusy}
                    title="Find the lyrics online and time them to the singing"
                    className={`${ACTION} disabled:opacity-60`}
                  >
                    <MicIcon className="w-4 h-4" />
                    {lyricsBusy ? 'Finding lyrics…' : 'Find lyrics'}
                  </button>
                )}
                {!song.video && window.stemkit.fetchVideo && (
                  <button
                    onClick={fetchVideo}
                    disabled={videoPct !== null}
                    title={thumbnailOnly ? 'Download the video to play beside the stems' : 'Download the video for smooth sync'}
                    className={`${ACTION} disabled:opacity-60 ${videoPct !== null ? '' : 'max-md:hidden'}`}
                  >
                    <DownloadIcon className="w-4 h-4" />
                    {videoPct !== null ? (
                      <span className="font-mono">Downloading video… {videoPct}%</span>
                    ) : (
                      'Download video'
                    )}
                  </button>
                )}
                <button
                  onClick={() => setExportOpen(true)}
                  disabled={!canExport}
                  className={`${ACTION} disabled:opacity-40 max-md:hidden`}
                >
                  <DownloadIcon className="w-4 h-4" />
                  Export
                </button>
                {youtubeUrl && (
                  <button onClick={() => window.stemkit.openExternal(youtubeUrl)} className={`${ACTION} max-md:hidden`}>
                    Open on YouTube
                  </button>
                )}
              </div>
              {!song.video && videoStuck && videoPct === null && (
                <p className="text-[11.5px] text-white/45 leading-snug">
                  The YouTube player keeps falling behind. Download the video for smooth sync.
                </p>
              )}
              {!song.chords && chordsError && <p className="text-[11.5px] text-rose-300">{chordsError}</p>}
              {offerTranscribe && notesError && <p className="text-[11.5px] text-rose-300">{notesError}</p>}
              {!song.video && videoError && <p className="text-[11.5px] text-rose-300">{videoError}</p>}
            </aside>
          </div>

          {/* on a phone the transport is the last thing in the page and sticks
              to the bottom of the screen, so play and seek stay under the thumb
              while the lyrics and the stems scroll past above it */}
          <div
            className="order-last md:order-none sticky md:static bottom-0 z-20 mt-3 md:mt-4 max-md:bg-[var(--bg)] max-md:pt-1"
            style={{ paddingBottom: narrow ? 'max(8px, env(safe-area-inset-bottom))' : undefined }}
          >
            <Transport
              playing={playing}
              duration={duration}
              getPosition={getPosition}
              onTogglePlay={togglePlay}
              onSeek={seekTo}
              preset={preset === 'custom' ? 'all' : preset}
              onPreset={applyPreset}
              master={master}
              onMaster={changeMaster}
              muted={masterMuted}
              onToggleMute={toggleMasterMute}
              songKey={songKey}
              semitones={semitones}
              onSemitones={(n) => {
                const id = song.videoId
                setSemitones(n)
                void engine
                  .setPitch(n)
                  .catch(() => {})
                  .then(() => {
                    if (songIdRef.current === id) setPitchError(engine.pitchError)
                  })
                void window.stemkit.setPitch(id, n).catch(() => {})
              }}
              onKeyOverride={(key) => {
                const id = song.videoId
                window.stemkit
                  .setKeyOverride(id, key)
                  .then((k) => {
                    if (songIdRef.current === id) setSongKey(k)
                  })
                  .catch(() => {})
              }}
              onKeyRedetect={() => {
                const id = song.videoId
                const previous = songKey
                // '…' while it runs, like the first detection
                setSongKey(undefined)
                window.stemkit
                  .detectKey(id, true)
                  .then((k) => {
                    if (songIdRef.current === id) setSongKey(k)
                  })
                  .catch(() => {
                    if (songIdRef.current === id) setSongKey(previous)
                  })
              }}
              youtubeUrl={youtubeUrl ?? undefined}
            />
          </div>

          {chords && chords.segments.length > 0 && (
            <ChordTimeline
              chords={shownChords ?? chords}
              songKey={shownKey}
              duration={duration}
              getPosition={getPosition}
              onSeek={seekTo}
              onOverride={(start, label) => {
                // picked in the shifted view, stored at the song's own pitch
                const stored = label === null ? null : transposeChordLabel(label, -semitones)
                void window.stemkit
                  .setChordLabel?.(song.videoId, start, stored)
                  .then(setChords)
                  .catch((err) => setChordsError(err instanceof Error ? err.message : String(err)))
              }}
            />
          )}

          {canLyrics && (lyrics || lyricsBusy || lyricsNotFound || lyricsError || lyricsForm) && (
            <section className="glass rounded-2xl px-3 md:px-4 py-3 mt-3 md:mt-4 min-w-0">
              {/* the right-hand group is where the lyrics' source and the
                  "wrong song?" control live, so new ones can join them there */}
              <div className="flex items-center justify-between gap-2 mb-2 min-h-8">
                <div className="flex items-baseline gap-2.5 min-w-0">
                  <span className="shrink-0 text-[11px] font-semibold uppercase tracking-widest text-white/30">Lyrics</span>
                  {lyrics && (lyrics.artist || lyrics.track) && (
                    <span className="text-[11px] text-white/40 truncate">
                      {[lyrics.artist, lyrics.track].filter(Boolean).join(' · ')}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {lyrics && (
                    <span
                      title={
                        lyrics.aligned
                          ? 'Words timed to the vocals stem; a mumbled or non-English line keeps its own rough timing.'
                          : lyrics.synced
                            ? 'Line times from the source; the words were not timed to the vocals.'
                            : 'No line times were available, so the words are shown untimed.'
                      }
                      className="hidden sm:inline-flex items-center h-6 px-2 rounded-full bg-white/[0.06] text-[10.5px] font-medium text-white/45"
                    >
                      {lyricsSourceLabel(lyrics)}
                    </span>
                  )}
                  {lyrics && !lyricsForm && (
                    <button
                      onClick={openLyricsSearch}
                      className="tap no-drag h-7 px-2.5 rounded-full text-[11.5px] font-semibold text-white/50 hover:text-white hover:bg-white/[0.06] transition-colors"
                    >
                      Wrong song?
                    </button>
                  )}
                </div>
              </div>

              {lyricsForm ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault()
                    findLyrics({ artist: lyricsForm.artist.trim(), track: lyricsForm.track.trim() })
                    setLyricsForm(null)
                  }}
                  className="grid grid-cols-1 sm:flex sm:flex-wrap sm:items-end gap-2 py-1"
                >
                  <label className="flex flex-col gap-1 text-[10.5px] text-white/40">
                    Artist
                    <input
                      value={lyricsForm.artist}
                      onChange={(e) => setLyricsForm((f) => ({ ...f!, artist: e.target.value }))}
                      className="no-drag h-11 sm:h-8 w-full sm:w-44 rounded-md bg-white/[0.06] px-2 text-[16px] sm:text-[13px] text-white outline-none border border-white/10 focus:border-white/30"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-[10.5px] text-white/40">
                    Title
                    <input
                      value={lyricsForm.track}
                      onChange={(e) => setLyricsForm((f) => ({ ...f!, track: e.target.value }))}
                      className="no-drag h-11 sm:h-8 w-full sm:w-56 rounded-md bg-white/[0.06] px-2 text-[16px] sm:text-[13px] text-white outline-none border border-white/10 focus:border-white/30"
                    />
                  </label>
                  <div className="flex gap-2">
                    <button
                      type="submit"
                      disabled={!lyricsForm.track.trim()}
                      className="no-drag flex-1 sm:flex-none h-11 sm:h-8 px-3 rounded-md bg-white text-black text-[13px] sm:text-[12px] font-semibold disabled:opacity-40"
                    >
                      Search
                    </button>
                    <button
                      type="button"
                      onClick={() => setLyricsForm(null)}
                      className="no-drag flex-1 sm:flex-none h-11 sm:h-8 px-3 rounded-md bg-white/[0.06] text-white/60 hover:text-white text-[13px] sm:text-[12px] font-semibold"
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              ) : lyrics ? (
                lyrics.lines.length ? (
                  <LyricsPanel data={lyrics} getPosition={getPosition} onSeek={seekTo} />
                ) : (
                  <p className="text-[12px] text-white/45 px-1 py-3">These lyrics came through empty.</p>
                )
              ) : (
                <p className="text-[12px] text-white/45 px-1 py-3">
                  {lyricsBusy
                    ? 'Finding the lyrics and timing them to the singing…'
                    : lyricsNotFound
                      ? 'No lyrics found for this song. Try searching with the right artist and title.'
                      : (lyricsError ?? '')}
                </p>
              )}

              {lyrics && !lyricsForm && (
                <p className="hidden md:block text-[10.5px] text-white/30 mt-1.5">
                  From LRCLIB.{' '}
                  {lyrics.aligned
                    ? 'Words timed to the vocals stem; a mumbled or non-English line keeps its own rough timing.'
                    : lyrics.synced
                      ? 'Line times from LRCLIB; the words were not timed to the vocals.'
                      : 'No line times were available, so the words are shown untimed.'}
                </p>
              )}
              {lyricsNotFound && !lyricsForm && (
                <button
                  onClick={openLyricsSearch}
                  className="tap no-drag text-[11.5px] font-semibold text-violet-300 hover:text-violet-200"
                >
                  Search by artist and title →
                </button>
              )}
              {lyricsError && !lyricsForm && <p className="text-[11.5px] text-rose-300 mt-1">{lyricsError}</p>}
            </section>
          )}

          {shownNoteStem && window.stemkit.getNotes && (
            <NoteRoll
              data={shownNotes && shownNotes.stem === shownNoteStem ? shownNotes : null}
              stems={noteStems}
              stem={shownNoteStem}
              onStem={setNoteStem}
              model={noteModel}
              onModel={chooseNoteModel}
              busy={notesBusy.has(`${shownNoteStem}:${noteModel}`)}
              loading={notesLoading}
              error={notesError}
              onTranscribe={(s) => startTranscribe(s)}
              duration={duration}
              getPosition={getPosition}
              onSeek={seekTo}
              beats={chords?.beats}
              tempo={chords?.tempo}
              title={shiftedTitle(song.title, semitones)}
              videoId={song.videoId}
            />
          )}

          {panError && <p role="status" className="mt-3 text-xs text-amber-300">{panError}</p>}
          {pitchError && <p role="status" className="mt-3 text-xs text-amber-300">{pitchError}</p>}
          {exportNotice && (
            <p role="status" className="mt-3 flex items-center gap-2 text-xs text-emerald-300">
              <span className="min-w-0 break-all">{exportNotice.text}</span>
              <button
                onClick={() => void window.stemkit.exportReveal(exportNotice.path).catch(() => {})}
                className="tap no-drag shrink-0 rounded-md px-2 py-0.5 text-white/70 hover:text-white hover:bg-white/10 transition-colors"
              >
                {downloads ? 'Download again' : 'Show in folder'}
              </button>
            </p>
          )}
          <div className="mt-3 md:mt-4 space-y-2">
            {decoding
              ? [...Array(4)].map((_, i) => (
                  <div
                    key={i}
                    className="glass rounded-xl h-16 animate-pulse"
                    style={{ animationDelay: `${i * 120}ms` }}
                  />
                ))
              : stemMeta.map((meta) => (
              <StemLane
                key={meta.id}
                meta={meta}
                buffer={buffers[meta.id] ?? null}
                duration={duration}
                getPosition={getPosition}
                audible={isAudible(meta.id, mutes, solos)}
                volume={vols[meta.id] ?? 1}
                pan={pans[meta.id] ?? 0}
                onPan={(value) => changePan(meta.id, value)}
                muted={mutes.has(meta.id)}
                soloed={solos.has(meta.id)}
                onToggleMute={() => toggleMute(meta.id)}
                onToggleSolo={() => toggleSolo(meta.id)}
                onVolume={(v) => setVols((prev) => ({ ...prev, [meta.id]: v }))}
                onSeek={seekTo}
                onExport={() => exportStem(meta.id)}
              />
            ))}
          </div>
        </div>
      </div>
      {menuOpen && (
        <Sheet title="Song" onClose={closeMenu}>
          <div className="flex flex-col gap-0.5">
            <button
              onClick={() => {
                setMenuOpen(false)
                setExportOpen(true)
              }}
              disabled={!canExport}
              className={MENU_ITEM}
            >
              <DownloadIcon className="w-5 h-5 text-white/50" />
              Export stems or a mix
            </button>
            {!song.video && window.stemkit.fetchVideo && (
              <button onClick={fetchVideo} disabled={videoPct !== null} className={MENU_ITEM}>
                <DownloadIcon className="w-5 h-5 text-white/50" />
                {videoPct !== null ? (
                  <span className="font-mono">Downloading video… {videoPct}%</span>
                ) : (
                  'Download the video'
                )}
              </button>
            )}
            {lyrics && (
              <button
                onClick={() => {
                  setMenuOpen(false)
                  openLyricsSearch()
                }}
                className={MENU_ITEM}
              >
                <MicIcon className="w-5 h-5 text-white/50" />
                Search for other lyrics
              </button>
            )}
            {youtubeUrl && (
              <button onClick={() => window.stemkit.openExternal(youtubeUrl)} className={MENU_ITEM}>
                <ExternalIcon className="w-5 h-5 text-white/50" />
                Open on YouTube
              </button>
            )}
          </div>
          <p className="mt-3 px-3 text-[11px] text-white/35 font-mono break-words">{song.title}</p>
        </Sheet>
      )}
      {exportOpen && (
        <ExportDialog
          stems={stemMeta}
          initial={initialSelection(stemMeta.map((s) => s.id), mutes, solos)}
          semitones={semitones}
          originalKey={songKey?.override ?? songKey?.detected ?? null}
          onClose={() => setExportOpen(false)}
          onExport={runExport}
        />
      )}
    </div>
    </>
  )
}
