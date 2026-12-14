import { useEffect, useMemo, useRef, useState } from 'react'
import type { LyricsData } from '../../../shared/types'

// kana, CJK ideographs and hangul: Japanese and Chinese are written without
// spaces, and a line timed by Whisper comes back one character per word
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/

/* Whether each timed word is followed by a space, so "君の名前" timed one
   character at a time does not turn into "君 の 名 前". The line's own text
   says where its spaces are, which also keeps the spaces Korean does use
   between words; when the words cannot be found in it in order, no space
   goes next to a CJK character and one goes everywhere else. */
function wordGaps(text: string, words: string[]): boolean[] {
  const gaps: boolean[] = []
  let at = 0
  for (let k = 0; k < words.length - 1; k++) {
    const start = text.indexOf(words[k], at)
    const next = start < 0 ? -1 : text.indexOf(words[k + 1], start + words[k].length)
    if (start < 0 || next < 0) {
      const last = words[k].slice(-1)
      const first = words[k + 1].slice(0, 1)
      gaps.push(!CJK.test(last) && !CJK.test(first))
      continue
    }
    gaps.push(/\s/.test(text.slice(start + words[k].length, next)))
    at = start + words[k].length
  }
  return gaps
}

interface Props {
  data: LyricsData
  getPosition: () => number
  onSeek: (seconds: number) => void
  // 'stage' fills its parent with bigger type, for the landscape stage view
  variant?: 'panel' | 'stage'
}

/* Sing-along view: the lyrics scroll with the song, the line being sung is
   lit and, when the words were timed against the vocals, the current word
   inside it is brighter. Tapping a line jumps the song there. The heavy work
   (finding and timing the words) is done server side; this only follows the
   playhead. */
export function LyricsPanel({ data, getPosition, onSeek, variant = 'panel' }: Props): React.ReactElement {
  const stage = variant === 'stage'
  const lines = data.lines
  const [current, setCurrent] = useState(-1)
  const [word, setWord] = useState(-1)
  const lineRefs = useRef<(HTMLButtonElement | null)[]>([])
  const scrollRef = useRef<HTMLDivElement>(null)

  // follow the playhead; find the line and word being sung now
  useEffect(() => {
    let raf = 0
    const tick = (): void => {
      raf = requestAnimationFrame(tick)
      const t = getPosition()
      let li = -1
      for (let i = 0; i < lines.length; i++) {
        const s = lines[i].start
        if (s === undefined) continue
        if (s <= t + 0.08) li = i
        else break
      }
      // a line's own end can drop the highlight during a long gap
      if (li >= 0 && lines[li].end !== undefined && t > (lines[li].end as number) + 0.5) {
        const next = lines[li + 1]?.start
        if (next === undefined || t < next) li = -1
      }
      let wi = -1
      if (li >= 0) {
        const ws = lines[li].words
        for (let i = 0; i < ws.length; i++) {
          if (ws[i].start <= t + 0.05) wi = i
          else break
        }
      }
      setCurrent((c) => (c === li ? c : li))
      setWord((w) => (w === wi ? w : wi))
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [lines, getPosition])

  // keep the sung line in view, without yanking the page around
  useEffect(() => {
    if (current < 0) return
    const el = lineRefs.current[current]
    const box = scrollRef.current
    if (!el || !box) return
    // measured on screen: the scroller is the line's offsetParent, so taking
    // its own offsetTop off as well put the sung line below the middle
    const top = el.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop
    box.scrollTo({ top: top - box.clientHeight / 2 + el.clientHeight / 2, behavior: 'smooth' })
  }, [current])

  const aligned = data.aligned
  // only the line being sung is drawn word by word
  const gaps = useMemo(
    () => (current >= 0 ? wordGaps(lines[current].text, lines[current].words.map((w) => w.text)) : []),
    [lines, current]
  )

  /* The box never grows past the space it was given, whatever the screen's
     height: it used to pad itself by a share of the window (py-[20vh]), and
     on a phone held sideways, with the browser bars showing, that padding
     alone was taller than its slot and pushed it over the chords below. The
     spacers are a share of the box itself instead, so the first and last
     lines can still reach the middle. */
  return (
    <div
      ref={scrollRef}
      className={`relative min-h-0 rounded-lg bg-white/[0.03] overflow-y-auto overscroll-contain px-3 md:px-4 leading-relaxed text-center ${
        stage ? 'h-full' : 'h-[200px] md:h-[240px]'
      }`}
    >
      <div aria-hidden className="h-[40%]" />
      {lines.map((line, i) => {
        const on = i === current
        const seekable = line.start !== undefined
        return (
          <button
            key={i}
            ref={(el) => {
              lineRefs.current[i] = el
            }}
            onClick={() => seekable && onSeek(line.start as number)}
            className={`no-drag block w-full py-1 transition-colors break-words ${
              stage
                ? on
                  ? 'text-[20px] tall:text-[24px] font-bold leading-snug'
                  : 'text-[16px] tall:text-[18px]'
                : 'text-[15px]'
            } ${seekable ? 'cursor-pointer' : 'cursor-default'} ${
              on ? `text-white ${stage ? '' : 'font-semibold'}` : 'text-white/35 hover:text-white/60'
            }`}
          >
            {on && aligned && line.words.length ? (
              <span>
                {line.words.map((w, k) => (
                  <span key={k} className={k <= word ? 'text-white' : 'text-white/45'}>
                    {w.text}
                    {gaps[k] ? ' ' : ''}
                  </span>
                ))}
              </span>
            ) : (
              line.text || '♪'
            )}
          </button>
        )
      })}
      <div aria-hidden className="h-[40%]" />
    </div>
  )
}
