import type {
  AppSettings,
  EngineStatus,
  EnvEvent,
  EnvStatus,
  JobEvent,
  SearchResult,
  Song,
  StemKitApi,
  ChordData,
  ChordsEvent,
  NoteData,
  NotesEvent,
  LyricsCandidate,
  LyricsData,
  LyricsEvent,
  UpdateEvent,
  VideoEvent,
  StemPanMap,
  SongKey
} from '../shared/types'
import { playbackFormats } from '../shared/playback'
import { AUDIO_EXTENSIONS } from '../shared/local'

/* Browser implementation of the window.stemkit bridge. The desktop preload
   forwards these calls to the Electron main process over IPC; here they go
   to the StemKit server over HTTP, and main-process pushes arrive as
   server-sent events on /api/events */

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const text = await res.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null
  }
  if (!res.ok) {
    const message =
      data && typeof data === 'object' && 'error' in data ? String((data as { error: unknown }).error) : ''
    throw new Error(message || `${method} ${path} failed (HTTP ${res.status})`)
  }
  return data as T
}

type Listener = (data: unknown) => void
const listeners = new Map<string, Set<Listener>>()

function connectEvents(): void {
  const source = new EventSource('/api/events')
  source.onmessage = (msg) => {
    let envelope: { channel: string; data: unknown }
    try {
      envelope = JSON.parse(msg.data)
    } catch {
      return
    }
    listeners.get(envelope.channel)?.forEach((cb) => cb(envelope.data))
  }
  // EventSource reconnects on its own after a dropped connection, and the
  // server replays the progress of any split still running
}

function subscribe<T>(channel: string, cb: (data: T) => void): () => void {
  let set = listeners.get(channel)
  if (!set) {
    set = new Set()
    listeners.set(channel, set)
  }
  const listener = cb as Listener
  set.add(listener)
  return () => {
    set.delete(listener)
  }
}

/* the browser's file picker. Resolves null when it is dismissed; browsers
   without the cancel event just leave the promise waiting, which is harmless */
function chooseFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null))
    input.addEventListener('cancel', () => resolve(null))
    input.click()
  })
}

async function uploadAudioFile(file: File): Promise<string> {
  const res = await fetch('/api/uploads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
    body: file
  })
  const data = (await res.json().catch(() => null)) as { token?: string; error?: string } | null
  if (!res.ok || !data?.token) throw new Error(data?.error || `Upload failed (HTTP ${res.status})`)
  return data.token
}

function download(href: string): void {
  const a = document.createElement('a')
  a.href = href
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
}

const api: StemKitApi = {
  envStatus: () => request<EnvStatus>('GET', '/api/status'),
  envBootstrap: () => request<boolean>('POST', '/api/env/bootstrap'),
  envUpdateYtDlp: () => request<boolean>('POST', '/api/env/update-ytdlp'),
  listSongs: () => request<Song[]>('GET', '/api/songs'),
  deleteSong: async (videoId) => {
    await request('DELETE', `/api/songs/${encodeURIComponent(videoId)}`)
  },
  getBuffers: async (videoId, only) => {
    const id = encodeURIComponent(videoId)
    const stems = only ?? (await request<string[]>('GET', `/api/songs/${id}/stems`))
    const out: Record<string, Uint8Array> = {}
    await Promise.all(
      stems.map(async (stem) => {
        const res = await fetch(`/api/songs/${id}/stems/${encodeURIComponent(stem)}.wav`)
        if (!res.ok) throw new Error(`Missing stem ${stem} (HTTP ${res.status})`)
        out[stem] = new Uint8Array(await res.arrayBuffer())
      })
    )
    return out
  },
  stemFormats: () => {
    const probe = document.createElement('audio')
    return playbackFormats(
      navigator.userAgent,
      (type) => probe.canPlayType(type) !== '',
      typeof WebAssembly === 'object' && typeof Worker === 'function'
    )
  },

  getStemBuffer: async (videoId, stem, format = 'm4a') => {
    const id = encodeURIComponent(videoId)
    const name = encodeURIComponent(stem)
    const res = await fetch(`/api/songs/${id}/stems/${name}.${format}`)
    const type = res.headers.get('content-type') ?? ''
    if (!res.ok || !type.startsWith('audio/')) {
      throw new Error(`no ${format} copy (HTTP ${res.status} ${type || 'no type'})`)
    }
    return {
      bytes: new Uint8Array(await res.arrayBuffer()),
      compressed: format !== 'wav',
      type,
      format
    }
  },
  getStemPan: (videoId) => request<StemPanMap>('GET', `/api/songs/${encodeURIComponent(videoId)}/pan`),
  setStemPan: async (videoId, pans) => {
    await request('PUT', `/api/songs/${encodeURIComponent(videoId)}/pan`, pans)
  },
  exportStem: async (videoId, stem) => {
    download(`/api/songs/${encodeURIComponent(videoId)}/stems/${encodeURIComponent(stem)}.wav?download=1`)
    return { saved: true }
  },
  detectKey: (videoId, force) =>
    request<SongKey>('POST', `/api/songs/${encodeURIComponent(videoId)}/key`, { force: force === true }),
  setKeyOverride: (videoId, override) =>
    request<SongKey>('PUT', `/api/songs/${encodeURIComponent(videoId)}/key`, { override }),
  getPitch: async (videoId) =>
    (await request<{ semitones: number }>('GET', `/api/songs/${encodeURIComponent(videoId)}/pitch`)).semitones,
  setPitch: async (videoId, semitones) => {
    await request('PUT', `/api/songs/${encodeURIComponent(videoId)}/pitch`, { semitones })
  },
  // the dialog renders in the browser; the server collects the files and
  // hands them back as one download (the file, or a zip of the folder)
  exportDownloads: true,
  exportBegin: (kind, name) => request<{ token: string; path: string }>('POST', '/api/export', { kind, name }),
  exportWrite: async (token, fileName, wav) => {
    const query = fileName ? `?name=${encodeURIComponent(fileName)}` : ''
    const res = await fetch(`/api/export/${encodeURIComponent(token)}/file${query}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: wav as BodyInit
    })
    if (!res.ok) {
      let message = ''
      try {
        message = String((await res.json()).error ?? '')
      } catch {}
      throw new Error(message || `Export failed (HTTP ${res.status})`)
    }
    return `/api/export/${token}`
  },
  exportEnd: async (token) => {
    await request('POST', `/api/export/${encodeURIComponent(token)}/end`)
  },
  exportReveal: async (path) => {
    download(path)
  },
  getMix: async (videoId) => {
    const res = await fetch(`/api/songs/${encodeURIComponent(videoId)}/mix`)
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`Could not load the original mix (HTTP ${res.status})`)
    return new Uint8Array(await res.arrayBuffer())
  },
  searchYouTube: (query) => request<SearchResult[]>('GET', `/api/search?q=${encodeURIComponent(query)}`),
  startJob: (url, model, stems, options) =>
    request<{ started: boolean }>('POST', '/api/jobs', { url, model, stems, options }),
  // the file goes to the server first; the token it returns stands in for
  // the path the desktop app would have
  pickAudioFile: async () => {
    const file = await chooseFile(`audio/*,${AUDIO_EXTENSIONS.map((e) => `.${e}`).join(',')}`)
    return file ? uploadAudioFile(file) : null
  },
  // a file dropped on the window takes the same route as a picked one
  uploadAudioFile: (file) => uploadAudioFile(file),
  startLocalJob: (token, model, stems, options) =>
    request<{ started: boolean }>('POST', '/api/jobs/local', { token, model, stems, options }),
  cancelJob: async (videoId) => {
    await request('POST', '/api/jobs/cancel', { videoId })
  },
  openExternal: async (url) => {
    if (/^https:\/\/(www\.)?(youtube\.com|youtu\.be)\//.test(url)) {
      window.open(url, '_blank', 'noopener')
    }
  },
  getAppVersion: () => request<string>('GET', '/api/version'),
  // the container updates by pulling a new image, never in place
  checkForUpdates: async () => ({ ok: false }),
  installUpdate: () => undefined,
  getSettings: () => request<AppSettings>('GET', '/api/settings'),
  setSettings: (patch) => request<AppSettings>('PUT', '/api/settings', patch),
  getThumb: async (videoId) =>
    (await request<{ url: string | null }>('GET', `/api/thumbs/${encodeURIComponent(videoId)}`)).url,
  onThumbCached: (cb) => subscribe<string>('thumb:cached', cb),
  enginesStatus: () => request<EngineStatus>('GET', '/api/engines'),
  fetchEngine: async (which) => {
    await request('POST', `/api/engines/${which}`)
  },
  onUpdateEvent: (cb) => subscribe<UpdateEvent>('update:event', cb),
  onJobEvent: (cb) => subscribe<JobEvent>('job:event', cb),
  onEnvEvent: (cb) => subscribe<EnvEvent>('env:event', cb),
  onSettingsChange: (cb) => subscribe<AppSettings>('settings:changed', cb),
  fetchVideo: async (videoId) => {
    await request('POST', `/api/songs/${encodeURIComponent(videoId)}/video`)
  },
  onVideoEvent: (cb) => subscribe<VideoEvent>('video:event', cb),
  getChords: async (videoId) => {
    try {
      return await request<ChordData>('GET', `/api/songs/${encodeURIComponent(videoId)}/chords`)
    } catch {
      return null
    }
  },
  detectChords: async (videoId) => {
    await request('POST', `/api/songs/${encodeURIComponent(videoId)}/chords`)
  },
  onChordsEvent: (cb) => subscribe<ChordsEvent>('chords:event', cb),
  getNotes: async (videoId, stem, model) => {
    try {
      const q = model ? `?model=${encodeURIComponent(model)}` : ''
      return await request<NoteData>(
        'GET',
        `/api/songs/${encodeURIComponent(videoId)}/notes/${encodeURIComponent(stem)}${q}`
      )
    } catch {
      return null
    }
  },
  transcribe: async (videoId, stem, model) => {
    const q = model ? `?model=${encodeURIComponent(model)}` : ''
    await request('POST', `/api/songs/${encodeURIComponent(videoId)}/notes/${encodeURIComponent(stem)}${q}`)
  },
  onNotesEvent: (cb) => subscribe<NotesEvent>('notes:event', cb),
  getLyrics: async (videoId) => {
    try {
      return await request<LyricsData>('GET', `/api/songs/${encodeURIComponent(videoId)}/lyrics`)
    } catch {
      return null
    }
  },
  findLyrics: async (videoId, hint) => {
    await request('POST', `/api/songs/${encodeURIComponent(videoId)}/lyrics`, hint ?? {})
  },
  getLyricsCandidates: async (videoId) => {
    try {
      return await request<LyricsCandidate[]>(
        'GET',
        `/api/songs/${encodeURIComponent(videoId)}/lyrics/candidates`
      )
    } catch {
      return []
    }
  },
  onLyricsEvent: (cb) => subscribe<LyricsEvent>('lyrics:event', cb),
  setChordLabel: (videoId, start, label) =>
    request<ChordData>('PUT', `/api/songs/${encodeURIComponent(videoId)}/chords/segment`, { start, label })
}

window.stemkit = api
connectEvents()
