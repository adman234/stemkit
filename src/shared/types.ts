export type StemId =
  | 'vocals'
  | 'drums'
  | 'bass'
  | 'other'
  | 'piano'
  | 'guitar'
  // pieces of the drums stem, when the drum kit split is on
  | 'kick'
  | 'snare'
  | 'toms'
  | 'hihat'
  | 'ride'
  | 'crash'

// web version: which separation engine a split uses (see shared/engines.ts)
export type EngineId = 'quick' | 'best'

export interface SplitOptions {
  engine: EngineId
  // instruments asked for: vocals, drums, bass, guitar, piano, other
  stems: StemId[]
  // dedicated vocal model (Mel-Band Roformer) in addition to the engine
  studioVocals: boolean
  // denser overlap (Demucs: two shifted passes); small gain, about twice the time
  secondPass: boolean
  // split the drums stem into kick, snare, toms, hi-hat, ride and crash
  drumKit: boolean
  // work out the key and the chord progression
  chords: boolean
  // find the lyrics online and time them to the singing
  lyrics?: boolean
  // what plays beside the stems: the video, downloaded to stay in step, or
  // only the cover image. Absent on songs from before the choice existed
  picture?: 'video' | 'thumbnail'
}

export interface ChordSegment {
  start: number
  end: number
  // the chord as shown, e.g. 'F#:min7', or 'N' for no chord
  label: string
  // what the model said before rare qualities were folded in
  raw: string
  // set when the chord was corrected by hand in the player
  user?: string
}

export interface ChordData {
  key: {
    tonic: string
    mode: string
    name: string
    // 0 to 1: how far clear of the best key that is not the relative one
    confidence: number
    alternative: string
    relative: string
  }
  tempo: number | null
  beats: number[]
  segments: ChordSegment[]
  duration: number
  // which audio it listened to
  source: string
  model: string
}

// one note heard in a stem, from the transcription model
export interface NoteEvent {
  start: number
  end: number
  // MIDI note number, 60 is middle C
  pitch: number
  // 1 to 127, how strongly the model heard it
  velocity: number
  // pitch bend in thirds of a semitone, sampled evenly from start to end;
  // absent when the note holds its pitch
  bend?: number[]
}

export interface NoteData {
  // which stem was transcribed
  stem: string
  notes: NoteEvent[]
  duration: number
  // which audio it listened to
  source: string
  model: string
}

export interface ModelStatus {
  id: string
  name: string
  sizeMb: number
  ready: boolean
  downloading: boolean
  pct?: number
}
export type StemPanMap = Partial<Record<StemId, number>>

// which GPU vendor GPU acceleration targets: NVIDIA via CUDA torch (windows
// + linux), AMD via ROCm torch (linux only)
export type GpuVendor = 'nvidia' | 'amd'

export const DEFAULT_STEMS: string[] = ['vocals', 'drums', 'bass', 'other']

// roformer_hybrid = mel-band roformer vocals + htdemucs drums/bass/other
export const MODEL_DEFAULT = 'roformer_hybrid'
export const MODEL_EXTENDED = 'htdemucs_6s'

export interface SongKey {
  detected: string | null
  override?: string
  // detection algorithm that produced `detected` (absent: 1, before the
  // chroma fix); an older detected key is redone on the next open
  version?: number
}

export interface Song {
  videoId: string
  title: string
  duration: number
  addedAt: number
  model?: string
  stems?: string[]
  took?: number
  // web version: the engine and options the song was split with
  options?: SplitOptions
  // web version: a downloaded video file is on the server for this song
  video?: boolean
  // web version: key and chords have been worked out for this song
  chords?: boolean
  // web version: the stems transcribed into notes
  notes?: string[]
  // web version: lyrics have been found and timed for this song
  lyrics?: boolean
  // music metadata from the source, used to look lyrics up
  artist?: string
  track?: string
  album?: string
  // web version: when the stems were last loaded for playing, which is what
  // STEMKIT_KEEP_DAYS measures a song's age from
  lastPlayedAt?: number
  // local audio files carry their own mix; absent means a YouTube source
  source?: 'local'
  key?: SongKey
}

// web version: progress of a video download
export interface VideoEvent {
  videoId: string
  pct?: number
  ready?: boolean
  error?: string
}

// web version: progress of chord detection on a song already in the library
export interface ChordsEvent {
  videoId: string
  running?: boolean
  ready?: boolean
  error?: string
}

// web version: progress of note transcription on one stem
export interface NotesEvent {
  videoId: string
  stem: string
  // which note model: 'ymt3' or 'basic-pitch'
  model?: string
  running?: boolean
  ready?: boolean
  error?: string
}

// web version: one word of timed lyrics
export interface LyricsWord {
  start: number
  end: number
  text: string
}

// web version: one line of lyrics, with its words timed when the model could
// follow it; start/end are absent on a line shown but never timed
export interface LyricsLine {
  start?: number
  end?: number
  text: string
  words: LyricsWord[]
  // the line kept its own rough timing: the model could not follow it
  estimated?: boolean
}

export interface LyricsData {
  source: string
  id?: number
  artist?: string | null
  track?: string | null
  album?: string | null
  instrumental: boolean
  // the lyrics came with line times from the source
  synced: boolean
  // the words were timed against the vocals by the alignment model
  aligned: boolean
  lines: LyricsLine[]
  model?: string | null
  // no lyrics were found: the words were written down from the vocals by a
  // speech model, so expect mistakes
  transcribed?: boolean
  // the language the words are in, when a model worked it out (ISO 639-1)
  language?: string | null
  // seconds the source's line times were moved by to meet the singing (a
  // music video with an intro the album version doesn't have)
  offset?: number
}

// web version: one of the lyrics search results, for a "wrong song?" list
export interface LyricsCandidate {
  id: number
  artist: string
  track: string
  album?: string
  duration?: number
  synced: boolean
  plain: boolean
  instrumental: boolean
  // 0..1, how well it matches the song; the list is sorted by it
  match: number
}

// web version: what to look for when lyrics are searched again by hand
export interface LyricsRequest {
  artist?: string
  track?: string
  // use this search result (a LyricsCandidate id) instead of searching
  id?: number
  // skip the search and write the words down from the vocals
  transcribe?: boolean
}

// web version: progress of a lyrics lookup on a song
export interface LyricsEvent {
  videoId: string
  running?: boolean
  ready?: boolean
  error?: string
  // the search found nothing: the player can offer a manual retry
  notFound?: boolean
  // what the lookup is doing now, and how far along (0-100)
  message?: string
  pct?: number
}

export interface AppSettings {
  shifts: 1 | 2
  htdemucsFt: boolean
  roformerVocals: boolean
  // windows/linux: separate on the GPU instead of the CPU. The toggle is only
  // rendered when an NVIDIA GPU (cuda torch) or an AMD GPU on linux (rocm
  // torch) is detected; enabling it downloads the ~2.5GB GPU build of torch
  // on first use
  gpuSplit: boolean
  // web version: also download the video with each split, so playback runs
  // from the server instead of streaming from YouTube
  downloadVideo: boolean
  // tallest video to download (360, 480 or 720)
  videoHeight: number
  // on a touch device, stop playing when the app goes to the background
  pauseWhenHidden: boolean
  // which set of defaults this file was written against, so a change to them
  // reaches an install that already has a settings file
  rev?: number
  // hide the YouTube video while playing: stems are always played locally,
  // this stops streaming the video and falls back to cached thumbnails
  hideVideo: boolean
  // format used when exporting stems: wav is the lossless source format,
  // aac (.m4a) is transcoded on export via the bundled ffmpeg. mp3 isn't an
  // option — the bundled ffmpeg is a minimal static build without libmp3lame
  exportFormat: 'wav' | 'aac'
  // absolute path: every finished split is copied out of the app's own storage
  // into a <exportFolder>/<song>/ folder as soon as it lands in the library.
  // Empty means "stay in the library only"
  exportFolder: string
}

export const SETTINGS_REV = 2

export const DEFAULT_SETTINGS: AppSettings = {
  shifts: 1,
  htdemucsFt: false,
  roformerVocals: false,
  gpuSplit: true,
  downloadVideo: true,
  videoHeight: 720,
  pauseWhenHidden: true,
  hideVideo: false,
  exportFormat: 'wav',
  exportFolder: '',
  rev: SETTINGS_REV
}

export const VIDEO_HEIGHTS = [360, 480, 720]

export interface EngineStatus {
  vocalsDownloading: boolean
  vocalsReady: boolean
  ftDownloading: boolean
  ftVerified: boolean
  // gpu torch engine (windows/linux; cuda for nvidia, rocm for amd on linux)
  gpuDownloading: boolean
  gpuReady: boolean
  // web version: optional model checkpoints and their download state
  models?: ModelStatus[]
}

export interface EnvStatus {
  python: { found: boolean; path?: string; version?: string }
  ffmpeg: { found: boolean; path?: string }
  ready: boolean
  bootstrapping: boolean
  updating: boolean
  gpu?: boolean
  // windows/linux only: which GPU vendor was detected (gates the GPU toggle
  // in Settings; amd is only detected on linux)
  gpuVendor?: GpuVendor
}

export interface EnvEvent {
  message: string
  level: 'info' | 'error' | 'success'
}

export type JobStage = 'metadata' | 'download' | 'convert' | 'separate' | 'finalize'

export interface JobProgress {
  videoId: string
  title?: string
  stage: JobStage
  pct: number
  message?: string
  model?: string
}

export interface JobDone {
  videoId: string
  song: Song
}

export interface JobFailed {
  videoId: string
  message: string
}

export type JobEvent =
  | { kind: 'progress'; data: JobProgress }
  | { kind: 'done'; data: JobDone }
  | { kind: 'failed'; data: JobFailed }

export interface SearchResult {
  videoId: string
  title: string
  channel?: string
  duration?: number
}

export interface UpdateEvent {
  status: 'checking' | 'available' | 'none' | 'progress' | 'downloaded' | 'error'
  version?: string
  pct?: number
}

export interface StemKitApi {
  envStatus(): Promise<EnvStatus>
  envBootstrap(): Promise<boolean>
  envUpdateYtDlp(): Promise<boolean>
  listSongs(): Promise<Song[]>
  deleteSong(videoId: string): Promise<void>
  clearLibrary?(): Promise<void>
  // stems: only these (export); omitted = every stem of the song
  getBuffers(videoId: string, stems?: string[]): Promise<Record<string, Uint8Array>>
  // web version: the playback formats this browser can decode, best first
  stemFormats?(): string[]
  // web version: one stem at a time, so a phone never holds the whole song
  // in memory twice over. compressed is false when it fell back to the WAV
  getStemBuffer?(
    videoId: string,
    stem: string,
    format?: string
  ): Promise<{ bytes: Uint8Array; compressed: boolean; type?: string; format?: string }>
  getStemPan(videoId: string): Promise<StemPanMap>
  // force retries a detection that already ran (normally a stored result is final)
  detectKey(videoId: string, force?: boolean): Promise<SongKey>
  setKeyOverride(videoId: string, override: string | null): Promise<SongKey>
  setStemPan(videoId: string, pans: StemPanMap): Promise<void>
  getPitch(videoId: string): Promise<number>
  setPitch(videoId: string, semitones: number): Promise<void>
  exportStem(videoId: string, stem: string): Promise<{ saved: boolean; path?: string }>
  exportBegin(kind: 'file' | 'folder', name: string): Promise<{ token: string; path: string } | null>
  exportWrite(token: string, fileName: string | null, wav: Uint8Array): Promise<string>
  exportEnd(token: string): Promise<void>
  // opens the OS file manager at a path an export wrote this run (others are refused)
  exportReveal(path: string): Promise<void>
  // web version: an export is fetched as a download instead of saved to a
  // folder, and exportReveal starts that download again
  exportDownloads?: true
  getMix(videoId: string): Promise<Uint8Array | null>
  searchYouTube(query: string): Promise<SearchResult[]>
  // options is only understood by the web server; the desktop app ignores it
  startJob(
    url: string,
    model?: string,
    stems?: string[],
    options?: SplitOptions
  ): Promise<{ started: boolean }>
  // desktop: a path from the file dialog. Web: the browser uploads the file
  // and gets back a token that startLocalJob takes in place of the path
  pickAudioFile(): Promise<string | null>
  startLocalJob(
    filePath: string,
    model?: string,
    stems?: string[],
    options?: SplitOptions
  ): Promise<{ started: boolean }>
  pickFolder?(): Promise<string | null>
  // absolute path of a File dropped into the window (preload-side webUtils)
  getPathForFile?(file: File): string
  // web version: uploads a dropped file and returns the token startLocalJob takes
  uploadAudioFile?(file: File): Promise<string>
  cancelJob(videoId?: string): Promise<void>
  openExternal(url: string): Promise<void>
  getAppVersion(): Promise<string>
  checkForUpdates(): Promise<{ ok: boolean }>
  installUpdate(): void
  getSettings(): Promise<AppSettings>
  setSettings(patch: Partial<AppSettings>): Promise<AppSettings>
  getThumb(videoId: string): Promise<string | null>
  onThumbCached(cb: (videoId: string) => void): () => void
  enginesStatus(): Promise<EngineStatus>
  fetchEngine(which: string): Promise<void>
  onUpdateEvent(cb: (ev: UpdateEvent) => void): () => void
  onShowAbout?(cb: () => void): () => void
  onJobEvent(cb: (ev: JobEvent) => void): () => void
  onEnvEvent(cb: (ev: EnvEvent) => void): () => void
  onSettingsChange(cb: (settings: AppSettings) => void): () => void
  // web version only: downloading the video for local playback
  fetchVideo?(videoId: string): Promise<void>
  onVideoEvent?(cb: (ev: VideoEvent) => void): () => void
  // web version only: key and chords
  getChords?(videoId: string): Promise<ChordData | null>
  detectChords?(videoId: string): Promise<void>
  // corrects one chord by hand; null puts the detected one back
  setChordLabel?(videoId: string, start: number, label: string | null): Promise<ChordData>
  onChordsEvent?(cb: (ev: ChordsEvent) => void): () => void
  // web version only: notes transcribed from one stem, with a given note
  // model (defaults to the heavy one server-side)
  getNotes?(videoId: string, stem: string, model?: string): Promise<NoteData | null>
  transcribe?(videoId: string, stem: string, model?: string): Promise<void>
  onNotesEvent?(cb: (ev: NotesEvent) => void): () => void
  // web version only: lyrics found online and timed to the singing
  getLyrics?(videoId: string): Promise<LyricsData | null>
  // hint overrides the stored artist/track when a search found nothing
  findLyrics?(videoId: string, hint?: LyricsRequest): Promise<void>
  // the ranked search results from the last lookup, best first
  getLyricsCandidates?(videoId: string): Promise<LyricsCandidate[]>
  onLyricsEvent?(cb: (ev: LyricsEvent) => void): () => void
}
