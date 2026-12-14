import { spawn, type ChildProcess } from 'child_process'
import { createInterface } from 'readline'
import { createHash } from 'crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { basename, dirname, extname, join } from 'path'
import type { JobEvent, JobStage, SplitOptions } from '../shared/types'
import { parseVideoId } from '../shared/url'
import { localSongId } from '../shared/local'
import { AUDIO_EXTENSIONS } from '../shared/local'
import {
  DEFAULT_NOTE_MODEL,
  DEFAULT_SPLIT,
  MODELS,
  NOTE_MODELS,
  TRANSCRIBABLE,
  modelsFor,
  noteModelInfo,
  normalizeSplit,
  outputStems,
  planSteps,
  splitTag,
  type NoteModelId,
  type PlannedStep
} from '../shared/engines'
import { broadcast } from './events'
import { STEM_FORMAT, compressStem, flacCopy } from './storage'
import {
  chordsScript,
  ensureModel,
  modelReady,
  getStatus,
  hasGpuAcceleration,
  lyricsAlignScript,
  modelsDir,
  msstScript,
  notesScript,
  notesYmt3Script,
  roformerScript,
  separateScript,
  userDataDir,
  venvPython,
  venvYtDlp,
  ytDlpRuntimeArgs
} from './env'
import { cleanTitle, getLrclib, searchLrclib, type LrclibRecord, type LyricsHint } from './lyrics'
// desktop main-process modules, reused as-is (see scripts/build-server.mjs)
import { loadSettings } from '../main/settings'
import {
  loadSongs,
  mixWavPath,
  rawDownloadPath,
  songDir,
  sourceFile,
  stemFile,
  stemsDir,
  stemsFor,
  stemsPresent,
  upsertSong,
  wavDuration
} from '../main/library'
import { cacheThumbnail } from '../main/thumbs'
import { keyInputs, runKeyScript, stamped, withOverride } from '../main/keydetect'

export { searchYouTube } from '../main/pipeline'

/* ---------- playback copies ---------- */

/* Stems are 32-bit float WAV, around 20 MB per minute each. That is the
   right thing to export, but a phone pulling six of them over wifi waits
   minutes, so playback uses a compressed copy at about a twentieth of the
   size. The WAVs stay untouched and are what downloads still hand over.

   Two formats, because decoding one of them is not something every browser
   can promise: AAC leans on a decoder from the operating system, while Opus
   is carried by the browser itself wherever it runs. The client asks for
   whichever its own browser is surest about. */
export type PreviewFormat = 'm4a' | 'webm' | 'ogg'

/* The ogg copy is the same Opus as the webm one in a container that the
   player's own WebAssembly decoder reads. Firefox on Android decodes audio
   slowly enough (around 4s a stem, against 1s for the same phone's Chrome)
   that it uses that decoder instead of its own. */
const PREVIEW_ARGS: Record<PreviewFormat, string[]> = {
  m4a: ['-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart'],
  webm: ['-c:a', 'libopus', '-b:a', '128k'],
  ogg: ['-c:a', 'libopus', '-b:a', '128k']
}

export function previewPath(videoId: string, stem: string, format: PreviewFormat = 'm4a'): string {
  return join(songDir(videoId), 'preview', `${stem}.${format}`)
}

const previewJobs = new Map<string, Promise<boolean>>()

export function ensurePreview(
  videoId: string,
  stem: string,
  format: PreviewFormat = 'm4a'
): Promise<boolean> {
  const out = previewPath(videoId, stem, format)
  if (existsSync(out)) return Promise.resolve(true)
  const source = stemFile(videoId, stem)
  if (!source) return Promise.resolve(false)
  const key = `${videoId}/${stem}.${format}`
  const started = Date.now()
  let job = previewJobs.get(key)
  if (!job) {
    let why = ''
    job = new Promise<boolean>((resolve) => {
      const ffmpeg = getStatus().ffmpeg.path
      if (!ffmpeg) {
        why = 'no ffmpeg on PATH'
        return resolve(false)
      }
      mkdirSync(dirname(out), { recursive: true })
      const partial = `${out}.part.${format}`
      // a song that already has the webm copy only needs its Opus rewrapped
      const webm = previewPath(videoId, stem, 'webm')
      const args =
        format === 'ogg' && existsSync(webm)
          ? ['-y', '-i', webm, '-c', 'copy', '-f', 'ogg', partial]
          : ['-y', '-i', source, ...PREVIEW_ARGS[format], partial]
      const child = spawn(ffmpeg, args)
      let stderr = ''
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-400)
      })
      child.on('error', (err) => {
        why = err.message
        resolve(false)
      })
      child.on('close', (code) => {
        if (code === 0 && existsSync(partial)) {
          renameSync(partial, out)
          resolve(true)
        } else {
          why = `ffmpeg exited ${code}: ${stderr.trim().slice(-160)}`
          rmSync(partial, { force: true })
          resolve(false)
        }
      })
    })
      .then((ok) => {
        console.log(
          `[preview] ${videoId}/${stem}.${format}: ${
            ok ? `ready in ${Math.round((Date.now() - started) / 100) / 10}s` : `failed, ${why || 'unknown'}`
          }`
        )
        return ok
      })
      .finally(() => {
        previewJobs.delete(key)
      })
    previewJobs.set(key, job)
  }
  return job
}

/* made in the background once a split finishes, so the first play is quick */
export async function buildPreviews(
  videoId: string,
  stems: string[],
  format: PreviewFormat = 'm4a'
): Promise<void> {
  for (const stem of stems) {
    if (!existsSync(songDir(videoId))) return
    await ensurePreview(videoId, stem, format)
  }
}

/* ---------- key and chords ---------- */

export function chordsPath(videoId: string): string {
  return join(songDir(videoId), 'chords.json')
}

export function hasChords(videoId: string): boolean {
  return existsSync(chordsPath(videoId))
}

const chordJobs = new Set<string>()

/* chords read best from the harmonic stems: no drums thumping through the
   analysis and no vocals to mistake for harmony. Falls back to the mix */
function chordInputs(videoId: string): { paths: string[]; source: string } {
  const song = loadSongs().find((s) => s.videoId === videoId)
  const harmonic = ['bass', 'other', 'guitar', 'piano']
    .filter((name) => song?.stems?.includes(name as never))
    .map((name) => stemFile(videoId, name))
    .filter((file): file is string => file !== null)
  if (harmonic.length > 0) {
    return {
      paths: harmonic,
      source: `stems: ${harmonic.map((f) => basename(f, extname(f))).join(', ')}`
    }
  }
  return { paths: [sourceFile(videoId) ?? mixWavPath(videoId)], source: 'full mix' }
}

/* runs chord detection for a song already in the library */
export async function detectChords(videoId: string): Promise<void> {
  if (chordJobs.has(videoId)) return
  if (!existsSync(songDir(videoId))) {
    broadcast('chords:event', { videoId, error: 'That song is not in the library' })
    return
  }
  chordJobs.add(videoId)
  broadcast('chords:event', { videoId, running: true })
  try {
    const ok = await ensureModel('chords')
    if (!ok) throw new Error('Could not download the chord model')
    const { paths, source } = chordInputs(videoId)
    const gpu = loadSettings().gpuSplit && (await hasGpuAcceleration())
    await withEngine(() => runChords(videoId, paths, source, gpu ? 'cuda' : 'cpu'))
    broadcast('chords:event', { videoId, ready: true })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    broadcast('chords:event', { videoId, error: message })
    console.error(`[chords] ${videoId}: ${message}`)
  } finally {
    chordJobs.delete(videoId)
  }
}

function runChords(
  videoId: string,
  paths: string[],
  source: string,
  device: string,
  job?: ActiveJob,
  onPct?: (pct: number, message?: string) => void
): Promise<void> {
  const args = [
    chordsScript(),
    '--input',
    ...paths,
    '--out',
    chordsPath(videoId),
    '--ckpt-dir',
    modelsDir(),
    '--device',
    device,
    '--source',
    source
  ]
  const holder: ActiveJob = job ?? { videoId, tag: 'chords', cancelled: false, standalone: true }
  return runProcess(holder, venvPython(), args, {
    onLine: (line) => {
      if (!onPct) return
      let parsed: Record<string, unknown>
      try {
        parsed = JSON.parse(line)
      } catch {
        return
      }
      if (parsed.type !== 'progress') return
      const pct = Number(parsed.pct ?? 0)
      const message = typeof parsed.message === 'string' ? parsed.message : undefined
      if (message && pct === 0) onPct(0, message)
      else onPct(pct, message)
    }
  })
}

/* ---------- notes ---------- */

/* where a stem's notes live, per model. Basic Pitch keeps the original
   notes-<stem>.json so songs transcribed before the second model still read;
   the heavier model writes alongside it with its id in the name */
export function notesPath(videoId: string, stem: string, model: NoteModelId = 'basic-pitch'): string {
  const suffix = model === 'basic-pitch' ? '' : `.${model}`
  return join(songDir(videoId), `notes-${stem}${suffix}.json`)
}

/* the stems of a song that have been transcribed by any model */
export function notesStems(videoId: string): string[] {
  return TRANSCRIBABLE.filter((stem) => NOTE_MODELS.some((m) => existsSync(notesPath(videoId, stem, m.id))))
}

const noteJobs = new Set<string>()

/* transcribes one stem of a song already in the library into notes with the
   chosen model. Basic Pitch is seconds on the CPU; YourMT3+ is minutes, and
   wants the GPU when there is one */
export async function transcribe(
  videoId: string,
  stem: string,
  model: NoteModelId = DEFAULT_NOTE_MODEL
): Promise<void> {
  const info = noteModelInfo(model)
  const tag = `${videoId}:${stem}:${info.id}`
  if (noteJobs.has(tag)) return
  const fail = (error: string): void => broadcast('notes:event', { videoId, stem, model: info.id, error })
  if (!existsSync(songDir(videoId))) return fail('That song is not in the library')
  if (!(TRANSCRIBABLE as string[]).includes(stem)) return fail(`The ${stem} stem cannot be transcribed`)
  const input = stemFile(videoId, stem)
  if (!input) return fail(`This song has no ${stem} stem`)
  noteJobs.add(tag)
  broadcast('notes:event', { videoId, stem, model: info.id, running: true })
  try {
    const ok = await ensureModel(info.model)
    if (!ok) throw new Error(`Could not download the ${info.name} model`)
    // only the heavy, torch-based model runs on the GPU; Basic Pitch is ONNX
    // on the CPU and takes no device flag
    const gpu = info.heavy && loadSettings().gpuSplit && (await hasGpuAcceleration())
    const args = [
      info.id === 'ymt3' ? notesYmt3Script() : notesScript(),
      '--input',
      input,
      '--out',
      notesPath(videoId, stem, info.id),
      '--ckpt-dir',
      modelsDir(),
      '--stem',
      stem,
      '--source',
      `stem: ${stem}`
    ]
    if (info.heavy) args.push('--device', gpu ? 'cuda' : 'cpu')
    const run = (): Promise<void> =>
      runProcess({ videoId, tag: 'notes', cancelled: false, standalone: true }, venvPython(), args)
    await (info.heavy ? withEngine(run) : run())
    broadcast('notes:event', { videoId, stem, model: info.id, ready: true })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    fail(message)
    console.error(`[notes] ${videoId} ${stem} (${info.id}): ${message}`)
  } finally {
    noteJobs.delete(tag)
  }
}

/* ---------- lyrics ---------- */

export function lyricsPath(videoId: string): string {
  return join(songDir(videoId), 'lyrics.json')
}

/* the raw LRCLIB record, kept so a re-align (new vocals stem) needn't search
   again, and so the player can show where the words came from */
function lyricsSourcePath(videoId: string): string {
  return join(songDir(videoId), 'lyrics-source.json')
}

/* the ranked search results, for the player's "wrong song?" list */
export function lyricsCandidatesPath(videoId: string): string {
  return join(songDir(videoId), 'lyrics-candidates.json')
}

export function hasLyrics(videoId: string): boolean {
  return existsSync(lyricsPath(videoId))
}

const lyricJobs = new Set<string>()

/* what to look up: a caller's hint wins, then the music tags captured at add
   time. The video title goes along, since the search tries it too, except with
   a hint: someone typing a name may be doing so because the title misleads */
function lyricsQuery(videoId: string, hint?: { artist?: string; track?: string }): LyricsHint {
  const song = loadSongs().find((s) => s.videoId === videoId)
  const base = { title: song?.title, duration: song?.duration || undefined }
  if (hint?.track) return { duration: base.duration, artist: hint.artist, track: hint.track }
  if (song?.track) return { ...base, artist: song.artist, track: song.track, album: song.album }
  const guess = cleanTitle(song?.title ?? '')
  // the title's own "Artist - Track" first: the stored artist may be the uploader
  return { ...base, artist: guess.artist ?? song?.artist, track: guess.track }
}

/* lyrics in a script the English aligner cannot spell (Japanese, Korean,
   Cyrillic, ...): at least a third of the letters outside a-z once accents are
   off. Those are timed with Whisper instead */
function needsWhisper(text: string): boolean {
  const letters = text.normalize('NFKD').replace(/\p{M}/gu, '').match(/\p{L}/gu) ?? []
  if (letters.length < 20) return false
  const latin = letters.filter((c) => /[a-z]/i.test(c)).length
  return latin / letters.length < 0.67
}

export interface LyricsRequest {
  artist?: string
  track?: string
  id?: number
  transcribe?: boolean
}

/* finds the lyrics for a song on LRCLIB and times them to its vocals stem.
   When nothing is found and the song has a vocals stem, the words are
   written down from the vocals with Whisper instead. A request from the
   player can name the artist and track, pick a search result by id, or ask
   for a transcription outright */
export async function findLyrics(videoId: string, request?: LyricsRequest): Promise<void> {
  if (lyricJobs.has(videoId)) return
  if (!existsSync(songDir(videoId))) {
    broadcast('lyrics:event', { videoId, error: 'That song is not in the library' })
    return
  }
  lyricJobs.add(videoId)
  const status = (message: string, pct?: number): void =>
    broadcast('lyrics:event', { videoId, running: true, message, ...(pct !== undefined ? { pct } : {}) })
  status('Searching for the lyrics', 0)
  try {
    const song = loadSongs().find((s) => s.videoId === videoId)
    const vocals = stemFile(videoId, 'vocals')

    let record: LrclibRecord | null = null
    if (request?.id) {
      record = await getLrclib(request.id)
      if (!record) throw new Error('That lyrics entry is gone from LRCLIB')
    } else if (!request?.transcribe) {
      const query = lyricsQuery(videoId, request)
      const found = await searchLrclib(query)
      writeFileSync(lyricsCandidatesPath(videoId), JSON.stringify(found.candidates))
      record = found.best
      // a search by hand that finds nothing leaves the song's lyrics alone;
      // the player offers a transcription as its own button
      if (!record && request?.track) {
        broadcast('lyrics:event', { videoId, notFound: true })
        return
      }
    }
    const transcribe = !record
    if (transcribe && !vocals) {
      broadcast('lyrics:event', { videoId, notFound: true })
      return
    }
    if (record) writeFileSync(lyricsSourcePath(videoId), JSON.stringify(record))
    else rmSync(lyricsSourcePath(videoId), { force: true })

    const text = `${record?.syncedLyrics ?? ''}\n${record?.plainLyrics ?? ''}`
    const wantWhisper = !!vocals && (transcribe || needsWhisper(text))
    // without a vocals stem, or with no model downloaded, we still show the
    // words; the aligner falls back to the source's own line times (or none)
    if (vocals) status(wantWhisper ? 'Getting the transcription model ready' : 'Getting the alignment model ready', 5)
    const ok = vocals ? await ensureModel('lyrics', (pct) => status('Downloading the alignment model', Math.round(pct / 10))) : false
    // Whisper is fetched when it is needed (a transcription, or lyrics the
    // English aligner can't spell) and used as a second opinion whenever it
    // is already here
    const whisper = wantWhisper
      ? await ensureModel('whisper', (pct) => status('Downloading the transcription model', 5 + Math.round(pct / 5)))
      : !!vocals && modelReady('whisper')
    if (transcribe && !whisper) {
      broadcast('lyrics:event', { videoId, notFound: true })
      return
    }
    const gpu = (ok || whisper) && loadSettings().gpuSplit && (await hasGpuAcceleration())
    const args = [
      lyricsAlignScript(),
      '--out',
      lyricsPath(videoId),
      '--ckpt-dir',
      modelsDir(),
      '--device',
      gpu ? 'cuda' : 'cpu',
      '--duration',
      String(song?.duration ?? 0)
    ]
    if (record) args.push('--lyrics', lyricsSourcePath(videoId))
    if (whisper) args.push('--whisper')
    const onLine = (line: string): void => {
      if (!line.startsWith('{')) return
      try {
        const ev = JSON.parse(line)
        if (ev.type === 'progress') status(typeof ev.message === 'string' ? ev.message : '', 25 + Math.round((Number(ev.pct) || 0) * 0.75))
      } catch {}
    }
    const run = (): Promise<void> =>
      runProcess({ videoId, tag: 'lyrics', cancelled: false, standalone: true }, venvPython(), args, { onLine })
    if ((ok || whisper) && vocals) {
      args.push('--vocals', vocals)
      await withEngine(run)
    } else {
      await run()
    }
    upsertSong({ ...(song ?? { videoId, title: '', duration: 0, addedAt: Date.now() }), lyrics: true })
    broadcast('lyrics:event', { videoId, ready: true })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    broadcast('lyrics:event', { videoId, error: message })
    console.error(`[lyrics] ${videoId}: ${message}`)
  } finally {
    lyricJobs.delete(videoId)
  }
}

/* after a split (fresh or served from cache), kick off a lyrics lookup when
   the song was added with the lyrics option and has a vocals stem */
function maybeAutoLyrics(videoId: string, options: SplitOptions): void {
  if (!options.lyrics) return
  if (!outputStems(options).includes('vocals')) return
  if (hasLyrics(videoId)) return
  void findLyrics(videoId)
}

/* ---------- video for local playback ---------- */

/* the one URL yt-dlp is given for a video. The id may start with '-', which
   is why every call also ends its options with '--' */
function watchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`
}

export function videoPath(videoId: string): string {
  return join(songDir(videoId), 'video.mp4')
}

export function hasVideo(videoId: string): boolean {
  return existsSync(videoPath(videoId))
}

const videoJobs = new Map<string, ChildProcess>()

export function videoDownloading(videoId: string): boolean {
  return videoJobs.has(videoId)
}

/* Downloads the video track (no audio: the stems are the audio) so the
   player can run it locally and stay in sync, instead of streaming the
   YouTube embed and seeking it whenever it drifts */
export async function fetchVideo(videoId: string): Promise<void> {
  if (hasVideo(videoId)) {
    broadcast('video:event', { videoId, ready: true })
    return
  }
  if (videoJobs.has(videoId)) return
  const dir = songDir(videoId)
  if (!existsSync(dir)) {
    broadcast('video:event', { videoId, error: 'That song is not in the library' })
    return
  }
  const height = loadSettings().videoHeight || 480
  const url = watchUrl(videoId)
  const target = join(dir, 'video.%(ext)s')
  broadcast('video:event', { videoId, pct: 0 })

  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        venvYtDlp(),
        [
          ...ytDlpRuntimeArgs(),
          '-f',
          // video only, H.264 first so every browser can play it
          `bv*[height<=${height}][vcodec^=avc1]/bv*[height<=${height}][ext=mp4]/bv*[height<=${height}]/b[height<=${height}]`,
          '--no-playlist',
          '-o',
          target,
          '--',
          url
        ],
        { env: process.env }
      )
      videoJobs.set(videoId, child)
      let maxPct = 0
      let stderrTail = ''
      child.stdout?.on('data', (chunk: Buffer) => {
        for (const piece of chunk.toString().split(/[\r\n]/)) {
          const m = piece.match(/(\d+(?:\.\d+)?)%/)
          if (!m) continue
          const pct = parseFloat(m[1])
          if (pct > maxPct && pct <= 100) {
            maxPct = pct
            broadcast('video:event', { videoId, pct: Math.round(pct) })
          }
        }
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString()).slice(-600)
      })
      child.on('error', reject)
      child.on('close', (code) =>
        code === 0
          ? resolve()
          : reject(new Error(stderrTail.split('\n').filter(Boolean).slice(-1)[0] || `yt-dlp exited ${code}`))
      )
    })

    const downloaded = readdirSync(dir).find((f) => f.startsWith('video.'))
    if (!downloaded) throw new Error('the download produced no file')
    if (downloaded !== 'video.mp4') {
      // a webm or mkv container: repackage as mp4 without re-encoding
      const source = join(dir, downloaded)
      const ffmpeg = getStatus().ffmpeg.path
      if (!ffmpeg) throw new Error('ffmpeg is missing from the container')
      await new Promise<void>((resolve, reject) => {
        const child = spawn(ffmpeg, ['-y', '-i', source, '-an', '-c', 'copy', '-movflags', '+faststart', videoPath(videoId)])
        videoJobs.set(videoId, child)
        child.on('error', reject)
        child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))))
      })
      rmSync(source, { force: true })
    }
    broadcast('video:event', { videoId, ready: true })
    console.log(`[video] ${videoId}: ready (${height}p)`)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    for (const f of existsSync(dir) ? readdirSync(dir) : []) {
      if (f.startsWith('video.')) rmSync(join(dir, f), { force: true })
    }
    broadcast('video:event', { videoId, error: message })
    console.error(`[video] ${videoId}: ${message}`)
  } finally {
    videoJobs.delete(videoId)
  }
}

/* Split pipeline for the web version. Download and conversion follow the
   desktop pipeline (src/main/pipeline.ts); separation is planned from the
   engine and options picked in the add-song panel (src/shared/engines.ts)
   and runs as a chain of Python steps:

     vocals   roformer.py, the dedicated vocal model (studio vocals)
     demucs   separate.py, the Quick engine
     sw       msst.py, the Best engine (BS-Roformer SW)
     drumsep  msst.py, splits the drums stem into the kit pieces */

interface ActiveJob {
  videoId: string
  title?: string
  tag: string
  cancelled: boolean
  proc?: ChildProcess
  // work started on its own (chords for a song already in the library)
  // rather than as part of a split, so it is not in the jobs map
  standalone?: boolean
}

const jobs = new Map<string, ActiveJob>()

/* STEMKIT_MAX_JOBS caps how many torch processes run at once: separations,
   and the chord, YourMT3 and lyrics-alignment runs started on their own. Each
   of those loads a model of its own onto the GPU, so leaving the extras
   uncapped is how two splits plus their automatic lyrics run out of VRAM.
   Work a split does inside its slot (its chords, its key) needs no second one */
const MAX_ENGINE_JOBS = Math.max(1, Number(process.env.STEMKIT_MAX_JOBS ?? 2) || 2)
let activeEngineJobs = 0

/* What a split shows beside the stems when the client does not say: the
   cover image, unless STEMKIT_PICTURE=video. The video costs a download and
   disk for every song, and most splits are listened to, not watched. */
export const DEFAULT_PICTURE: 'video' | 'thumbnail' = /^video$/i.test((process.env.STEMKIT_PICTURE ?? '').trim())
  ? 'video'
  : 'thumbnail'
const engineWaiters: Array<() => void> = []

function acquireEngine(): Promise<() => void> {
  // each grant gets its own release, so a double call cannot free two slots
  const grant = (): (() => void) => {
    activeEngineJobs++
    let released = false
    return () => {
      if (released) return
      released = true
      activeEngineJobs--
      engineWaiters.shift()?.()
    }
  }
  if (activeEngineJobs < MAX_ENGINE_JOBS) return Promise.resolve(grant())
  return new Promise((resolve) => {
    engineWaiters.push(() => resolve(grant()))
  })
}

async function withEngine<T>(fn: () => Promise<T>): Promise<T> {
  const release = await acquireEngine()
  try {
    return await fn()
  } finally {
    release()
  }
}

/* A song whose files something is reading or writing right now. The
   background tidy-ups (compaction, the keep-days prune) leave it alone */
export function songBusy(videoId: string): boolean {
  if (jobs.has(videoId) || chordJobs.has(videoId) || lyricJobs.has(videoId) || videoJobs.has(videoId)) return true
  for (const tag of noteJobs) if (tag.startsWith(`${videoId}:`)) return true
  for (const key of previewJobs.keys()) if (key.startsWith(`${videoId}/`)) return true
  return false
}

function send(ev: JobEvent): void {
  broadcast('job:event', ev)
}

function progress(job: ActiveJob, stage: JobStage, pct: number, message?: string): void {
  if (!jobs.has(job.videoId) || job.cancelled) return
  send({
    kind: 'progress',
    data: { videoId: job.videoId, stage, pct, message, title: job.title, model: job.tag }
  })
}

function alive(job: ActiveJob): boolean {
  return !job.cancelled && (job.standalone || jobs.has(job.videoId))
}

/* requests from the desktop-style API (no options) map onto the Quick engine
   with the old global quality settings */
function legacySplit(stems?: string[]): SplitOptions {
  const settings = loadSettings()
  return normalizeSplit({
    engine: 'quick',
    stems: stems?.length ? stems : DEFAULT_SPLIT.stems,
    studioVocals: settings.roformerVocals,
    secondPass: settings.shifts === 2,
    drumKit: false
  })
}

/* The part both entry points share: returns true when the library already
   holds this split, after telling the client so, and otherwise clears out
   any older split of the same song and makes its folder */
function reuseOrPrepare(videoId: string, tag: string, expected: string[], picture: 'video' | 'thumbnail'): boolean {
  const existing = loadSongs().find((s) => s.videoId === videoId)
  const covered =
    !!existing?.options &&
    splitTag(existing.options) === tag &&
    expected.every((s) => existing.stems?.includes(s)) &&
    stemsPresent(videoId, existing.stems ?? [])
  if (covered && existing) {
    // same split, but the picture choice may have changed
    const song =
      existing.options?.picture === picture
        ? existing
        : upsertSong({ ...existing, options: { ...existing.options!, picture } })[0]
    if (picture === 'video' && !existing.video) void fetchVideo(videoId)
    send({ kind: 'done', data: { videoId, song } })
    return true
  }
  if (existing) rmSync(songDir(videoId), { recursive: true, force: true })
  mkdirSync(songDir(videoId), { recursive: true })
  return false
}

/* decodes the song's audio to the 44.1 kHz WAV every engine reads */
async function convertToMix(job: ActiveJob, inputPath: string): Promise<void> {
  progress(job, 'convert', 0, 'Converting to WAV')
  const ffmpeg = getStatus().ffmpeg.path
  if (!ffmpeg) throw new Error('ffmpeg is missing from the container')
  await runProcess(job, ffmpeg, [
    '-y',
    '-i',
    inputPath,
    '-af',
    'aresample=44100:resampler=soxr',
    '-ar',
    '44100',
    '-ac',
    '2',
    '-c:a',
    'pcm_s16le',
    mixWavPath(job.videoId)
  ])
}

interface SplitMeta {
  title: string
  duration: number
  addedAt: number
  startedAt: number
  source?: 'local'
  // music tags for the lyrics lookup, when the source carried them
  artist?: string
  track?: string
  album?: string
}

/* everything after the mix WAV exists: separation, storage and the library
   entry. The caller has already registered the job */
async function splitMix(
  job: ActiveJob,
  options: SplitOptions,
  picture: 'video' | 'thumbnail',
  meta: SplitMeta
): Promise<void> {
  const { videoId } = job
  const dir = songDir(videoId)
  const expected = outputStems(options)

  mkdirSync(stemsDir(videoId), { recursive: true })
  progress(job, 'separate', 0, 'Waiting for a free engine slotâ€¦')

  const release = await acquireEngine()
  try {
    if (!alive(job)) return
    const gpu = loadSettings().gpuSplit && (await hasGpuAcceleration())

    for (const id of modelsFor(options)) {
      const { name, sizeMb } = MODELS[id]
      const ok = await ensureModel(id, (pct) =>
        progress(job, 'separate', 0, `Downloading ${name} (${sizeMb} MB, one time): ${pct}%`)
      )
      if (!alive(job)) return
      if (!ok) throw new Error(`Could not download ${name}. Check the container's internet access and try again.`)
    }

    const minutes = meta.duration > 0 ? meta.duration / 60 : 4
    // ROCm builds of torch answer to 'cuda' too, so this covers AMD cards
    await separate(job, options, planSteps(options, minutes, gpu), gpu ? 'cuda' : 'cpu')
    if (!alive(job)) return

    if (!stemsPresent(videoId, expected)) throw new Error('Separation finished but stem files are missing')
    rmSync(join(dir, 'instrumental.wav'), { force: true })
    rmSync(join(dir, 'studio-vocals'), { recursive: true, force: true })

    // upstream's key detection reads the float WAVs, so it runs before they
    // are compressed; it never throws, a failure just leaves the key unknown
    progress(job, 'finalize', 0, 'Detecting key')
    const detected = await runKeyScript(keyInputs(videoId, expected))
    if (!alive(job)) return
    // re-splitting must not lose a key corrected by hand
    const key = withOverride(stamped(detected), loadSongs().find((s) => s.videoId === videoId)?.key)

    // chords and the drum kit have read the float WAVs by now, so they can
    // be stored the way the container is set up to keep them
    if (STEM_FORMAT !== 'wav') {
      progress(job, 'finalize', 0, 'Compressing stems')
      await compressSong(videoId, expected)
    }
    rmSync(mixWavPath(videoId), { force: true })

    progress(job, 'finalize', 100, 'Adding to library')
    const songs = upsertSong({
      videoId,
      title: meta.title,
      duration: meta.duration,
      addedAt: meta.addedAt,
      model: job.tag,
      stems: expected,
      took: Math.round((Date.now() - meta.startedAt) / 1000),
      options: { ...options, picture },
      key,
      ...(meta.artist ? { artist: meta.artist } : {}),
      ...(meta.track ? { track: meta.track } : {}),
      ...(meta.album ? { album: meta.album } : {}),
      ...(meta.source ? { source: meta.source } : {})
    })
    send({ kind: 'done', data: { videoId, song: songs[0] } })
    // the playback copies are not worth making the split wait for
    void buildPreviews(videoId, expected)
    // lyrics, if asked for, run in the background after the stems are ready
    maybeAutoLyrics(videoId, options)
  } finally {
    release()
  }
}

export async function startJob(
  rawUrl: string,
  _model?: string,
  stems?: string[],
  rawOptions?: unknown
): Promise<void> {
  const videoId = parseVideoId(rawUrl.trim())
  if (!videoId) {
    send({ kind: 'failed', data: { videoId: '', message: 'Could not parse a YouTube URL or video id out of that' } })
    return
  }
  if (jobs.has(videoId)) {
    send({ kind: 'failed', data: { videoId, message: 'This song is already being processed' } })
    return
  }

  const options = rawOptions ? normalizeSplit(rawOptions) : legacySplit(stems)
  // what the player shows beside the stems: the video, downloaded to play in
  // step, or only the cover image. A client that does not say gets the
  // server's default
  const picture = options.picture ?? DEFAULT_PICTURE
  const tag = splitTag(options)
  const job: ActiveJob = { videoId, tag, cancelled: false }
  jobs.set(videoId, job)
  const startedAt = Date.now()

  try {
    const addedAt = loadSongs().find((s) => s.videoId === videoId)?.addedAt ?? Date.now()
    if (reuseOrPrepare(videoId, tag, outputStems(options), picture)) {
      // the split was served from cache; still honour a new lyrics request
      maybeAutoLyrics(videoId, options)
      return
    }
    progress(job, 'metadata', 0, 'Reading video info')
    // yt-dlp is only ever handed the canonical URL built from the parsed id:
    // the text the user typed may carry more than the id (parseVideoId does
    // not anchor its patterns), and yt-dlp would read the rest as options
    const url = watchUrl(videoId)

    let raw = ''
    await runProcess(job, venvYtDlp(), [...ytDlpRuntimeArgs(), '-J', '--no-playlist', '--skip-download', '--', url], {
      onStdout: (chunk) => {
        raw += chunk
      }
    })
    let meta: { title: string; duration: number; artist?: string; track?: string; album?: string } = {
      title: 'Unknown title',
      duration: 0
    }
    try {
      const parsed = JSON.parse(raw)
      const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
      meta = {
        title: typeof parsed.title === 'string' ? parsed.title : 'Unknown title',
        duration: typeof parsed.duration === 'number' ? Math.round(parsed.duration) : 0,
        // yt-dlp fills these for music (YouTube Music, official uploads);
        // regular videos leave them unset and lyrics falls back to the title
        artist: str(parsed.artist) ?? str(parsed.creator) ?? str(parsed.uploader),
        track: str(parsed.track),
        album: str(parsed.album)
      }
      void cacheThumbnail(videoId, typeof parsed.thumbnail === 'string' ? parsed.thumbnail : undefined)
    } catch {
      throw new Error('Could not read video metadata')
    }
    if (!alive(job)) return
    job.title = meta.title
    progress(job, 'metadata', 100, meta.title)

    progress(job, 'download', 0, 'Downloading audio from YouTube')
    let maxPct = 0
    await runProcess(
      job,
      venvYtDlp(),
      [...ytDlpRuntimeArgs(), '-f', 'bestaudio/best', '--no-playlist', '-o', rawDownloadPath(videoId), '--', url],
      {
        onStdout: (chunk) => {
          for (const piece of chunk.split(/[\r\n]/)) {
            const m = piece.match(/(\d+(?:\.\d+)?)%/)
            if (!m) continue
            const pct = parseFloat(m[1])
            if (pct > maxPct && pct <= 100) {
              maxPct = pct
              progress(job, 'download', pct)
            }
          }
        }
      }
    )
    if (!alive(job)) return

    const dir = songDir(videoId)
    const rawFile = readdirSync(dir).find((f) => f.startsWith('raw.'))
    if (!rawFile) throw new Error('Download produced no file')
    const rawPath = join(dir, rawFile)

    await convertToMix(job, rawPath)
    // the download is what gets kept: the WAV made from it is ten times the
    // size and no better, and only has to exist while the split runs
    renameSync(rawPath, join(dir, `source${extname(rawPath)}`))
    if (!alive(job)) return
    progress(job, 'convert', 100)

    // the video downloads in the background: the split does not wait for it
    if (picture === 'video') void fetchVideo(videoId)

    await splitMix(job, options, picture, { ...meta, addedAt, startedAt })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (message !== 'cancelled') send({ kind: 'failed', data: { videoId, message } })
  } finally {
    jobs.delete(videoId)
  }
}

/* ---------- uploaded audio files ---------- */

// an upload is kept under a token of its content hash plus extension, so the
// same file uploaded twice maps onto the same song
const UPLOAD_TOKEN = /^([0-9a-f]{16})\.([a-z0-9]{2,5})$/

export function uploadsDir(): string {
  return join(userDataDir(), 'uploads')
}

/* streams a request body into the uploads folder and returns its token.
   The original file name goes in a sidecar, for the song title */
export async function saveUpload(body: AsyncIterable<Buffer>, fileName: string, maxBytes: number): Promise<string> {
  const ext = extname(fileName).slice(1).toLowerCase()
  if (!AUDIO_EXTENSIONS.includes(ext)) {
    throw new Error(`"${ext || 'that file type'}" is not a supported audio format`)
  }
  mkdirSync(uploadsDir(), { recursive: true })
  const partial = join(uploadsDir(), `upload-${process.pid}-${Date.now()}.part`)
  const hash = createHash('sha256')
  const out = createWriteStream(partial)
  let size = 0
  try {
    for await (const chunk of body) {
      size += chunk.length
      if (size > maxBytes) throw new Error(`The file is over the ${Math.round(maxBytes / 1024 / 1024)} MB upload limit`)
      hash.update(chunk)
      if (!out.write(chunk)) await new Promise<void>((resolve) => out.once('drain', () => resolve()))
    }
    await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())))
    if (size === 0) throw new Error('The file is empty')
  } catch (err) {
    out.destroy()
    rmSync(partial, { force: true })
    throw err
  }
  const token = `${hash.digest('hex').slice(0, 16)}.${ext}`
  renameSync(partial, join(uploadsDir(), token))
  writeFileSync(join(uploadsDir(), `${token}.json`), JSON.stringify({ name: basename(fileName) }))
  return token
}

export async function startLocalJob(
  rawToken: string,
  _model?: string,
  stems?: string[],
  rawOptions?: unknown
): Promise<void> {
  const token = String(rawToken ?? '').trim()
  const file = join(uploadsDir(), token)
  if (!UPLOAD_TOKEN.test(token) || !existsSync(file)) {
    send({ kind: 'failed', data: { videoId: '', message: 'That upload is gone. Upload the file again.' } })
    return
  }

  const videoId = localSongId(token)
  if (jobs.has(videoId)) {
    send({ kind: 'failed', data: { videoId, message: 'This song is already being processed' } })
    return
  }

  const options = rawOptions ? normalizeSplit(rawOptions) : legacySplit(stems)
  // there is no video to download for a file
  const picture = 'thumbnail'
  let name = ''
  try {
    name = String(JSON.parse(readFileSync(`${file}.json`, 'utf8')).name ?? '')
  } catch {}
  const title = name.replace(/\.[^./\\]+$/, '') || 'Uploaded file'
  // named up front, so progress events show the file while there is no
  // library entry to read the title from
  const job: ActiveJob = { videoId, title, tag: splitTag(options), cancelled: false }
  jobs.set(videoId, job)
  const startedAt = Date.now()

  try {
    const addedAt = loadSongs().find((s) => s.videoId === videoId)?.addedAt ?? Date.now()
    if (reuseOrPrepare(videoId, job.tag, outputStems(options), picture)) {
      rmSync(file, { force: true })
      rmSync(`${file}.json`, { force: true })
      return
    }

    // no metadata or download stages: ffmpeg reads the upload directly
    await convertToMix(job, file)
    if (!alive(job)) return
    progress(job, 'convert', 100)

    const duration = wavDuration(mixWavPath(videoId))
    await splitMix(job, options, picture, { title, duration, addedAt, startedAt, source: 'local' })
    // the upload becomes the song's source, like a YouTube download. Only
    // now: until the split has worked, Retry needs it where it was
    if (existsSync(songDir(videoId)) && loadSongs().some((s) => s.videoId === videoId)) {
      renameSync(file, join(songDir(videoId), `source${extname(file)}`))
      rmSync(`${file}.json`, { force: true })
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (message !== 'cancelled') send({ kind: 'failed', data: { videoId, message } })
  } finally {
    jobs.delete(videoId)
  }
}

/* uploads that never became a split (the tab closed, the job failed before
   it moved the file) are dropped after a day */
export function pruneUploads(maxAgeMs = 24 * 60 * 60 * 1000): void {
  if (!existsSync(uploadsDir())) return
  const cutoff = Date.now() - maxAgeMs
  for (const f of readdirSync(uploadsDir())) {
    const path = join(uploadsDir(), f)
    try {
      if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true })
    } catch {}
  }
}

/* Half-written files a restart or a crash left in song folders: the .part
   files every ffmpeg step writes before its rename, and the scratch folders
   a stem download makes. Nothing resumes them, so they are only taking up
   space. Run at startup, before any job can have made one of its own;
   model downloads keep their .part files, since those do resume */
export function sweepPartials(): void {
  for (const song of loadSongs()) {
    const dir = songDir(song.videoId)
    if (songBusy(song.videoId) || !existsSync(dir)) continue
    for (const sub of [dir, stemsDir(song.videoId), join(dir, 'preview')]) {
      if (!existsSync(sub)) continue
      for (const entry of readdirSync(sub)) {
        if (/\.part(\.\w+)?$/.test(entry) || (sub === dir && entry.startsWith('.export-'))) {
          console.log(`[storage] removing leftover ${song.videoId}/${sub === dir ? '' : `${basename(sub)}/`}${entry}`)
          rmSync(join(sub, entry), { recursive: true, force: true })
        }
      }
    }
  }
}

/* ---------- storage ---------- */

async function compressSong(videoId: string, stems: string[]): Promise<void> {
  const ffmpeg = getStatus().ffmpeg.path
  if (!ffmpeg) return
  for (const name of stems) {
    const wav = join(stemsDir(videoId), `${name}.wav`)
    if (!existsSync(wav)) continue
    const { result, reason } = await compressStem(ffmpeg, wav, STEM_FORMAT)
    if (result === 'kept' && reason) console.log(`[storage] ${videoId}/${name}: left as float WAV, ${reason}`)
    if (result === 'failed') console.warn(`[storage] ${videoId}/${name}: could not compress, ${reason}`)
  }
}

function folderBytes(dir: string): number {
  if (!existsSync(dir)) return 0
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    total += entry.isDirectory() ? folderBytes(path) : statSync(path).size
  }
  return total
}

let compacting = false

/* Songs split before stems were compressed are brought into line in the
   background, one at a time, so an existing library shrinks on the first
   start after an update. Only WAVs are touched: a stem already in FLAC keeps
   the depth it was stored with, and a switch to wav later converts nothing
   back, since that would only cost space. The WAV mix older songs kept
   becomes source.flac, which is exact because it was 16-bit to begin with. */
export async function compactLibrary(): Promise<void> {
  const ffmpeg = getStatus().ffmpeg.path
  if (!ffmpeg || compacting) return
  compacting = true
  let songs = 0
  let freed = 0
  try {
    for (const song of loadSongs()) {
      const { videoId } = song
      // a song being split, analysed, transcribed or previewed is still
      // using its files
      if (songBusy(videoId)) continue
      const dir = songDir(videoId)
      if (!existsSync(dir)) continue
      const before = folderBytes(dir)
      let touched = false

      if (STEM_FORMAT !== 'wav') {
        for (const name of stemsFor(song)) {
          // compressing a song takes a while; work may have started on it since
          if (songBusy(videoId)) break
          const wav = join(stemsDir(videoId), `${name}.wav`)
          if (!existsSync(wav)) continue
          if (existsSync(wav.replace(/\.wav$/, '.flac'))) {
            // finished before a restart cut the tidy-up short
            rmSync(wav, { force: true })
            touched = true
            continue
          }
          const { result, reason } = await compressStem(ffmpeg, wav, STEM_FORMAT)
          if (result === 'compressed') touched = true
          else if (reason) console.log(`[storage] ${videoId}/${name}: left as float WAV, ${reason}`)
        }
      }

      const mix = mixWavPath(videoId)
      const source = sourceFile(videoId)
      if (existsSync(mix) && source === mix && !songBusy(videoId)) {
        if (await flacCopy(ffmpeg, mix, join(dir, 'source.flac'))) {
          rmSync(mix, { force: true })
          touched = true
        }
      }

      if (touched) {
        songs++
        freed += before - folderBytes(dir)
        console.log(`[storage] ${videoId}: ${(before / 1048576).toFixed(0)} MB to ${(folderBytes(dir) / 1048576).toFixed(0)} MB`)
      }
    }
  } finally {
    compacting = false
  }
  if (songs) console.log(`[storage] compacted ${songs} songs, ${(freed / 1073741824).toFixed(2)} GB freed`)
}

async function separate(job: ActiveJob, o: SplitOptions, steps: PlannedStep[], device: string): Promise<void> {
  const { videoId } = job
  const dir = songDir(videoId)
  const stems = stemsDir(videoId)
  const mix = mixWavPath(videoId)
  const instrumental = join(dir, 'instrumental.wav')
  const studioDir = join(dir, 'studio-vocals')
  const wantsVocals = o.stems.includes('vocals')
  const vocalsFirst = o.studioVocals && wantsVocals
  const total = steps.reduce((sum, s) => sum + s.seconds, 0) || 1
  let done = 0

  for (const { step, seconds } of steps) {
    if (!alive(job)) return
    const start = (done / total) * 100
    const span = (seconds / total) * 100
    done += seconds
    // each step reports 0-100; the bar only ever moves forward
    let last = start
    const onPct = (pct: number, message?: string): void => {
      const mapped = Math.max(last, Math.min(99, start + (pct / 100) * span))
      last = mapped
      progress(job, 'separate', Math.round(mapped), message)
    }

    if (step === 'vocals') {
      onPct(0, 'Separating vocals')
      const out = o.engine === 'quick' ? stems : studioDir
      await runPython(job, roformerScript(), [
        '--input',
        mix,
        '--out',
        out,
        '--ckpt-dir',
        modelsDir(),
        '--device',
        device,
        ...(o.secondPass ? ['--second-pass'] : []),
        ...(o.engine === 'quick' ? ['--instrumental', instrumental] : [])
      ], onPct)
    } else if (step === 'demucs' || step === 'demucs6') {
      const wanted = o.stems.filter((s) => !(vocalsFirst && s === 'vocals'))
      if (wanted.length === 0) continue
      onPct(0, `Separating ${wanted.join(', ')}`)
      await runPython(job, separateScript(), [
        '--input',
        vocalsFirst ? instrumental : mix,
        '--out',
        stems,
        '--model',
        step === 'demucs6' ? 'htdemucs_6s' : 'htdemucs',
        '--device',
        device,
        '--shifts',
        o.secondPass ? '2' : '1',
        '--only',
        wanted.join(',')
      ], onPct)
    } else if (step === 'sw') {
      onPct(0, `Separating ${o.stems.join(', ')}`)
      await runPython(job, msstScript(), [
        '--model',
        'bs_roformer_sw',
        '--input',
        mix,
        '--out',
        stems,
        '--ckpt-dir',
        modelsDir(),
        '--device',
        device,
        '--only',
        o.stems.join(','),
        ...(o.secondPass ? ['--second-pass'] : []),
        ...(vocalsFirst ? ['--average', `vocals=${join(studioDir, 'vocals.wav')}`] : [])
      ], onPct)
    } else if (step === 'chords') {
      onPct(0, 'Working out the key and chords')
      const { paths, source } = chordInputs(videoId)
      await runChords(videoId, paths, source, device, job, onPct)
    } else if (step === 'drumsep') {
      onPct(0, 'Splitting the drum kit')
      const drums = join(stems, 'drums.wav')
      if (!existsSync(drums)) throw new Error('The drums stem is missing, so the kit cannot be split')
      await runPython(job, msstScript(), [
        '--model',
        'drumsep',
        '--input',
        drums,
        '--out',
        stems,
        '--ckpt-dir',
        modelsDir(),
        '--device',
        device,
        ...(o.secondPass ? ['--second-pass'] : [])
      ], onPct)
      rmSync(drums, { force: true })
    }
  }
}

/* runs a separation script, forwarding its JSON progress lines */
function runPython(
  job: ActiveJob,
  script: string,
  args: string[],
  onPct: (pct: number, message?: string) => void
): Promise<void> {
  return runProcess(job, venvPython(), [script, ...args], {
    onLine: (line) => {
      let parsed: Record<string, unknown>
      try {
        parsed = JSON.parse(line)
      } catch {
        return
      }
      if (parsed.type !== 'progress') return
      const pct = Number(parsed.pct ?? 0)
      const message = typeof parsed.message === 'string' ? parsed.message : undefined
      if (message && pct === 0) onPct(0, message)
      else onPct(pct, message)
    }
  })
}

function runProcess(
  job: ActiveJob,
  cmd: string,
  args: string[],
  opts: { onStdout?: (chunk: string) => void; onLine?: (line: string) => void } = {}
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!alive(job)) return reject(new Error('cancelled'))
    const child = spawn(cmd, args, { env: process.env })
    job.proc = child

    let stdoutTail = ''
    let stderrTail = ''
    // scripts print {"type": "error"} before exiting; that beats a stderr tail
    let scriptError: string | null = null

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString()
      stdoutTail = (stdoutTail + text).slice(-2000)
      opts.onStdout?.(text)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000)
    })
    if (child.stdout) {
      const rl = createInterface({ input: child.stdout })
      rl.on('line', (line) => {
        if (line.includes('"error"')) {
          try {
            const parsed = JSON.parse(line)
            if (parsed.type === 'error') scriptError = String(parsed.message)
          } catch {}
        }
        opts.onLine?.(line)
      })
    }

    child.on('error', reject)
    child.on('close', (code) => {
      if (!alive(job)) return reject(new Error('cancelled'))
      if (code === 0 && !scriptError) return resolve()
      if (scriptError) {
        // lyrics, notes and chords run on their own: their message says enough
        const side = ['lyrics', 'notes', 'chords'].includes(job.tag)
        return reject(new Error(side ? scriptError : `Separation failed: ${scriptError}`))
      }
      const detail =
        stderrTail.split('\n').filter(Boolean).slice(-2).join(' / ') ||
        stdoutTail.split('\n').filter(Boolean).slice(-1).join('')
      const name = cmd.split(/[\\/]/).pop()
      reject(new Error(detail ? `${name} exited (${code}): ${detail}` : `${name} exited with code ${code}`))
    })
  })
}

export function cancelJob(videoId?: string): void {
  const targets = videoId ? ([jobs.get(videoId)].filter(Boolean) as ActiveJob[]) : Array.from(jobs.values())
  for (const job of targets) {
    job.cancelled = true
    try {
      job.proc?.kill('SIGKILL')
    } catch {}
    jobs.delete(job.videoId)
    rmSync(songDir(job.videoId), { recursive: true, force: true })
    send({ kind: 'failed', data: { videoId: job.videoId, message: 'Cancelled' } })
  }
}
