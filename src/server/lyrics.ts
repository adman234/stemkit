/* Finding lyrics on LRCLIB (https://lrclib.net), a free, open lyrics
   database. A YouTube title rarely matches a database entry word for word,
   so we ask several ways (the exact-match endpoint, structured searches with
   cleaned-up names, a free-text search), pool what comes back, and rank it by
   how well the names and the length match. The ranked list is kept so the
   player can offer the runners-up when the first pick is the wrong song.
   Nothing here times anything: python/lyrics_align.py does that. */

const BASE = 'https://lrclib.net/api'
// LRCLIB asks clients to identify themselves and link back
const UA = 'StemKit (https://github.com/adman234/stemkit-docker)'
// how many candidates are kept for the player's "wrong song?" list
const KEEP = 12
// below this a candidate is a different song that happens to share words
export const MIN_MATCH = 0.45

export interface LrclibRecord {
  id: number
  trackName: string
  artistName: string
  albumName?: string
  duration?: number
  instrumental?: boolean
  plainLyrics?: string | null
  syncedLyrics?: string | null
}

export interface LyricsHint {
  artist?: string
  track?: string
  album?: string
  // the raw video title, searched as well when the tags miss
  title?: string
  // the song's length in seconds, to score candidates by
  duration?: number
}

// one ranked search result, without the lyrics text, for the player's list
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

export interface SearchResult {
  best: LrclibRecord | null
  candidates: LyricsCandidate[]
}

/* ---------- names ---------- */

// bracketed tags that are never part of the song's name in a lyrics database
const NOISE =
  /\s*[([](?:[^)\]]*\b(?:official|lyrics?|audio|video|music|hd|hq|4k|8k|visuali[sz]er|mv|m\/v|clip|remaster(?:ed)?|live|explicit|clean|version|edit|mix|feat\.?|ft\.?|with|prod\.?|from|instrumental|karaoke|cover|full|album|single|color coded|eng|sub|romanized|han|rom)\b[^)\]]*)[)\]]/gi

const FEAT = /\s+(?:feat\.?|ft\.?|featuring|with|x|&|,|×)\s+.*$/i

/* strips the noise a YouTube title carries so it reads as "artist" and
   "track": bracketed tags, feat. credits, quality marks, and the "- Topic"
   auto-channel suffix. Best effort; the other variants and the manual retry
   in the player are the backstop when it guesses wrong */
export function cleanTitle(title: string): { artist?: string; track: string } {
  let t = title
    .replace(NOISE, '')
    .replace(/\b(?:official\s+)?(?:music\s+)?video\b/gi, '')
    .replace(/\b(?:official\s+)?(?:lyric|audio)s?\s*$/gi, '')
    .replace(/\s*[-\u2013]\s*topic\s*$/i, '')
    .replace(/\s*[|｜].*$/, '') // "Song | Show name" or "Song | Lyrics"
    .replace(/[“”"]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  t = t.replace(/^[-\u2013\u2014:\s]+|[-\u2013\u2014:\s]+$/g, '')
  // Japanese titles: Artist「Track」 or Artist『Track』
  const jp = t.match(/^(.*?)\s*[「『](.+?)[」』]/)
  if (jp && jp[1].trim()) return { artist: jp[1].trim(), track: stripFeat(jp[2]) }
  if (jp) return { track: stripFeat(jp[2]) }
  // "Artist - Title" (or an en/em dash); the first split is the artist
  const m = t.match(/^(.+?)\s+[-\u2013\u2014]\s+(.+)$/)
  if (m) return { artist: m[1].trim(), track: stripFeat(m[2]) }
  return { track: stripFeat(t) || title }
}

function stripFeat(s: string): string {
  return s
    .replace(/\s*[([](?:feat|ft|with)\.?[^)\]]*[)\]]/gi, '')
    .replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i, '')
    .trim()
}

/* an artist name as a lyrics database files it: the channel suffixes off,
   and only the first of several credited artists */
export function mainArtist(a: string): string {
  return (
    a
      .replace(/\s*[-\u2013]\s*topic\s*$/i, '')
      .replace(/\s*(?:vevo|official channel|official|music)\s*$/i, '')
      .replace(FEAT, '')
      .trim() || a.trim()
  )
}

/* the bare song name: every bracket and dash suffix gone, "Song - Live at X"
   and "Song (2011 Remaster)" both become "Song" */
export function bareTrack(t: string): string {
  return (
    stripFeat(t)
      .replace(/\s*[([][^)\]]*[)\]]/g, '')
      .replace(/\s+[-\u2013\u2014]\s+.*$/, '')
      .trim() || t.trim()
  )
}

/* letters and digits only, lower case, accents off: what two spellings of a
   name are compared on */
export function norm(s: string | undefined | null): string {
  return (s ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function pairs(s: string): Map<string, number> {
  const m = new Map<string, number>()
  const t = s.replace(/ /g, '')
  for (let i = 0; i < t.length - 1; i++) m.set(t.slice(i, i + 2), (m.get(t.slice(i, i + 2)) ?? 0) + 1)
  // a single letter or a single CJK character has no pairs: count it as one
  if (t.length === 1) m.set(t, 1)
  return m
}

/* how alike two names are, 0..1: the larger of word overlap and letter-pair
   overlap, with a floor when one contains the other ("Song" vs "Song Remastered") */
export function similarity(a: string | undefined | null, b: string | undefined | null): number {
  const x = norm(a)
  const y = norm(b)
  if (!x || !y) return 0
  if (x === y) return 1
  const wx = new Set(x.split(' '))
  const wy = new Set(y.split(' '))
  let common = 0
  for (const w of wx) if (wy.has(w)) common++
  const words = (2 * common) / (wx.size + wy.size)
  const px = pairs(x)
  const py = pairs(y)
  let shared = 0
  let total = 0
  for (const [k, n] of px) {
    shared += Math.min(n, py.get(k) ?? 0)
    total += n
  }
  for (const n of py.values()) total += n
  const letters = total ? (2 * shared) / total : 0
  // whole words of one inside the other
  const contains = ` ${x} `.includes(` ${y} `) || ` ${y} `.includes(` ${x} `) ? 0.85 : 0
  return Math.max(words, letters, contains)
}

/* ---------- LRCLIB ---------- */

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(15000)
  })
  // the exact-match endpoint answers 404 for "no such song"
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`LRCLIB ${res.status}`)
  return res.json()
}

function isRecord(r: unknown): r is LrclibRecord {
  return !!r && typeof r === 'object' && typeof (r as LrclibRecord).id === 'number'
}

function asRecords(data: unknown): LrclibRecord[] {
  if (isRecord(data)) return [data]
  if (!Array.isArray(data)) return []
  return data.filter(isRecord)
}

/* one record by its LRCLIB id, for when the player picks a runner-up */
export async function getLrclib(id: number): Promise<LrclibRecord | null> {
  const data = await getJson(`${BASE}/get/${id}`)
  return isRecord(data) ? data : null
}

export interface Variant {
  artist?: string
  track: string
}

/* the ways to ask for this song, most specific first, without repeats */
export function variants(hint: LyricsHint): Variant[] {
  const out: Variant[] = []
  const seen = new Set<string>()
  const add = (artist: string | undefined, track: string | undefined): void => {
    const t = (track ?? '').trim()
    const a = artist?.trim() || undefined
    if (!norm(t)) return
    const key = `${norm(a)}|${norm(t)}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ artist: a, track: t })
  }
  const fromTitle = hint.title ? cleanTitle(hint.title) : undefined
  // the title's own "Artist - Track" beats the uploader, which is often a label
  const artists = hint.track
    ? [hint.artist, fromTitle?.artist]
    : [fromTitle?.artist, hint.artist]
  const names = artists.filter((a): a is string => !!a)
  const tracks = [hint.track, fromTitle?.track].filter((t): t is string => !!t)

  for (const t of tracks) for (const a of names) add(a, t)
  for (const t of tracks) for (const a of names) add(mainArtist(a), bareTrack(t))
  // titles written "Track - Artist" instead
  if (fromTitle?.artist) add(fromTitle.track, fromTitle.artist)
  for (const t of tracks) add(undefined, bareTrack(t))
  return out
}

/* how well a record matches the song, 0..1. The name of the song matters
   most, then the artist, then the length. A record longer than the video is
   suspect (the video can't hold it); a shorter one is fine within reason,
   since music videos carry intros and outros the aligner works around */
export function matchScore(rec: LrclibRecord, hint: LyricsHint, asked: Variant[]): number {
  let track = 0
  let artist = 0
  for (const v of asked) {
    track = Math.max(track, similarity(rec.trackName, v.track), similarity(bareTrack(rec.trackName), bareTrack(v.track)))
    if (v.artist) {
      artist = Math.max(
        artist,
        similarity(rec.artistName, v.artist),
        similarity(mainArtist(rec.artistName), mainArtist(v.artist))
      )
    }
  }
  // a title-only video may carry the artist's name inside it
  if (!artist && hint.title && norm(rec.artistName) && ` ${norm(hint.title)} `.includes(` ${norm(rec.artistName)} `)) {
    artist = 0.9
  }
  const anyArtist = asked.some((v) => v.artist) || artist > 0
  let score = anyArtist ? 0.6 * track + 0.3 * artist : 0.85 * track

  if (hint.duration && rec.duration) {
    const over = rec.duration - hint.duration // the record runs past the video's end
    const under = hint.duration - rec.duration // the video runs longer: intro, outro
    let d = 1
    if (over > 3) d = Math.max(0, 1 - (over - 3) / 20)
    else if (under > 4) d = Math.max(0, 1 - (under - 4) / 90)
    score += 0.1 * d
    // way off either way: almost certainly another recording
    if (over > 25 || under > 150) score *= 0.5
  } else {
    score += 0.05
  }
  if (rec.instrumental && !rec.syncedLyrics && !rec.plainLyrics) score *= 0.3
  // a karaoke or instrumental upload of the song, unless that was asked for
  const versions = /\b(?:inst|instrumental|karaoke|off vocal|backing track)\b/i
  if (versions.test(rec.trackName) && !asked.some((v) => versions.test(v.track))) score *= 0.7
  return Math.max(0, Math.min(1, score))
}

function candidate(rec: LrclibRecord, match: number): LyricsCandidate {
  return {
    id: rec.id,
    artist: rec.artistName,
    track: rec.trackName,
    ...(rec.albumName ? { album: rec.albumName } : {}),
    ...(rec.duration ? { duration: rec.duration } : {}),
    synced: !!rec.syncedLyrics,
    plain: !!rec.plainLyrics,
    instrumental: !!rec.instrumental,
    match: Math.round(match * 100) / 100
  }
}

function rank(r: LrclibRecord): number {
  return r.syncedLyrics ? 2 : r.plainLyrics ? 1 : 0
}

/* the requests to make for a song, in order */
export function searchUrls(hint: LyricsHint, asked: Variant[]): string[] {
  const urls: string[] = []
  const push = (u: string): void => {
    if (!urls.includes(u)) urls.push(u)
  }
  // the exact-match endpoint: name, artist and length within a couple of
  // seconds. Rarely wrong when it answers
  const first = asked.find((v) => v.artist)
  if (first?.artist && hint.duration) {
    const p = new URLSearchParams({
      track_name: first.track,
      artist_name: first.artist,
      duration: String(Math.round(hint.duration))
    })
    if (hint.album) p.set('album_name', hint.album)
    push(`${BASE}/get?${p.toString()}`)
  }
  for (const v of asked.slice(0, 4)) {
    const p = new URLSearchParams({ track_name: v.track })
    if (v.artist) p.set('artist_name', v.artist)
    push(`${BASE}/search?${p.toString()}`)
  }
  // free text lets LRCLIB do its own matching, which finds names spelled
  // differently or the artist folded into the title
  for (const v of asked.slice(0, 2)) {
    push(`${BASE}/search?${new URLSearchParams({ q: [v.artist, v.track].filter(Boolean).join(' ') }).toString()}`)
  }
  if (hint.title) {
    const loose = hint.title.replace(NOISE, '').replace(/[-\u2013\u2014|｜"“”]/g, ' ').replace(/\s+/g, ' ').trim()
    if (loose) push(`${BASE}/search?${new URLSearchParams({ q: loose }).toString()}`)
  }
  return urls
}

/* looks the song up on LRCLIB, every way it can be asked, and returns the
   best record (or null) with the ranked list */
export async function searchLrclib(hint: LyricsHint): Promise<SearchResult> {
  const asked = variants(hint)
  if (!asked.length) return { best: null, candidates: [] }
  const urls = searchUrls(hint, asked)

  const byId = new Map<number, LrclibRecord>()
  let failures = 0
  // a few requests at a time is polite and still quick
  for (let i = 0; i < urls.length; i += 3) {
    const batch = await Promise.all(
      urls.slice(i, i + 3).map((u) =>
        getJson(u).then(asRecords, () => {
          failures++
          return [] as LrclibRecord[]
        })
      )
    )
    for (const recs of batch) for (const r of recs) if (!byId.has(r.id)) byId.set(r.id, r)
    // a close, synced match already: no need to keep asking
    if ([...byId.values()].some((r) => r.syncedLyrics && matchScore(r, hint, asked) >= 0.9)) break
  }
  if (!byId.size && failures === urls.length) throw new Error('LRCLIB could not be reached')

  const ranked = [...byId.values()]
    .map((r) => ({ r, m: matchScore(r, hint, asked) }))
    // ties go to the record that has lyrics, synced first
    .sort((a, b) => b.m - a.m || rank(b.r) - rank(a.r))
  const candidates = ranked.slice(0, KEEP).map(({ r, m }) => candidate(r, m))

  // the pick: the best match that carries lyrics; among near-equal matches,
  // prefer one with line times
  const usable = ranked.filter(({ r, m }) => m >= MIN_MATCH && (r.syncedLyrics || r.plainLyrics))
  if (!usable.length) return { best: null, candidates }
  const top = usable[0].m
  const best = usable
    .filter(({ m }) => m >= top - 0.05)
    .sort((a, b) => rank(b.r) - rank(a.r) || b.m - a.m)[0].r
  return { best, candidates }
}
