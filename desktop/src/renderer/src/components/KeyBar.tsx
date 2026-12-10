import { useEffect, useRef } from 'react'
import { GLYPH_ACTIONS } from './icons'
import { useDeck } from '../store'
import { useT } from '../i18n'
import { getTerminal } from '../terminal-registry'

// Keys a mobile virtual keyboard cannot produce, under a compose field:
// xterm's own textarea duplicates Android IME input.
const KEYS: { label: string; aria?: string; seq: (appCursor: boolean) => string }[] = [
  { label: 'Esc', seq: () => '\x1b' },
  { label: 'Tab', seq: () => '\t' },
  { label: '^C', aria: 'mobile.key.interrupt', seq: () => '\x03' },
  // Cursor keys switch to SS3 when the application turns on DECCKM, as xterm
  // encodes them from a real keyboard.
  { label: '↑', aria: 'mobile.key.up', seq: (app) => (app ? '\x1bOA' : '\x1b[A') },
  { label: '↓', aria: 'mobile.key.down', seq: (app) => (app ? '\x1bOB' : '\x1b[B') },
  { label: '←', aria: 'mobile.key.left', seq: (app) => (app ? '\x1bOD' : '\x1b[D') },
  { label: '→', aria: 'mobile.key.right', seq: (app) => (app ? '\x1bOC' : '\x1b[C') }
]

// Compose fields by session, in mount order. The pager and the home view never
// show the same session, but should two key bars mount for one, the latest
// still in the document takes the focus and either may unmount first.
const composeFields = new Map<string, HTMLTextAreaElement[]>()

/** Moves the focus to the session's compose field; false when no key bar shows it. */
export function focusComposeField(sessionId: string): boolean {
  const field = [...(composeFields.get(sessionId) ?? [])].reverse().find((f) => f.isConnected)
  if (!field) return false
  field.focus()
  return true
}

export function KeyBar({ sessionId }: { sessionId: string | null }): React.JSX.Element | null {
  const t = useT()
  const fieldRef = useRef<HTMLTextAreaElement | null>(null)

  // Going through xterm keeps the PTY on the same path as a desktop keyboard:
  // paste() honours the application's bracketed-paste mode, input() its data.
  const send = (seq: string): void => {
    if (!sessionId) return
    const term = getTerminal(sessionId)
    if (term) term.input(seq)
    else window.api.ptyInput(sessionId, seq)
  }
  const pasteText = (text: string): void => {
    if (!sessionId) return
    const term = getTerminal(sessionId)
    if (term) term.paste(text)
    else window.api.ptyInput(sessionId, `\x1b[200~${text}\x1b[201~`)
  }
  // A send still waiting for the IME composition to end; any other send
  // supersedes it, or the composition's end would add a second Enter.
  const cancelPendingRef = useRef<() => void>(() => {})
  const submit = (): void => {
    const field = fieldRef.current
    if (!field) return
    cancelPendingRef.current()
    const text = field.value
    field.value = ''
    if (text) pasteText(text)
    send('\r')
  }
  const submitRef = useRef(submit)
  submitRef.current = submit

  useEffect(() => {
    const field = fieldRef.current
    if (!sessionId || !field) return
    composeFields.set(sessionId, [...(composeFields.get(sessionId) ?? []), field])
    // Android keyboards report Enter as keyCode 229 under composition, so the
    // line break is caught as an input intent rather than as a key. Mid
    // composition the text is not final yet: send once it is, once however
    // many line breaks arrive before it ends.
    let pending: (() => void) | null = null
    const cancelPending = (): void => {
      if (pending) field.removeEventListener('compositionend', pending)
      pending = null
    }
    cancelPendingRef.current = cancelPending
    const onBeforeInput = (e: InputEvent): void => {
      if (e.inputType !== 'insertLineBreak' && e.inputType !== 'insertParagraph') return
      e.preventDefault()
      if (!e.isComposing) {
        submitRef.current()
        return
      }
      if (pending) return
      pending = (): void => {
        pending = null
        submitRef.current()
      }
      field.addEventListener('compositionend', pending, { once: true })
    }
    field.addEventListener('beforeinput', onBeforeInput)
    return () => {
      field.removeEventListener('beforeinput', onBeforeInput)
      cancelPending()
      if (cancelPendingRef.current === cancelPending) cancelPendingRef.current = () => {}
      const rest = (composeFields.get(sessionId) ?? []).filter((f) => f !== field)
      if (rest.length > 0) composeFields.set(sessionId, rest)
      else composeFields.delete(sessionId)
    }
  }, [sessionId])

  if (!sessionId) return null
  const appCursor = (): boolean => getTerminal(sessionId)?.modes.applicationCursorKeysMode ?? false
  const paste = async (): Promise<void> => {
    try {
      const text = await navigator.clipboard.readText()
      if (text) pasteText(text)
    } catch (err) {
      window.api.reportError('keybar:paste', err instanceof Error ? err.message : String(err))
      useDeck.getState().showToast('mobile.pasteDenied', 'info')
    }
  }
  return (
    <div className="keybar">
      <div className="keybar-compose">
        <textarea
          ref={fieldRef}
          className="keybar-input"
          rows={1}
          enterKeyHint="send"
          placeholder={t('mobile.composePlaceholder')}
          aria-label={t('mobile.composePlaceholder')}
        />
        <button
          type="button"
          className="send-btn keybar-send"
          title={t('mobile.composeSend')}
          aria-label={t('mobile.composeSend')}
          onPointerDown={(e) => e.preventDefault()}
          onClick={submit}
        >
          {GLYPH_ACTIONS.forward}
        </button>
      </div>
      <div className="keybar-keys">
        {KEYS.map((k) => (
          // preventDefault on pointerdown keeps the virtual keyboard open (the
          // button never steals focus from the compose field).
          <button
            key={k.label}
            type="button"
            className="keybar-btn"
            aria-label={k.aria ? t(k.aria) : undefined}
            onPointerDown={(e) => {
              e.preventDefault()
              send(k.seq(appCursor()))
            }}
          >
            {k.label}
          </button>
        ))}
        <button
          type="button"
          className="keybar-btn"
          title={t('mobile.paste')}
          aria-label={t('mobile.paste')}
          onPointerDown={(e) => {
            e.preventDefault()
            void paste()
          }}
        >
          {GLYPH_ACTIONS.copy}
        </button>
      </div>
    </div>
  )
}
