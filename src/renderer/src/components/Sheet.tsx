import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { XIcon } from './Icons'

interface Props {
  title: string
  onClose: () => void
  children: React.ReactNode
}

/* A panel that slides up from the bottom of a phone screen, for controls that
   have no room on the player itself. On a wider screen it sits centred as a
   small dialog. Tapping outside it or pressing Escape puts it away. */
export function Sheet({ title, onClose, children }: Props): React.ReactElement {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center">
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />
      <div
        role="dialog"
        aria-label={title}
        className="sheet-panel no-drag relative w-full sm:w-[420px] max-h-[85vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl bg-[#16151d] border border-white/[0.08] shadow-2xl px-4 pt-2 sm:pt-4"
        style={{ paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}
      >
        <div className="sm:hidden mx-auto mb-2 h-1 w-10 rounded-full bg-white/15" />
        <div className="flex items-center justify-between gap-3 mb-3">
          <h3 className="text-[13px] font-semibold uppercase tracking-widest text-white/40">{title}</h3>
          <button
            onClick={onClose}
            aria-label="Close"
            className="tap w-8 h-8 rounded-full bg-white/[0.06] text-white/60 hover:text-white flex items-center justify-center transition-colors"
          >
            <XIcon className="w-4 h-4" />
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body
  )
}
