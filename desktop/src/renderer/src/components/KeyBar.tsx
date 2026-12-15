import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { GLYPH_ACTIONS } from './icons'
import { useDeck } from '../store'
import { useT } from '../i18n'
import { getTerminal, isWholeGrid, onWholeGridChange, setWholeGrid } from '../terminal-registry'

const noSubscription = (): (() => void) => () => {}

const ESC = String.fromCharCode(0x1b)
const CR = String.fromCharCode(0x0d)
const PASTE_START = `${ESC}[200~`
const PASTE_END = `${ESC}[201~`

// Keys a mobile virtual keyboard cannot produce, under a compose field:
// xterm's own textarea duplicates Android IME input.
const KEYS: { id: string; label: React.ReactNode; aria?: string; seq: (appCursor: boolean) => string }[] = [
  { id: 'esc', label: 'Esc', seq: () => ESC },
  { id: 'tab', label: 'Tab', seq: () => '\t' },
  { id: 'interrupt', label: '^C', aria: 'mobile.key.interrupt', seq: () => String.fromCharCode(0x03) },
  // Cursor keys switch to SS3 when the application turns on DECCKM, as xterm
  // encodes them from a real keyboard.
  { id: 'up', label: GLYPH_ACTIONS.up, aria: 'mobile.key.up', seq: (app) => (app ? `${ESC}OA` : `${ESC}[A`) },
  { id: 'down', label: GLYPH_ACTIONS.down, aria: 'mobile.key.down', seq: (app) => (app ? `${ESC}OB` : `${ESC}[B`) },
  { id: 'left', label: GLYPH_ACTIONS.back, aria: 'mobile.key.left', seq: (app) => (app ? `${ESC}OD` : `${ESC}[D`) },
  { id: 'right', label: GLYPH_ACTIONS.forward, aria: 'mobile.key.right', seq: (app) => (app ? `${ESC}OC` : `${ESC}[C`) }
]

/**
 * The composed text as ONE bracketed paste. The phone's xterm learns that the
 * application turned bracketed paste on only from a bounded replay, so
 * term.paste may send bare CRs, and Claude Code submits a prompt on each.
 */
export function composedPaste(text: string): string | null {
  const body = text.replace(/[\r\n]+$/, '')
  if (!body.trim()) return null
  return PASTE_START + visibleControls(body).replace(/\r?\n/g, CR) + PASTE_END
}

/**
 * Every control character except HT, LF and CR, shown instead of sent: a
 * pasted ESC[201~, or the 8-bit CSI U+009B then "201~", would close the paste
 * early and let the CRs after it run as typed input. C0 and DEL take caret
 * notation; C1 takes "<U+00XX>" rather than U+FFFD, so the operator still sees
 * which character the text carried.
 */
function visibleControls(text: string): string {
  let out = ''
  for (const ch of text) {
    const code = ch.charCodeAt(0)
    if (code === 0x09 || code === 0x0a || code === 0x0d) out += ch
    else if (code < 0x20) out += `^${String.fromCharCode(code + 0x40)}`
    else if (code === 0x7f) out += '^?'
    else if (code >= 0x80 && code <= 0x9f) out += `<U+${code.toString(16).toUpperCase().padStart(4, '0')}>`
    else out += ch
  }
  return out
}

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
  const [hasText, setHasText] = useState(false)
  const remote = useDeck((s) => s.remote)
  const wholeGrid = useSyncExternalStore(
    sessionId ? (listener) => onWholeGridChange(sessionId, listener) : noSubscription,
    () => (sessionId ? isWholeGrid(sessionId) : false)
  )
  // The whole grid is a reading pause on the session the bar shows, never a state it leaves behind.
  useEffect(() => {
    if (!sessionId) return
    return () => setWholeGrid(sessionId, false)
  }, [sessionId])
  // The session the bar shows right now, null once unmounted: a clipboard read
  // that settles after a switch must not land in the session it started for.
  // Layout, not passive: a read settling between the commit and the passive
  // effects would still see the previous session.
  const shownSessionRef = useRef<string | null>(null)
  useLayoutEffect(() => {
    shownSessionRef.current = sessionId
    return () => {
      shownSessionRef.current = null
    }
  }, [sessionId])

  // Keys go through xterm's input(), on the same path as a desktop keyboard.
  const send = (seq: string): void => {
    if (!sessionId) return
    const term = getTerminal(sessionId)
    if (term) term.input(seq)
    else window.api.ptyInput(sessionId, seq)
  }
  // Text goes straight to the PTY: xterm drops its own input while a replay is being fed.
  const submit = (): void => {
    const field = fieldRef.current
    if (!sessionId || !field) return
    const paste = composedPaste(field.value)
    field.value = ''
    setHasText(false)
    if (paste) window.api.ptyInput(sessionId, paste)
    window.api.ptyInput(sessionId, CR)
  }

  useEffect(() => {
    const field = fieldRef.current
    if (!sessionId || !field) return
    composeFields.set(sessionId, [...(composeFields.get(sessionId) ?? []), field])
    return () => {
      const rest = (composeFields.get(sessionId) ?? []).filter((f) => f !== field)
      if (rest.length > 0) composeFields.set(sessionId, rest)
      else composeFields.delete(sessionId)
    }
  }, [sessionId])

  if (!sessionId) return null
  const appCursor = (): boolean => getTerminal(sessionId)?.modes.applicationCursorKeysMode ?? false
  const paste = async (): Promise<void> => {
    try {
      // A paste never presses Enter: the operator still reads it in the prompt first.
      const block = composedPaste(await navigator.clipboard.readText())
      if (shownSessionRef.current !== sessionId) return
      if (block) window.api.ptyInput(sessionId, block)
    } catch (err) {
      window.api.reportError('keybar:paste', err instanceof Error ? err.message : String(err))
      useDeck.getState().showToast('mobile.pasteDenied', 'info')
    }
  }
  // A blank field sends Enter alone, the only way left to answer a prompt.
  const sendLabel = t(hasText ? 'mobile.composeSend' : 'mobile.composeEnter')
  return (
    <div className="keybar">
      <div className="keybar-compose">
        {remote && (
          <button
            type="button"
            className={wholeGrid ? 'keybar-btn is-active' : 'keybar-btn'}
            title={t('mobile.wholeGrid')}
            aria-label={t('mobile.wholeGrid')}
            aria-pressed={wholeGrid}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => setWholeGrid(sessionId, !wholeGrid)}
          >
            {GLYPH_ACTIONS.fit}
          </button>
        )}
        <textarea
          ref={fieldRef}
          className="keybar-input"
          rows={1}
          enterKeyHint="enter"
          placeholder={t('mobile.composePlaceholder')}
          aria-label={t('mobile.composePlaceholder')}
          onInput={(e) => setHasText(e.currentTarget.value.trim() !== '')}
        />
        <button
          type="button"
          className={hasText ? 'send-btn keybar-send' : 'send-btn keybar-send keybar-send-enter'}
          title={sendLabel}
          aria-label={sendLabel}
          onPointerDown={(e) => e.preventDefault()}
          onClick={submit}
        >
          {hasText ? GLYPH_ACTIONS.forward : GLYPH_ACTIONS.check}
        </button>
      </div>
      <div className="keybar-keys">
        {KEYS.map((k) => (
          // preventDefault on pointerdown keeps the virtual keyboard open (the
          // button never steals focus from the compose field).
          <button
            key={k.id}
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
