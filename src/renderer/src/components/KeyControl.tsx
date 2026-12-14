import { useEffect, useRef, useState } from 'react'
import type { SongKey } from '../../../shared/types'
import { KEY_NAMES } from '../../../shared/keys'

interface Props {
  songKey: SongKey | undefined
  onOverride: (key: string | null) => void
  // retry a detection that failed (shown as ?)
  onRedetect: () => void
  // rendered under the label (the semitone stepper)
  children?: React.ReactNode
  // the key list opens in the page flow rather than floating above it: the
  // phone's mix sheet would clip a popover
  inline?: boolean
}

const MAJORS = KEY_NAMES.slice(0, 12)
const MINORS = KEY_NAMES.slice(12)

export function KeyControl({ songKey, onOverride, onRedetect, children, inline = false }: Props): React.ReactElement {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const override = songKey?.override
  const effective = override ?? songKey?.detected ?? null
  const shown = songKey === undefined ? '…' : (effective ?? '?')
  const choose = (key: string | null): void => {
    onOverride(key)
    setOpen(false)
  }

  const keyButton = (name: string): React.ReactElement => (
    <button
      key={name}
      onClick={() => choose(name)}
      className={`tap-h px-1.5 py-1 rounded-md text-[12px] transition-colors ${
        name === effective ? 'bg-white/90 text-black' : 'text-white/70 hover:bg-white/10 hover:text-white'
      }`}
    >
      {name}
    </button>
  )

  return (
    <div ref={rootRef} className={`relative flex flex-col items-center gap-1 ${inline ? 'w-full' : ''}`}>
      <button
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="dialog"
        aria-expanded={open}
        className="tap no-drag flex items-center justify-center gap-1.5 text-[11px] tracking-[0.08em] text-white/45 hover:text-white/80 transition-colors"
      >
        <span className="uppercase">Original</span>
        <span aria-hidden>·</span>
        <span className="text-white/70">{shown}</span>
        {override && (
          <span title="Set manually" className="w-1.5 h-1.5 rounded-full bg-violet-400" />
        )}
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="Original key"
          className={`no-drag p-2 rounded-xl bg-[#16151d] border border-white/[0.08] ${
            inline ? 'order-last w-full mt-1' : 'absolute bottom-full right-0 mb-2 z-50 w-64 [@media(pointer:coarse)]:w-76 shadow-2xl'
          }`}
        >
          {songKey?.detected === null && (
            <button
              onClick={() => {
                onRedetect()
                setOpen(false)
              }}
              className="tap-h w-full text-left px-2 py-1 mb-1 rounded-md text-[12px] text-white/70 hover:bg-white/10 hover:text-white transition-colors"
            >
              Detection failed · Detect again
            </button>
          )}
          {(songKey?.detected || override) && (
            <button
              onClick={() => choose(null)}
              className={`tap-h w-full text-left px-2 py-1 mb-1 rounded-md text-[12px] transition-colors ${
                !override ? 'text-white bg-white/10' : 'text-white/70 hover:bg-white/10 hover:text-white'
              }`}
            >
              Auto ({songKey?.detected ?? '?'})
            </button>
          )}
          <div className="grid grid-cols-6 gap-0.5">{MAJORS.map(keyButton)}</div>
          <div className="grid grid-cols-6 gap-0.5 mt-1">{MINORS.map(keyButton)}</div>
        </div>
      )}
      {children}
    </div>
  )
}
