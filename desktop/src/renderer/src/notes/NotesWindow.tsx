import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { translate, type TFn } from '../translate'
import { NoteDetail, type NoteRefusalNotice } from './NoteDetail'
import type {
  NotesWindowApi,
  NotesWindowFocus,
  NotesWindowListed,
  NotesWindowNote,
  NotesWindowRefusal
} from '../../../shared/notes-window'

export interface NotesWindowProps {
  api: NotesWindowApi
}

type Detail =
  | { kind: 'none' }
  | { kind: 'loading'; id: string }
  | { kind: 'ready'; note: NotesWindowNote }
  | { kind: 'gone'; id: string; reason: 'not-found' | 'unreadable' }
  | { kind: 'failed'; id: string }

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** The dictionary arrives with getState, so a first load that fails has none: these two lines must still read as words. */
const UNLOADED_TEXT: Record<string, string> = {
  'notes.loadFailed': 'The notes could not be loaded.',
  'notes.retry': 'Retry'
}

const refusalText = (refusal: NotesWindowRefusal): string =>
  refusal.reason === 'invalid' ? `invalid (${refusal.message})` : refusal.reason

const rowDomId = (id: string): string => `notes-row-${id}`

function defaultProject(notes: NotesWindowListed[]): string | null {
  return (notes.find((n) => n.status === 'open') ?? notes[0])?.project ?? null
}

export function NotesWindow({ api }: NotesWindowProps): React.JSX.Element {
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [text, setText] = useState<Record<string, string>>({})
  const [lang, setLang] = useState<'en' | 'fr'>('en')
  const [notes, setNotes] = useState<NotesWindowListed[]>([])
  const [project, setProject] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<Detail>({ kind: 'none' })
  const [notice, setNotice] = useState<NoteRefusalNotice | null>(null)
  const selectedRef = useRef<string | null>(null)
  const listSeq = useRef(0)
  const noteSeq = useRef(0)
  const detailHeadRef = useRef<HTMLHeadingElement>(null)

  const t: TFn = useCallback((key, params) => translate({ ...UNLOADED_TEXT, ...text }, key, params), [text])

  const readNote = useCallback(
    async (id: string, quiet = false): Promise<void> => {
      const seq = ++noteSeq.current
      if (!quiet) setDetail({ kind: 'loading', id })
      try {
        const result = await api.readNote({ id })
        if (seq !== noteSeq.current || selectedRef.current !== id) return
        if (result.ok) {
          setDetail({ kind: 'ready', note: result.note })
          return
        }
        if (result.reason === 'not-found' || result.reason === 'unreadable') {
          setDetail({ kind: 'gone', id, reason: result.reason })
          return
        }
        api.reportError(`note ${id} refused on read: ${refusalText(result)}`)
        setDetail({ kind: 'failed', id })
      } catch (failure) {
        if (seq !== noteSeq.current || selectedRef.current !== id) return
        api.reportError(`note ${id} unavailable: ${describe(failure)}`)
        setDetail({ kind: 'failed', id })
      }
    },
    [api]
  )

  const select = useCallback(
    (id: string): void => {
      if (selectedRef.current === id) return
      selectedRef.current = id
      setSelectedId(id)
      setNotice(null)
      void readNote(id)
    },
    [readNote]
  )

  const focusNote = useCallback(
    (focus: NotesWindowFocus): void => {
      setProject(focus.project)
      select(focus.id)
    },
    [select]
  )

  const loadList = useCallback(async (): Promise<void> => {
    const seq = ++listSeq.current
    try {
      const state = await api.getState()
      // The server hands a focus out once: a newer list request must not swallow it.
      if (state.focus !== null) focusNote(state.focus)
      if (seq !== listSeq.current) return
      setText(state.presentation.text)
      setLang(state.presentation.lang)
      setNotes(state.notes)
      setProject((current) =>
        current !== null && state.notes.some((n) => n.project === current) ? current : defaultProject(state.notes)
      )
      setPhase('ready')
    } catch (failure) {
      if (seq !== listSeq.current) return
      api.reportError(`notes list unavailable: ${describe(failure)}`)
      setPhase((current) => (current === 'ready' ? current : 'error'))
    }
  }, [api, focusNote])

  const refreshAll = useCallback((): void => {
    void loadList()
    const id = selectedRef.current
    if (id !== null) void readNote(id, true)
  }, [loadList, readNote])

  useEffect(() => {
    const unsubscribe = api.onChanged(({ id }) => {
      void loadList()
      const open = selectedRef.current
      if (open !== null && (id === null || id === open)) void readNote(open, true)
    })
    const unsubscribeFocus = api.onFocus(focusNote)
    window.addEventListener('focus', refreshAll)
    return () => {
      unsubscribe()
      unsubscribeFocus()
      window.removeEventListener('focus', refreshAll)
    }
  }, [api, focusNote, loadList, readNote, refreshAll])

  // After the subscriptions above: main may push a focus as soon as it has served the state.
  useEffect(() => {
    void loadList()
  }, [loadList])

  useEffect(() => {
    document.documentElement.lang = lang
  }, [lang])

  useEffect(() => {
    if (phase === 'ready') document.title = t('notes.title')
  }, [phase, t])

  const projects = useMemo(() => [...new Set(notes.map((n) => n.project))].sort((a, b) => a.localeCompare(b)), [notes])
  const shown = useMemo(() => notes.filter((n) => n.project === project), [notes, project])
  const openNotes = shown.filter((n) => n.status === 'open')
  const closedNotes = shown.filter((n) => n.status === 'closed')
  const ordered = [...openNotes, ...closedNotes]

  const onRefusal = useCallback(
    (refusal: NotesWindowRefusal): void => {
      const id = selectedRef.current
      if (refusal.reason === 'stale' || refusal.reason === 'closed') {
        setNotice({ tone: 'info', key: refusal.reason === 'stale' ? 'notes.stale' : 'notes.closedMeanwhile' })
        if (id !== null) void readNote(id, true)
        return
      }
      if (refusal.reason === 'not-found' || refusal.reason === 'unreadable') {
        if (id !== null) setDetail({ kind: 'gone', id, reason: refusal.reason })
        return
      }
      api.reportError(`note change refused: ${refusalText(refusal)}`)
      setNotice({ tone: 'error', key: 'notes.actionFailed', params: { reason: refusal.reason } })
    },
    [api, readNote]
  )

  const onNote = useCallback((note: NotesWindowNote): void => {
    if (selectedRef.current !== note.id) return
    noteSeq.current++
    setDetail({ kind: 'ready', note })
    setNotice(null)
  }, [])

  const onListKey = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (ordered.length === 0) return
    const at = ordered.findIndex((n) => n.id === selectedId)
    let next: number | null = null
    if (event.key === 'ArrowDown') next = at < 0 ? 0 : Math.min(at + 1, ordered.length - 1)
    else if (event.key === 'ArrowUp') next = at < 0 ? 0 : Math.max(at - 1, 0)
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = ordered.length - 1
    else if (event.key === 'Enter' && at >= 0) {
      event.preventDefault()
      detailHeadRef.current?.focus()
      return
    }
    if (next === null) return
    event.preventDefault()
    const target = ordered[next]
    if (target) {
      select(target.id)
      document.getElementById(rowDomId(target.id))?.scrollIntoView({ block: 'nearest' })
    }
  }

  const formatTime = (epochMs: number): string =>
    new Date(epochMs).toLocaleString(lang, { dateStyle: 'short', timeStyle: 'short' })

  // No label yet: the dictionary is what is loading.
  if (phase === 'loading') return <div className="notes-root" aria-busy="true" />


  if (phase === 'error') {
    return (
      <div className="notes-root">
        <div className="notes-state">
          <p className="notes-notice is-error" role="alert">
            {t('notes.loadFailed')}
          </p>
          <button type="button" className="btn" onClick={() => void loadList()}>
            {t('notes.retry')}
          </button>
        </div>
      </div>
    )
  }

  const row = (n: NotesWindowListed): React.JSX.Element => (
    <div
      key={n.id}
      id={rowDomId(n.id)}
      role="option"
      aria-selected={n.id === selectedId}
      className={`notes-row${n.id === selectedId ? ' is-selected' : ''}${n.status === 'closed' ? ' is-closed' : ''}`}
      onClick={() => select(n.id)}
    >
      <span className="notes-row-title" title={n.title}>
        {n.unseen && <span className="notes-unseen-dot" role="img" aria-label={t('notes.unseen')} />}
        {n.title}
      </span>
      <span className="notes-row-meta">
        <span className={`notes-progress${n.steps > 0 && n.stepsDone === n.steps ? ' is-complete' : ''}`}>
          {t('notes.progress', { done: n.stepsDone, total: n.steps })}
        </span>
        <span className="notes-row-time">{formatTime(n.updatedAt)}</span>
      </span>
    </div>
  )

  return (
    <div className="notes-root">
      <header className="notes-head">
        <h1 className="notes-title">{t('notes.title')}</h1>
        {projects.length > 1 ? (
          <label className="notes-project">
            <span>{t('notes.project')}</span>
            <select
              value={project ?? ''}
              onChange={(event) => {
                setProject(event.target.value)
                selectedRef.current = null
                setSelectedId(null)
                setDetail({ kind: 'none' })
                setNotice(null)
              }}
            >
              {projects.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
        ) : (
          project !== null && <span className="notes-project-single">{project}</span>
        )}
      </header>

      {notes.length === 0 ? (
        <p className="notes-state">{t('notes.empty')}</p>
      ) : (
        <div className="notes-body">
          <div
            className="notes-list"
            role="listbox"
            tabIndex={0}
            aria-label={t('notes.listLabel')}
            aria-activedescendant={selectedId !== null && ordered.some((n) => n.id === selectedId) ? rowDomId(selectedId) : undefined}
            onKeyDown={onListKey}
          >
            {openNotes.length > 0 && (
              <div className="notes-group-title" role="presentation">
                {t('notes.groupOpen')}
              </div>
            )}
            {openNotes.map(row)}
            {closedNotes.length > 0 && (
              <div className="notes-group-title" role="presentation">
                {t('notes.groupClosed')}
              </div>
            )}
            {closedNotes.map(row)}
          </div>

          <section className="notes-detail" aria-busy={detail.kind === 'loading'}>
            {detail.kind === 'none' && <p className="notes-state">{t('notes.noSelection')}</p>}
            {detail.kind === 'loading' && <p className="notes-state" role="status">{t('notes.loadingNote')}</p>}
            {detail.kind === 'gone' && (
              <p className="notes-state" role="status">
                {t(detail.reason === 'not-found' ? 'notes.gone' : 'notes.unreadable')}
              </p>
            )}
            {detail.kind === 'failed' && (
              <div className="notes-state">
                <p className="notes-notice is-error" role="alert">
                  {t('notes.noteFailed')}
                </p>
                <button type="button" className="btn" onClick={() => void readNote(detail.id)}>
                  {t('notes.retry')}
                </button>
              </div>
            )}
            {detail.kind === 'ready' && (
              <NoteDetail
                key={detail.note.id}
                api={api}
                note={detail.note}
                t={t}
                formatTime={formatTime}
                notice={notice}
                headRef={detailHeadRef}
                onNote={onNote}
                onRefusal={onRefusal}
                onNotice={setNotice}
              />
            )}
          </section>
        </div>
      )}
    </div>
  )
}
