import { useEffect, useState } from 'react'
import type { LyricsCandidate, LyricsRequest } from '../../../shared/types'
import { MicIcon } from './Icons'
import { Sheet } from './Sheet'

interface Props {
  videoId: string
  duration: number
  title: string
  artist?: string
  track?: string
  // the search result in use now, marked in the list
  currentId?: number
  onPick: (request: LyricsRequest) => void
  onClose: () => void
}

function clock(seconds: number): string {
  const s = Math.round(seconds)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/* LRCLIB holds the same song many times over: one row per artist, title and
   album, the best match of each (the list comes sorted by match) */
function distinct(list: LyricsCandidate[], currentId?: number): LyricsCandidate[] {
  const rows = new Map<string, LyricsCandidate>()
  for (const c of list) {
    const key = [c.artist, c.track, c.album ?? ''].join('\n').toLowerCase()
    if (!rows.has(key) || c.id === currentId) rows.set(key, c)
  }
  return [...rows.values()]
}

/* a video's name cut down to what to search for: "Artist - Title (Official
   Video) [4K]" gives the title, and the artist when the song has none stored */
export function searchTerms(title: string, artist?: string, track?: string): { artist: string; track: string } {
  if (track) return { artist: artist ?? '', track }
  const bare = title.replace(/\s*[([【][^)\]】]*[)\]】]/g, '').split('|')[0].trim() || title
  const [first, ...rest] = bare.split(/\s+[-\u2013\u2014]\s+/)
  return rest.length ? { artist: first, track: rest.join(' - ') } : { artist: artist ?? '', track: bare }
}

function detail(c: LyricsCandidate, duration: number): string {
  const parts = [c.artist]
  if (c.album && c.album !== c.track) parts.push(c.album)
  if (c.duration) {
    const off = duration ? Math.round(c.duration - duration) : 0
    parts.push(Math.abs(off) >= 5 ? `${clock(c.duration)} (${off > 0 ? '+' : '−'}${clock(Math.abs(off))})` : clock(c.duration))
  }
  return parts.join(' · ')
}

/* "Wrong song?": the other lyrics the search turned up, a search by artist and
   title, and writing the words down from the vocals when nobody has them */
export function LyricsPicker({
  videoId,
  duration,
  title,
  artist: songArtist,
  track: songTrack,
  currentId,
  onPick,
  onClose
}: Props): React.ReactElement {
  const [found, setFound] = useState<LyricsCandidate[] | null>(null)
  const [terms, setTerms] = useState(() => searchTerms(title, songArtist, songTrack))
  const { artist, track } = terms

  useEffect(() => {
    let alive = true
    const list = window.stemkit.getLyricsCandidates?.(videoId) ?? Promise.resolve([])
    void list.then((c) => {
      if (alive) setFound(distinct(c, currentId))
    })
    return () => {
      alive = false
    }
  }, [videoId, currentId])

  const pick = (request: LyricsRequest): void => {
    onPick(request)
    onClose()
  }

  const input =
    'no-drag h-11 w-full rounded-md bg-white/[0.06] px-3 text-[16px] sm:text-[14px] text-white outline-none border border-white/10 focus:border-white/30'

  return (
    <Sheet title="Choose lyrics" onClose={onClose}>
      {found && found.length > 0 && (
        <ul className="-mx-1 mb-4 max-h-[38vh] overflow-y-auto overscroll-contain space-y-1">
          {found.map((c) => {
            const current = c.id === currentId
            return (
              <li key={c.id}>
                <button
                  onClick={() => (current ? onClose() : pick({ id: c.id }))}
                  aria-current={current || undefined}
                  className={`no-drag w-full min-h-[52px] px-3 py-2 rounded-lg text-left flex items-center gap-3 transition-colors ${
                    current ? 'bg-violet-500/20' : 'hover:bg-white/[0.06]'
                  }`}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[14px] text-white">{c.track}</span>
                    <span className="block truncate text-[12px] text-white/45">{detail(c, duration)}</span>
                  </span>
                  <span className={`shrink-0 text-[11px] font-medium ${current ? 'text-violet-200' : 'text-white/45'}`}>
                    {current ? 'In use' : c.synced ? 'Timed' : c.instrumental ? 'Instrumental' : 'Text only'}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault()
          pick({ artist: artist.trim(), track: track.trim() })
        }}
        className="space-y-2"
      >
        <label className="block text-[12px] text-white/50 space-y-1">
          <span>Artist</span>
          <input value={artist} onChange={(e) => setTerms({ artist: e.target.value, track })} className={input} />
        </label>
        <label className="block text-[12px] text-white/50 space-y-1">
          <span>Title</span>
          <input value={track} onChange={(e) => setTerms({ artist, track: e.target.value })} className={input} />
        </label>
        <button
          type="submit"
          disabled={!track.trim()}
          className="no-drag w-full h-11 rounded-md bg-white text-black text-[14px] font-semibold disabled:opacity-40"
        >
          Search again
        </button>
      </form>

      <div className="mt-4 pt-4 border-t border-white/[0.08]">
        <button
          onClick={() => pick({ transcribe: true })}
          className="no-drag w-full h-11 rounded-md bg-white/[0.06] hover:bg-white/[0.1] text-white/80 text-[14px] font-semibold flex items-center justify-center gap-2 transition-colors"
        >
          <MicIcon className="w-4 h-4" />
          Transcribe the vocals
        </button>
        <p className="mt-2 text-[12px] leading-snug text-white/45">
          For songs nobody has lyrics for. Expect a few wrong words. Takes several minutes without a GPU, and the first
          time downloads a 1.6 GB model.
        </p>
      </div>
    </Sheet>
  )
}
