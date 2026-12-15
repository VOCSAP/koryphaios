import { useRef, useState } from 'react'

import { GLYPH_ACTIONS, GLYPH_BADGES } from '../components/icons'
import type { TFn } from '../translate'
import type {
  NotesWindowApi,
  NotesWindowNote,
  NotesWindowRefusal,
  NotesWindowWrite
} from '../../../shared/notes-window'

export interface NoteRefusalNotice {
  tone: 'info' | 'error'
  key: string
  params?: Record<string, string | number>
}

export interface NoteDetailProps {
  api: NotesWindowApi
  note: NotesWindowNote
  t: TFn
  formatTime(epochMs: number): string
  notice: NoteRefusalNotice | null
  headRef: React.RefObject<HTMLHeadingElement | null>
  onNote(note: NotesWindowNote): void
  onRefusal(refusal: NotesWindowRefusal): void
  onNotice(notice: NoteRefusalNotice | null): void
}

/** The store's own ceiling for one comment. */
const COMMENT_MAX = 4_000

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error))

type CopyTarget = { what: 'command'; index: number } | { what: 'card' }
/** The revision copied from: a re-read of the same note may carry another command, so the mark must not outlive it. */
type Copied = (CopyTarget & { rev: number }) | null

export function NoteDetail({
  api,
  note,
  t,
  formatTime,
  notice,
  headRef,
  onNote,
  onRefusal,
  onNotice
}: NoteDetailProps): React.JSX.Element {
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState<Copied>(null)
  const busyRef = useRef(false)
  const closed = note.status === 'closed'

  /** One write at a time: a second click would carry a rev the first one is about to spend. */
  const write = async (run: () => Promise<NotesWindowWrite>, what: string): Promise<boolean> => {
    if (busyRef.current) return false
    busyRef.current = true
    setBusy(true)
    try {
      const result = await run()
      if (result.ok) {
        onNote(result.note)
        return true
      }
      onRefusal(result)
      return false
    } catch (failure) {
      api.reportError(`${what} failed on note ${note.id}: ${describe(failure)}`)
      onNotice({ tone: 'error', key: 'notes.actionFailed', params: { reason: describe(failure) } })
      return false
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const toggle = (index: number, done: boolean): void => {
    void write(() => api.setStepDone({ id: note.id, rev: note.rev, index, done }), 'setStepDone')
  }

  const submit = async (): Promise<void> => {
    const text = draft.trim()
    if (text === '' || closed) return
    if (await write(() => api.addComment({ id: note.id, rev: note.rev, text }), 'addComment')) setDraft('')
  }

  const copy = async (target: CopyTarget): Promise<void> => {
    const rev = note.rev
    try {
      const { copied: ok } =
        target.what === 'command'
          ? await api.copyCommand({ id: note.id, index: target.index })
          : await api.copyCardId({ id: note.id })
      if (ok) {
        setCopied({ ...target, rev })
        return
      }
      setCopied(null)
      onNotice({ tone: 'error', key: 'notes.copyFailed' })
    } catch (failure) {
      api.reportError(`copy failed on note ${note.id}: ${describe(failure)}`)
      setCopied(null)
      onNotice({ tone: 'error', key: 'notes.copyFailed' })
    }
  }

  const copiedNow = copied !== null && copied.rev === note.rev ? copied : null

  const isCopied = (target: CopyTarget): boolean =>
    copied !== null &&
    copied.rev === note.rev &&
    copied.what === target.what &&
    (target.what === 'card' || (copied.what === 'command' && copied.index === target.index))

  return (
    <article className="notes-note">
      <header className="notes-note-head">
        <h2 ref={headRef} tabIndex={-1}>
          {note.title}
        </h2>
        <div className="notes-meta">
          <span className={closed ? 'notes-badge' : 'notes-badge is-open'}>
            {t(closed ? 'notes.statusClosed' : 'notes.statusOpen')}
          </span>
          <span>{t('notes.updated', { time: formatTime(note.updatedAt) })}</span>
          {note.addressee !== null && <span>{t('notes.addressee', { who: note.addressee })}</span>}
          {note.cardId !== null && (
            <span className="notes-card">
              <span>{t('notes.card')}</span>
              <code className="notes-card-id">{note.cardId}</code>
              <button
                type="button"
                className="icon-btn"
                title={t('notes.copyCardId')}
                aria-label={t('notes.copyCardId')}
                onClick={() => void copy({ what: 'card' })}
              >
                {isCopied({ what: 'card' }) ? GLYPH_ACTIONS.check : GLYPH_ACTIONS.copy}
              </button>
            </span>
          )}
        </div>
      </header>

      {closed && (
        <p className="notes-banner" role="note">
          {t('notes.closedBanner', { time: formatTime(note.closedAt ?? note.updatedAt) })}
        </p>
      )}
      {notice !== null && (
        <p className={`notes-notice${notice.tone === 'error' ? ' is-error' : ''}`} role={notice.tone === 'error' ? 'alert' : 'status'}>
          {t(notice.key, notice.params)}
        </p>
      )}

      <h3 className="notes-section-title">{t('notes.steps')}</h3>
      {note.steps.length === 0 ? (
        <p className="notes-dim">{t('notes.noSteps')}</p>
      ) : (
        <ol className="notes-steps">
          {note.steps.map((step, index) => {
            const gestureId = `notes-gesture-${index}`
            return (
              <li key={index} className={`notes-step${step.done ? ' is-done' : ''}`}>
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={step.done}
                  aria-labelledby={gestureId}
                  className="notes-check"
                  disabled={closed || busy}
                  onClick={() => toggle(index, !step.done)}
                >
                  {step.done ? GLYPH_BADGES.checkboxOn : GLYPH_BADGES.checkboxOff}
                </button>
                <div className="notes-step-body">
                  <p id={gestureId} className="notes-gesture">
                    <span className="notes-step-num">{index + 1}.</span> {step.gesture}
                  </p>
                  {step.expected !== '' && (
                    <p className="notes-expected">
                      <span className="notes-expected-label">{t('notes.expected')}</span> {step.expected}
                    </p>
                  )}
                  {step.command !== null && (
                    <div className="notes-cmd">
                      <pre className="notes-cmd-text">{step.command}</pre>
                      <button
                        type="button"
                        className="icon-btn"
                        title={t('notes.copyCommand')}
                        aria-label={t('notes.copyCommand')}
                        onClick={() => void copy({ what: 'command', index })}
                      >
                        {isCopied({ what: 'command', index }) ? GLYPH_ACTIONS.check : GLYPH_ACTIONS.copy}
                      </button>
                    </div>
                  )}
                </div>
              </li>
            )
          })}
        </ol>
      )}
      <p className="notes-sr" role="status">
        {copiedNow !== null ? t('notes.copied') : ''}
      </p>

      <h3 className="notes-section-title">{t('notes.comments')}</h3>
      {note.comments.length === 0 ? (
        <p className="notes-dim">{t('notes.noComments')}</p>
      ) : (
        <ul className="notes-comments">
          {note.comments.map((comment, index) => (
            <li key={`${comment.at}-${index}`} className="notes-comment">
              <span className="notes-comment-at">{formatTime(comment.at)}</span>
              <p className="notes-comment-text">{comment.text}</p>
            </li>
          ))}
        </ul>
      )}

      <form
        className="notes-compose"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <label className="notes-compose-label" htmlFor="notes-comment">
          {t('notes.commentLabel')}
        </label>
        <textarea
          id="notes-comment"
          rows={3}
          maxLength={COMMENT_MAX}
          value={draft}
          disabled={closed}
          placeholder={t('notes.commentPlaceholder')}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault()
              void submit()
            }
          }}
        />
        <div className="notes-compose-actions">
          <button type="submit" className="primary" disabled={closed || busy || draft.trim() === ''}>
            {t('notes.addComment')}
          </button>
        </div>
      </form>
    </article>
  )
}
