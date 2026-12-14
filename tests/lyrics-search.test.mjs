import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'

// the LRCLIB search (src/server/lyrics.ts): only fetch and node built-ins, so
// it loads directly. fetch is swapped for a fake LRCLIB per test
const lyrics = await import(new URL('../src/server/lyrics.ts', import.meta.url).href)

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const rec = (id, artistName, trackName, duration, extra = {}) => ({
  id,
  artistName,
  trackName,
  duration,
  syncedLyrics: '[00:01.00]la',
  plainLyrics: 'la',
  ...extra
})

/* a fake LRCLIB: answers each request from `route(url)` and records the URLs */
function fakeLrclib(route) {
  const asked = []
  globalThis.fetch = async (url) => {
    asked.push(new URL(String(url)))
    const body = route(new URL(String(url)))
    if (body === 404) return new Response('{}', { status: 404 })
    return new Response(JSON.stringify(body ?? []), { status: 200 })
  }
  return asked
}

test('cleanTitle strips video noise and splits artist from track', () => {
  assert.deepEqual(lyrics.cleanTitle('Daft Punk - Get Lucky (Official Video) ft. Pharrell Williams'), {
    artist: 'Daft Punk',
    track: 'Get Lucky'
  })
  assert.deepEqual(lyrics.cleanTitle('Some Band – Song Name [Official Music Video] [4K]'), {
    artist: 'Some Band',
    track: 'Song Name'
  })
  assert.deepEqual(lyrics.cleanTitle('Song Name (Lyrics)'), { track: 'Song Name' })
  assert.deepEqual(lyrics.cleanTitle('Artist - Song | Live Session'), { artist: 'Artist', track: 'Song' })
  // a remaster tag in brackets goes; the name itself stays
  assert.equal(lyrics.cleanTitle('Artist - Song (2011 Remaster)').track, 'Song')
  assert.deepEqual(lyrics.cleanTitle('YOASOBI「夜に駆ける」 Official Music Video'), { artist: 'YOASOBI', track: '夜に駆ける' })
})

test('matchScore ranks a karaoke upload below the song', () => {
  const hint = { artist: 'YOASOBI', track: '夜に駆ける', duration: 275 }
  const asked = lyrics.variants(hint)
  const song = lyrics.matchScore(rec(1, 'YOASOBI', '夜に駆ける', 275), hint, asked)
  const inst = lyrics.matchScore(rec(2, 'YOASOBI', '夜に駆ける (inst)', 275), hint, asked)
  assert.ok(song > inst, `${song} > ${inst}`)
})

test('similarity tolerates spelling, accents and suffixes', () => {
  assert.equal(lyrics.similarity('Beyoncé', 'beyonce'), 1)
  assert.ok(lyrics.similarity("Don't Stop Me Now", 'Dont Stop Me Now') > 0.8)
  assert.ok(lyrics.similarity('Song - Remastered 2011', 'Song') >= 0.85)
  assert.ok(lyrics.similarity('Yesterday', 'Tomorrow') < 0.3)
  // scripts without spaces still compare
  assert.ok(lyrics.similarity('夜に駆ける', '夜に駆ける') === 1)
  assert.ok(lyrics.similarity('夜に駆ける', '夜に駆ける (Racing into the Night)') >= 0.85)
})

test('variants prefer the title artist over an uploader and try bare names', () => {
  const v = lyrics.variants({ artist: 'SomeLabel Records', title: 'Real Artist - Great Song (Live at Wembley)' })
  assert.deepEqual(v[0], { artist: 'Real Artist', track: 'Great Song' })
  assert.ok(v.some((x) => x.artist === 'SomeLabel Records'))
  assert.ok(v.some((x) => x.artist === 'Great Song' && x.track === 'Real Artist'), 'swapped order is tried')
  assert.ok(v.some((x) => !x.artist && x.track === 'Great Song'), 'track alone is tried last')
})

test('matchScore ranks the right song above a namesake and a long edit', () => {
  const hint = { artist: 'The Band', track: 'Home', duration: 210 }
  const asked = lyrics.variants(hint)
  const right = lyrics.matchScore(rec(1, 'The Band', 'Home', 208), hint, asked)
  const namesake = lyrics.matchScore(rec(2, 'Other Act', 'Home', 210), hint, asked)
  const extended = lyrics.matchScore(rec(3, 'The Band', 'Home', 300), hint, asked)
  const intro = lyrics.matchScore(rec(4, 'The Band', 'Home', 180), hint, asked)
  assert.ok(right > namesake, `${right} > ${namesake}`)
  assert.ok(right > extended, `${right} > ${extended}`)
  assert.ok(intro > namesake, 'a shorter album cut of the right song beats another artist')
  assert.ok(right >= 0.9)
})

test('searchLrclib takes the exact match and stops asking', async () => {
  const asked = fakeLrclib((u) =>
    u.pathname === '/api/get' ? rec(7, 'The Band', 'Home', 210) : [rec(8, 'Other', 'Home', 210)]
  )
  const { best, candidates } = await lyrics.searchLrclib({ artist: 'The Band', track: 'Home', duration: 210 })
  assert.equal(best.id, 7)
  assert.equal(candidates[0].id, 7)
  assert.ok(asked.length <= 3, `asked ${asked.length} times`)
  assert.equal(asked[0].searchParams.get('duration'), '210')
})

test('searchLrclib finds a song the structured search misses via free text', async () => {
  fakeLrclib((u) => {
    if (u.pathname === '/api/get') return 404
    if (u.searchParams.get('q')) return [rec(11, 'Obscure Artist', 'Deep Cut', 199)]
    return []
  })
  const { best } = await lyrics.searchLrclib({ title: 'Obscure Artist - Deep Cut (Official Audio)', duration: 200 })
  assert.equal(best?.id, 11)
})

test('searchLrclib prefers synced lyrics among near-equal matches and rejects poor ones', async () => {
  fakeLrclib(() => [
    rec(20, 'The Band', 'Home', 210, { syncedLyrics: null }),
    rec(21, 'The Band', 'Home', 211),
    rec(22, 'Nobody', 'Something Else Entirely', 210)
  ])
  const { best, candidates } = await lyrics.searchLrclib({ artist: 'The Band', track: 'Home', duration: 210 })
  assert.equal(best.id, 21)
  assert.equal(candidates.at(-1).id, 22)

  fakeLrclib(() => [rec(30, 'Nobody', 'Something Else Entirely', 210)])
  const none = await lyrics.searchLrclib({ artist: 'The Band', track: 'Home', duration: 210 })
  assert.equal(none.best, null, 'an unrelated song is not picked')
  assert.equal(none.candidates.length, 1, 'but it is listed for the player')
})

test('searchLrclib reports LRCLIB being down instead of "not found"', async () => {
  globalThis.fetch = async () => new Response('', { status: 503 })
  await assert.rejects(lyrics.searchLrclib({ artist: 'A', track: 'B' }), /LRCLIB could not be reached/)
})
