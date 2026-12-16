import { useEffect, useRef, useState } from 'react'
import { inboxAwaitsAction, inboxBadgeCount, roadmapConflictCount, useDeck } from '../store'
import { useT } from '../i18n'
import { AmphoraGauge, GLYPHS, PithosGlyph } from './icons'
import { sessionRemainingFraction, usageTone } from '@shared/usage'
import { sumDirty } from '@shared/worktree-count'
import { conflictBadge, conflictReading, lotFactsText, lotQuarantineText } from '@shared/status-banner'
import type { DeckView } from '@shared/types'
import type { NotesBadge } from '@shared/notes-window'

const VIEWS: { id: DeckView; key: string }[] = [
  { id: 'home', key: 'nav.home' },
  { id: 'roadmap', key: 'nav.roadmap' },
  { id: 'agents', key: 'nav.agents' },
  { id: 'graph', key: 'nav.graph' },
  { id: 'browser', key: 'nav.browser' },
  { id: 'files', key: 'nav.files' },
  { id: 'git', key: 'nav.git' },
  { id: 'worktrees', key: 'nav.worktrees' },
  { id: 'sandbox', key: 'nav.sandbox' },
  { id: 'journal', key: 'nav.journal' }
]

const GIT_BADGE_POLL_MS = 30_000

const NO_NOTES: NotesBadge = { open: 0, unseen: false }

function isNotesBadge(value: unknown): value is NotesBadge {
  if (typeof value !== 'object' || value === null) return false
  const { open, unseen } = value as Record<string, unknown>
  return typeof open === 'number' && Number.isInteger(open) && open >= 0 && typeof unseen === 'boolean'
}

/**
 * Poll cadence of the sandbox auth state, and ONLY while sandbox mode is on
 * for this project: `sandboxStatus` shells out to the engine, so an operator
 * who never uses the sandbox must not pay a docker call every minute. Most
 * updates arrive by event anyway (`onSandboxChanged` fires after every
 * main-side state change) — this is the safety net for a token that expires
 * with the app open.
 */
const SANDBOX_POLL_MS = 60_000

/**
 * Poll cadence of the amphora gauge. Slower than the main-side 3-min cache on
 * purpose: every tick refetches for real, and the Anthropic usage endpoint
 * rate-limits sub-3-min polling.
 */
const USAGE_POLL_MS = 5 * 60_000

export function NavRail(): React.JSX.Element {
  const t = useT()
  const view = useDeck((s) => s.view)
  const setView = useDeck((s) => s.setView)

  // VSCode-style change counter on the ± entry: sum of the worktrees' dirty
  // counts (the same numbers the Worktrees view shows). Decorative and
  // best-effort by design: a failure (projectDir not a git repo, transient
  // git error) hides the badge — the Git/Worktrees views surface their own
  // errors when opened.
  const [gitDirty, setGitDirty] = useState(0)
  useEffect(() => {
    let stop = false
    const tick = async (): Promise<void> => {
      try {
        const rows = await window.api.listWorktrees()
        if (!stop) setGitDirty(sumDirty(rows))
      } catch {
        if (!stop) setGitDirty(0)
      }
    }
    void tick()
    const timer = setInterval(() => void tick(), GIT_BADGE_POLL_MS)
    return () => {
      stop = true
      clearInterval(timer)
    }
  }, [])
  const inboxOpen = useDeck((s) => s.inboxOpen)
  const openInbox = useDeck((s) => s.openInbox)
  const badge = useDeck(inboxBadgeCount)
  const awaitsAction = useDeck(inboxAwaitsAction)

  // Offline replica: cards of this project the operator must arbitrate. Same
  // counter badge as the Courrier's, on the view that actually shows them.
  const conflicts = useDeck(roadmapConflictCount)
  const roadmapSync = useDeck((s) => s.roadmapSync)
  const reading = conflictReading(roadmapSync)
  const roadmapBadge = conflictBadge(conflicts, reading)
  const roadmapTold = [
    conflicts > 0 && t('roadmap.sync.railBadge', { count: conflicts }),
    reading.lots > 0 && t('roadmap.sync.railLotBadge', { count: reading.lots }),
    reading.partial && t('roadmap.sync.railPartial')
  ].filter(Boolean)

  // Residual offline indicator: while the broker is down the inbox entry
  // carries a red dot, so the outage stays visible even once the top banner
  // is dismissed (the dot clears on its own when the broker comes back).
  const brokerStatus = useDeck((s) => s.brokerStatus)
  // A quarantined lot or stuck lot facts leave the same dot; an outage takes it over.
  const syncStatus = useDeck((s) => s.roadmapSync.status)
  const lotDot = lotQuarantineText(syncStatus) ?? lotFactsText(syncStatus)

  const remote = useDeck((s) => s.remote)
  const showToast = useDeck((s) => s.showToast)
  const usageOpen = useDeck((s) => s.usageOpen)
  const openUsage = useDeck((s) => s.openUsage)

  // Amphora gauge: remaining session quota averaged over the providers this
  // run draws down (shared/usage.ts). Decorative and best-effort like the git
  // badge: a failed poll falls back to the static glyph, the modal surfaces
  // its own errors when opened.
  const [usageRemaining, setUsageRemaining] = useState<number | null>(null)
  useEffect(() => {
    let stop = false
    const tick = async (): Promise<void> => {
      try {
        const snap = await window.api.usageRead(false)
        if (!stop) setUsageRemaining(sessionRemainingFraction(snap))
      } catch {
        if (!stop) setUsageRemaining(null)
      }
    }
    void tick()
    const timer = setInterval(() => void tick(), USAGE_POLL_MS)
    return () => {
      stop = true
      clearInterval(timer)
    }
  }, [])
  const tone = usageRemaining === null ? null : usageTone(usageRemaining)
  const companionOpen = useDeck((s) => s.companionOpen)
  const openCompanion = useDeck((s) => s.openCompanion)
  const companionRunning = useDeck((s) => s.companionRunning)

  // The embedded browser is a <webview>, Electron-only — hidden for a remote
  // client (EXPLORATION §3); the Compagnon button is a physical-presence
  // action, desktop window only.
  const views = remote ? VIEWS.filter((v) => v.id !== 'browser') : VIEWS
  // Sandbox: amber inside the pithos when the shared auth volume carries no
  // credentials — agents cannot spawn in that state, so the rail says it
  // before the operator tries. Any other case (off, unknown, signed in) is
  // rendered plain.
  const sandboxStatus = useDeck((s) => s.sandboxStatus)
  const refreshSandbox = useDeck((s) => s.refreshSandbox)
  const sandboxNeedsAuth = sandboxStatus?.enabled === true && sandboxStatus.authed === false
  const sandboxEnabled = sandboxStatus?.enabled === true
  // Blue STROKE when this project's container is running: the rail says "your
  // agents execute in Docker right now" at a glance (operator request 2b).
  // Composes with the amber needs-auth fill — running-but-unauthed shows both.
  const sandboxLive = sandboxEnabled && sandboxStatus.containerState === 'running'
  useEffect(() => {
    if (!sandboxEnabled) return
    const timer = setInterval(() => void refreshSandbox(), SANDBOX_POLL_MS)
    return () => clearInterval(timer)
  }, [sandboxEnabled, refreshSandbox])

  // REC in progress: red dot on the browser entry, whatever view is active.
  const recording = useDeck((s) => s.recordingSince) !== null

  // The badge counts the projects of the live tiles, so a tile opening or closing changes it. The focus
  // refresh catches the writes of another Deck on the same project, which sends this window nothing.
  const liveDirs = useDeck((s) => s.sessions.filter((x) => x.status !== 'exited').map((x) => x.cwd).join('\n'))
  const [notesBadge, setNotesBadge] = useState<NotesBadge>(NO_NOTES)
  const malformedTraced = useRef(false)
  useEffect(() => {
    if (remote) return
    let stop = false
    const refresh = (): void => {
      window.api.notesBadge().then(
        (next) => {
          if (stop) return
          if (isNotesBadge(next)) setNotesBadge(next)
          else if (!malformedTraced.current) {
            malformedTraced.current = true
            window.api.reportError('nav-rail', 'the notes badge reply is malformed')
          }
        },
        () => {
          // The rejection can carry the userData path, which the phone-readable journal must not.
          window.api.reportError('nav-rail', 'the notes badge is unavailable')
          if (!stop) setNotesBadge(NO_NOTES)
        }
      )
    }
    refresh()
    const unsubscribe = window.api.onNotesBadgeChanged(refresh)
    window.addEventListener('focus', refresh)
    return () => {
      stop = true
      unsubscribe()
      window.removeEventListener('focus', refresh)
    }
  }, [remote, liveDirs])

  return (
    <nav className="nav-rail">
      {views.map((v) => (
        <button
          key={v.id}
          className={`nav-rail-item${view === v.id ? ' is-active' : ''}`}
          title={
            v.id === 'sandbox' && sandboxNeedsAuth
              ? `${t(v.key)} · ${t('sandbox.railNeedsAuth')}`
              : v.id === 'roadmap'
                ? [t(v.key), ...roadmapTold].join(' · ')
                : t(v.key)
          }
          onClick={() => setView(v.id)}
        >
          <span
            className={`nav-rail-icon${v.id === 'sandbox' && sandboxLive ? ' pithos-live' : ''}`}
          >
            {v.id === 'sandbox' ? <PithosGlyph needsAuth={sandboxNeedsAuth} /> : GLYPHS[v.id]}
            {v.id === 'git' && gitDirty > 0 && (
              <span className="nav-rail-badge">{gitDirty > 99 ? '99+' : gitDirty}</span>
            )}
            {v.id === 'roadmap' && roadmapBadge && <span className="nav-rail-badge">{roadmapBadge}</span>}
            {v.id === 'browser' && recording && (
              <span className="nav-rail-rec-dot" title={t('browser.recordStop')} />
            )}
          </span>
          <span className="nav-rail-label">{t(v.key)}</span>
        </button>
      ))}
      <div className="nav-rail-spacer" />
      {/* Usage limits (quota gauges of the detected CLIs): overlay modal.
          The amphora's liquid level = mean remaining session quota. */}
      <button
        className={`nav-rail-item${usageOpen ? ' is-active' : ''}${tone ? ` usage-${tone}` : ''}`}
        title={
          usageRemaining === null
            ? t('nav.usage')
            : `${t('nav.usage')} · ${t('usage.remainingTip', {
                pct: `${Math.round(usageRemaining * 100)}`
              })}`
        }
        onClick={() => openUsage(!usageOpen)}
      >
        <span className="nav-rail-icon">
          <AmphoraGauge fraction={usageRemaining} />
        </span>
        <span className="nav-rail-label">{t('nav.usage')}</span>
      </button>
      {!remote && (
        <button
          className={`nav-rail-item${companionOpen ? ' is-active' : ''}${companionRunning ? ' is-glowing' : ''}`}
          title={t('companion.title')}
          onClick={() => openCompanion(!companionOpen)}
        >
          <span className="nav-rail-icon">{GLYPHS.companion}</span>
          <span className="nav-rail-label">{t('companion.title')}</span>
        </button>
      )}
      {/* A separate window that outlives any view switch, so it is never "active". */}
      {!remote && (
        <button
          className={`nav-rail-item${notesBadge.unseen ? ' is-glowing' : ''}`}
          title={t('nav.notes')}
          onClick={() => {
            window.api.openNotes().catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err)
              window.api.reportError('nav-rail', `open notes window failed: ${msg}`)
              showToast(`${t('nav.notes')}: ${msg}`, 'error', { raw: true })
            })
          }}
        >
          <span className="nav-rail-icon">
            {GLYPHS.notes}
            {notesBadge.open > 0 && <span className="nav-rail-badge">{notesBadge.open > 99 ? '99+' : notesBadge.open}</span>}
          </span>
          <span className="nav-rail-label">{t('nav.notes')}</span>
          {notesBadge.unseen && <span className="notes-sr">{t('notes.unseen')}</span>}
        </button>
      )}
      {/* Operator inbox (PLAN C12): overlay panel, not a view. */}
      <button
        className={`nav-rail-item${inboxOpen ? ' is-active' : ''}${awaitsAction ? ' is-glowing' : ''}`}
        title={t('nav.inbox')}
        onClick={() => openInbox(!inboxOpen)}
      >
        <span className="nav-rail-icon">
          {GLYPHS.inbox}
          {badge > 0 && <span className="nav-rail-badge">{badge}</span>}
          {brokerStatus && !brokerStatus.up ? (
            <span
              className="nav-rail-offline-dot"
              title={t('banner.brokerDown', {
                time: new Date(brokerStatus.since).toLocaleTimeString()
              })}
            />
          ) : lotDot ? (
            <span className="nav-rail-offline-dot" title={t(lotDot.key, { count: lotDot.count })} />
          ) : null}
        </span>
        <span className="nav-rail-label">{t('nav.inbox')}</span>
      </button>
    </nav>
  )
}
