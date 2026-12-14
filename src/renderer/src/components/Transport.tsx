import { useCallback, useEffect, useRef, useState } from 'react'
import { fmtTime } from '../lib/format'
import { useFrameSeek } from '../lib/seek'
import type { SongKey } from '../../../shared/types'
import { formatShift, transposeKey } from '../../../shared/keys'
import { PITCH_MIN, PITCH_MAX } from '../lib/pitch'
import { KeyControl } from './KeyControl'
import { PlayIcon, PauseIcon, ExternalIcon, SpeakerIcon, SpeakerMutedIcon, SlidersIcon } from './Icons'
import { Sheet } from './Sheet'

export type PresetId = 'all' | 'karaoke' | 'acapella' | 'drumnbass'

const PRESETS: { id: PresetId; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'karaoke', label: 'Karaoke' },
  { id: 'acapella', label: 'Acapella' },
  { id: 'drumnbass', label: 'Drums + Bass' }
]

interface Props {
  playing: boolean
  duration: number
  getPosition: () => number
  onTogglePlay: () => void
  onSeek: (seconds: number) => void
  preset: PresetId
  onPreset: (p: PresetId) => void
  master: number
  onMaster: (v: number) => void
  // the speaker button: silences the song and gives the level back on a second tap
  muted: boolean
  onToggleMute: () => void
  songKey?: SongKey
  onKeyOverride?: (key: string | null) => void
  onKeyRedetect?: () => void
  semitones: number
  onSemitones: (n: number) => void
  // local-file songs have no video to link out to
  youtubeUrl?: string
}

export function SeekBar({
  duration,
  getPosition,
  onSeek,
  playing
}: {
  duration: number
  getPosition: () => number
  onSeek: (seconds: number) => void
  playing: boolean
}): React.ReactElement {
  const barRef = useRef<HTMLDivElement>(null)
  const [, force] = useState(0)
  // the pointer doing the dragging, so a second finger cannot hijack it
  const dragId = useRef<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const queueSeek = useFrameSeek(onSeek)

  useEffect(() => {
    if (!playing) return
    let raf = 0
    const loop = (): void => {
      force((n) => (n + 1) % 1000)
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [playing])

  const frac = duration > 0 ? Math.min(1, getPosition() / duration) : 0

  const seekFromEvent = (clientX: number): void => {
    const rect = barRef.current?.getBoundingClientRect()
    if (!rect || duration <= 0) return
    const f = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
    queueSeek(f * duration)
  }

  return (
    <div className="flex items-center gap-3 w-full">
      <span className="text-[11px] md:text-xs text-white/50 font-mono tabular-nums w-10 md:w-12 text-right">
        {fmtTime(getPosition())}
      </span>
      <div
        ref={barRef}
        onPointerDown={(e) => {
          // a new touch takes over, rather than being turned away by a drag
          // whose end was never seen
          dragId.current = e.pointerId
          setDragging(true)
          // the marker comes to the finger, wherever on the bar it landed
          try {
            e.currentTarget.setPointerCapture(e.pointerId)
          } catch {}
          seekFromEvent(e.clientX)
        }}
        onPointerMove={(e) => {
          if (dragId.current !== e.pointerId) return
          // a touch reports no buttons on some engines; a mouse must be held
          if (e.pointerType === 'mouse' && e.buttons !== 1) return
          seekFromEvent(e.clientX)
        }}
        onPointerUp={(e) => {
          if (dragId.current !== e.pointerId) return
          dragId.current = null
          setDragging(false)
        }}
        onPointerCancel={() => {
          dragId.current = null
          setDragging(false)
        }}
        onLostPointerCapture={() => {
          dragId.current = null
          setDragging(false)
        }}
        // the bar owns sideways gestures, or the page scrolls away mid-drag
        style={{ touchAction: 'none' }}
        className="no-drag relative flex-1 h-11 md:h-4 [@media(pointer:coarse)]:h-11 flex items-center cursor-pointer group touch-none"
      >
        <div className="w-full h-1.5 md:h-1 rounded-full bg-white/10 overflow-hidden">
          <div
            className="h-full rounded-full bg-gradient-to-r from-violet-400 to-emerald-400"
            style={{ width: `${frac * 100}%` }}
          />
        </div>
        <div
          className={`absolute w-4 h-4 md:w-3 md:h-3 rounded-full bg-white shadow transition-transform group-hover:scale-125 ${
            dragging ? 'scale-150' : ''
          }`}
          style={{ left: `calc(${frac * 100}% - 8px)` }}
        />
      </div>
      <span className="text-[11px] md:text-xs text-white/50 font-mono tabular-nums w-10 md:w-12">
        {fmtTime(duration)}
      </span>
    </div>
  )
}

const SKIP_STEP = 5
const SKIP_STEP_SHIFT = 15

// tracks whether Shift is held, so the skip buttons can show the bigger step
function useShiftHeld(): boolean {
  const [held, setHeld] = useState(false)
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => setHeld(e.shiftKey)
    // keyup is lost if Shift is released while the window is unfocused
    const onBlur = (): void => setHeld(false)
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKey)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKey)
      window.removeEventListener('blur', onBlur)
    }
  }, [])
  return held
}

function SkipButton({
  direction,
  shiftHeld,
  disabled,
  onSkip
}: {
  direction: -1 | 1
  shiftHeld: boolean
  disabled: boolean
  onSkip: (seconds: number) => void
}): React.ReactElement {
  const back = direction < 0
  const seconds = shiftHeld ? SKIP_STEP_SHIFT : SKIP_STEP
  return (
    <button
      // read Shift from the click itself, in case the keyboard state went stale
      onClick={(e) => onSkip(direction * (e.shiftKey ? SKIP_STEP_SHIFT : SKIP_STEP))}
      disabled={disabled}
      title={`${back ? 'Back' : 'Forward'} ${seconds} seconds (Shift: ${SKIP_STEP_SHIFT})`}
      className="tap no-drag w-9 h-9 rounded-full flex flex-col items-center justify-center text-white/60 hover:text-white hover:bg-white/10 transition-colors disabled:opacity-40 disabled:hover:bg-transparent"
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={`w-3.5 h-3.5 ${back ? '' : '-scale-x-100'}`}>
        <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
        <path d="M3 3v5h5" />
      </svg>
      <span className="text-[10px] font-mono tabular-nums leading-none mt-0.5">{seconds}</span>
    </button>
  )
}


export function Transport({
  playing,
  duration,
  getPosition,
  onTogglePlay,
  onSeek,
  preset,
  onPreset,
  master,
  onMaster,
  muted,
  onToggleMute,
  songKey,
  onKeyOverride,
  onKeyRedetect,
  semitones,
  onSemitones,
  youtubeUrl
}: Props): React.ReactElement {
  // onSeek clamps to the track bounds, so no need to guard here
  const skip = (seconds: number): void => onSeek(getPosition() + seconds)
  const shiftHeld = useShiftHeld()
  // the phone's sheet holding the presets, volume and key
  const [mixOpen, setMixOpen] = useState(false)
  const closeMix = useCallback(() => setMixOpen(false), [])
  const original = songKey?.override ?? songKey?.detected ?? null
  const resulting = original ? transposeKey(original, semitones) : null
  const silent = muted || master === 0
  const stepClass =
    'tap no-drag w-6 h-6 rounded-full flex items-center justify-center text-sm leading-none text-white/60 hover:text-white hover:bg-white/10 transition-colors disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-white/60'

  const playGroup = (
    <div className="flex items-center gap-1 md:gap-1.5">
      <SkipButton direction={-1} shiftHeld={shiftHeld} disabled={duration === 0} onSkip={skip} />
      <button
        onClick={onTogglePlay}
        disabled={duration === 0}
        aria-label={playing ? 'Pause' : 'Play'}
        className="no-drag w-12 h-12 md:w-11 md:h-11 mx-1 rounded-full bg-white text-black flex items-center justify-center hover:scale-105 active:scale-95 transition-transform shadow-lg shadow-violet-500/20 disabled:opacity-40 disabled:hover:scale-100"
      >
        {playing ? <PauseIcon className="w-5 h-5" /> : <PlayIcon className="w-5 h-5 -translate-x-px" />}
      </button>
      <SkipButton direction={1} shiftHeld={shiftHeld} disabled={duration === 0} onSkip={skip} />
    </div>
  )

  // tapping the speaker mutes; tapping it again brings the level back
  const muteButton = (
    <button
      onClick={onToggleMute}
      aria-label={silent ? 'Unmute' : 'Mute'}
      aria-pressed={silent}
      title={silent ? 'Unmute' : 'Mute'}
      className={`tap no-drag shrink-0 w-8 h-8 rounded-full flex items-center justify-center transition-colors hover:bg-white/10 ${
        silent ? 'text-rose-300' : 'text-white/60 hover:text-white'
      }`}
    >
      {silent ? <SpeakerMutedIcon className="w-4 h-4" /> : <SpeakerIcon className="w-4 h-4" />}
    </button>
  )

  const volumeSlider = (
    <input
      type="range"
      min={0}
      max={1}
      step={0.01}
      value={master}
      aria-label="Volume"
      onChange={(e) => onMaster(parseFloat(e.target.value))}
      className={`no-drag w-full ${muted ? 'opacity-40' : ''}`}
      style={{
        background: `linear-gradient(to right, #fff ${master * 100}%, rgba(255,255,255,0.14) ${master * 100}%)`
      }}
    />
  )

  const keyControl = (inline: boolean): React.ReactElement => (
    <KeyControl
      inline={inline}
      songKey={songKey}
      onOverride={onKeyOverride ?? (() => {})}
      onRedetect={onKeyRedetect ?? (() => {})}
    >
      <div className="flex items-center gap-2">
        <button
          onClick={() => onSemitones(semitones - 1)}
          disabled={semitones <= PITCH_MIN}
          aria-label="Lower pitch"
          className={stepClass}
        >
          {'\u2212'}
        </button>
        <span className="min-w-[4.5rem] flex items-baseline justify-center gap-1.5 text-sm">
          {resulting && <span className="font-semibold text-white">{resulting}</span>}
          {(semitones !== 0 || !resulting) && (
            <span className="font-mono tabular-nums text-violet-400">{formatShift(semitones)}</span>
          )}
        </span>
        <button
          onClick={() => onSemitones(semitones + 1)}
          disabled={semitones >= PITCH_MAX}
          aria-label="Raise pitch"
          className={stepClass}
        >
          +
        </button>
      </div>
    </KeyControl>
  )

  const presetLabel = PRESETS.find((p) => p.id === preset)?.label ?? 'All'

  return (
    <div className="transport glass rounded-2xl px-3 md:px-5 py-2.5 md:py-4 flex flex-col gap-1.5 md:gap-4">
      <SeekBar duration={duration} getPosition={getPosition} onSeek={onSeek} playing={playing} />

      {/* a wide screen has room for everything in one row */}
      <div className="hidden md:flex items-center justify-between gap-2 flex-wrap">
        {playGroup}

        <div className="no-drag flex items-center gap-1 bg-white/5 rounded-full p-1 overflow-x-auto max-w-full">
          {PRESETS.map((p) => (
            <button
              key={p.id}
              onClick={() => onPreset(p.id)}
              className={`px-3.5 py-1.5 rounded-full text-[13px] font-medium whitespace-nowrap transition-all ${
                preset === p.id ? 'bg-white/90 text-black' : 'text-white/60 hover:text-white'
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2 w-44">
          {muteButton}
          {volumeSlider}
        </div>

        {keyControl(false)}

        {youtubeUrl && (
          <button
            onClick={() => window.stemkit.openExternal(youtubeUrl)}
            title="Open on YouTube"
            className="no-drag text-white/40 hover:text-white transition-colors"
          >
            <ExternalIcon />
          </button>
        )}
      </div>

      {/* a phone keeps the play controls and puts the mix behind one button */}
      <div className="flex md:hidden items-center justify-between gap-1">
        {muteButton}
        {playGroup}
        <button
          onClick={() => setMixOpen(true)}
          aria-haspopup="dialog"
          className="no-drag shrink min-w-0 h-11 px-3 rounded-full bg-white/[0.06] text-white/75 hover:text-white flex items-center gap-1.5 text-[13px] font-medium transition-colors"
        >
          <SlidersIcon className="w-4 h-4 shrink-0" />
          <span className="truncate">{preset === 'all' ? 'Mix' : presetLabel}</span>
          {semitones !== 0 && (
            <span className="shrink-0 font-mono text-[11px] tabular-nums text-violet-300">{formatShift(semitones)}</span>
          )}
        </button>
      </div>

      {mixOpen && (
        <Sheet title="Mix and key" onClose={closeMix}>
          <div className="grid grid-cols-2 gap-2">
            {PRESETS.map((p) => (
              <button
                key={p.id}
                onClick={() => onPreset(p.id)}
                className={`h-11 rounded-xl text-[14px] font-medium transition-colors ${
                  preset === p.id ? 'bg-white/90 text-black' : 'bg-white/[0.06] text-white/70 hover:text-white'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>
          <div className="mt-4 flex items-center gap-3">
            {muteButton}
            {volumeSlider}
            <span className="w-10 shrink-0 text-right font-mono text-[11px] tabular-nums text-white/45">
              {muted ? 'off' : `${Math.round(master * 100)}%`}
            </span>
          </div>
          <div className="mt-4 pt-3 border-t border-white/[0.06]">
            <span className="block mb-1 text-[11px] font-semibold uppercase tracking-widest text-white/30">
              Key and pitch
            </span>
            {keyControl(true)}
          </div>
        </Sheet>
      )}
    </div>
  )
}
