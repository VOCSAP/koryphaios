import { useState } from 'react'
import type { ExitOutcome, LaunchConfirmReason, LaunchConfirmTile, SessionRuntime, SkillIneligibility } from '@shared/types'
import { moveBeside } from '@shared/reorder'
import { shortModelLabel } from '@shared/models'
import { GLYPH_ACTIONS, GLYPH_BADGES, GLYPHS, PithosGlyph, roleGlyph } from './icons'
import { errorText, useDeck } from '../store'
import { formatPeerTable } from '../peer-table'
import { formatClock, useT } from '../i18n'
import { ConfirmDialog } from './ConfirmDialog'
import { ContextMenu, type ContextMenuEntry } from './ContextMenu'
import { ContextRing } from './ContextRing'
import { CreateMenu } from './CreateMenu'
import { MessageBar } from './MessageBar'
import { RoleDialog } from './RoleDialog'

/** Drag-and-drop wiring passed from the Sidebar down to each row. */
export interface RowDnd {
  dragId: string | null
  overId: string | null
  onDragStart: (id: string) => void
  onDragEnter: (id: string) => void
  onDrop: (e: React.DragEvent, id: string) => void
  onDragEnd: () => void
}

/** The line a tile shows for each reason it cannot run a Skills sequence; 'not-claude' hides the group instead. */
export const SKILL_BLOCK_KEY = {
  sandbox: 'sidebar.skillBlocked.sandbox',
  'not-lead': 'sidebar.skillBlocked.not-lead',
  'no-lead-plugin': 'sidebar.skillBlocked.no-lead-plugin',
  'no-signals': 'sidebar.skillBlocked.no-signals'
} as const satisfies Record<Exclude<SkillIneligibility, 'not-claude'>, string>

const RELAUNCH_REASON_KEY = {
  busy: 'confirm.relaunchReasonBusy',
  unknown: 'confirm.relaunchReasonUnknown',
  attention: 'confirm.relaunchReasonAttention'
} as const satisfies Record<LaunchConfirmReason, string>

const EXIT_REFUSAL_KEY: Record<string, string | undefined> = {
  'refused-modal': 'toast.exitOutcome.refusedModal',
  'busy-timeout': 'toast.exitOutcome.busyTimeout',
  'needs-attention': 'toast.exitOutcome.needsAttention',
  'rate-limited': 'toast.exitOutcome.rateLimited',
  'screen-unavailable': 'toast.exitOutcome.screenUnavailable',
  'no-terminal': 'toast.exitOutcome.noTerminal',
  'sequence-active': 'toast.exitOutcome.sequenceActive',
  'not-claude': 'toast.exitOutcome.notClaude',
  error: 'toast.exitOutcome.error'
} satisfies Record<Exclude<ExitOutcome, 'written'>, string>

// Exported rather than file-local so a single row can be mounted directly with
// a minimal store surface, instead of dragging in the whole Sidebar tree's
// dependencies for no added coverage.
export function SessionRow({
  session,
  dnd,
  roster,
  collapsed
}: {
  // The whole Agents list, in display order. The row's context menu offers a
  // LIST-scoped action (copy the peer table) next to its row-scoped ones, and
  // taking the roster as a prop means it is the SAME list the sidebar renders
  // -- reading the store again here would duplicate the `!supervisor` filter
  // and let the two drift.
  session: SessionRuntime
  dnd: RowDnd
  roster: readonly SessionRuntime[]
  // Sidebar folded to its rail: the row keeps its live signals (status dot,
  // team-lead laurel) and drops everything that needs width. The row is NOT
  // unmounted -- an unmounted row would take the operator's selection and the
  // in-flight confirm dialogs with it.
  collapsed: boolean
}): React.JSX.Element {
  const t = useT()
  const config = useDeck((s) => s.config!)
  const selectedId = useDeck((s) => s.selectedId)
  const maximizedId = useDeck((s) => s.maximizedId)
  const setSelected = useDeck((s) => s.setSelected)
  const setMaximized = useDeck((s) => s.setMaximized)
  const removeSession = useDeck((s) => s.removeSession)
  const renameSession = useDeck((s) => s.renameSession)
  const setColor = useDeck((s) => s.setColor)
  const setAutoResume = useDeck((s) => s.setAutoResume)
  const clearAttention = useDeck((s) => s.clearAttention)
  const showToast = useDeck((s) => s.showToast)
  const openDiff = useDeck((s) => s.openDiff)
  const runSkill = useDeck((s) => s.runSkill)
  const sequence = useDeck((s) => s.sessionSequences?.[session.id])
  const remote = useDeck((s) => s.remote)

  // Effective auto-resume: per-session override wins, else the global setting.
  const autoResumeOn = session.autoResume ?? config.autoResumeQuota

  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(session.name)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  // Second-step dialog after deleting a worktree session: also remove its dir?
  const [confirmingWorktree, setConfirmingWorktree] = useState<{
    path: string
    branch: string
  } | null>(null)
  // Right-click menu anchor (viewport coords), or null when closed.
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null)
  const [editingRole, setEditingRole] = useState(false)
  const [relaunchAsk, setRelaunchAsk] = useState<{
    tiles: LaunchConfirmTile[]
    confirm: (ids: string[]) => void
  } | null>(null)
  const [confirmingExitAll, setConfirmingExitAll] = useState(false)

  const copyPeerId = (): void => {
    if (!session.peerId) return
    void navigator.clipboard.writeText(session.peerId)
    showToast('toast.peerIdCopied')
  }

  // Card c8ee5732: LIST-scoped, unlike copyPeerId -- the clicked row does not
  // matter, the whole roster is copied so a freshly spawned team-lead can be
  // handed its directory in one gesture. Empty when no peer has an id yet.
  const peerTable = formatPeerTable(roster, t('sidebar.peerTableYou'))
  const copyPeerTable = (): void => {
    if (!peerTable) return
    void navigator.clipboard.writeText(peerTable)
    showToast('toast.peerTableCopied')
  }

  // Operator-only: no agent tool reaches this channel. A refusal must say so,
  // or the frame would keep promising a protection that was never set.
  const locked = session.locked === true
  const toggleLock = (): void => {
    window.api.setSessionLocked(session.id, !locked).catch((e: unknown) => {
      const msg = errorText(e)
      try {
        window.api.reportError('sidebar', `set locked failed: ${msg}`)
      } catch {
        // Reporting must never mask the toast.
      }
      showToast(`set locked: ${msg}`, 'error', { raw: true })
    })
  }

  const changeRole = async (role: string, confirmed?: string[]): Promise<void> => {
    try {
      const outcome = await window.api.setSessionRole(session.id, role, confirmed)
      if (outcome.status === 'needs-confirmation') {
        setRelaunchAsk({ tiles: outcome.tiles, confirm: (ids) => void changeRole(role, ids) })
      }
    } catch (e) {
      const msg = errorText(e)
      try {
        window.api.reportError('sidebar', `set role failed: ${msg}`)
      } catch {
        // Reporting must never mask the toast.
      }
      showToast('toast.roleChangeFailed', 'error', { params: { reason: msg } })
    } finally {
      setEditingRole(false)
    }
  }
  const remoteHint = remote ? t('sidebar.remoteBlockedHint') : null
  const roleBlockedHint =
    remoteHint ?? (!session.claudeLaunch ? t('sidebar.editRoleNotClaudeHint') : null)

  const setLead = (confirmed?: string[]): void => {
    window.api.setLead(session.id, confirmed).then(
      (outcome) => {
        if (outcome.status === 'needs-confirmation') {
          setRelaunchAsk({ tiles: outcome.tiles, confirm: (ids) => setLead(ids) })
        }
      },
      (e: unknown) => {
        const msg = errorText(e)
        try {
          window.api.reportError('sidebar', `set lead failed: ${msg}`)
        } catch {
          // Reporting must never mask the toast.
        }
        showToast('toast.setLeadFailed', 'error', { params: { reason: msg } })
      }
    )
  }

  const interrupt = (): void => {
    const peerId = session.peerId
    if (!peerId) return
    const refused = (msg: string): void => {
      try {
        window.api.reportError('sidebar', `interrupt failed: ${msg}`)
      } catch {
        // Reporting must never mask the toast.
      }
      showToast('toast.interruptRefused', 'error', { params: { reason: msg } })
    }
    window.api.agentsStop('pause', [peerId]).then(
      (report) => {
        const outcome = report.outcomes[0]?.result
        if (outcome !== 'interrupted') refused(outcome ?? 'missing')
      },
      (e: unknown) => refused(errorText(e))
    )
  }

  // /exit is a Claude Code command; the lead and the locked tiles are left out of
  // "all" and named in the confirmation, while "this peer" may still close them.
  const exitable = roster.filter((s) => s.claudeLaunch && s.status !== 'exited')
  const exitAllIds = exitable.filter((s) => !s.lead && !s.locked).map((s) => s.id)
  const exitAllSkipped = exitable
    .filter((s) => s.lead || s.locked)
    .map((s) => t(s.lead ? 'confirm.exitAllSkippedLead' : 'confirm.exitAllSkippedLocked', { name: s.name }))
  const refusalLabel = (result: string): string => t(EXIT_REFUSAL_KEY[result] ?? 'toast.exitOutcome.other')
  const exitPeers = (ids: string[], singleName?: string): void => {
    window.api.agentsExit(ids).then(
      (report) => {
        const refused = [
          ...report.outcomes.filter((o) => o.result !== 'written').map((o) => ({ name: o.name, reason: refusalLabel(o.result) })),
          ...report.missing.map((id) => ({ name: id, reason: t('toast.exitOutcome.missing') }))
        ]
        const typed = report.outcomes.filter((o) => o.result === 'written').length
        if (singleName !== undefined) {
          const first = refused[0]
          if (first === undefined && typed > 0) showToast('toast.exitPeerTyped', 'info', { params: { name: singleName } })
          else
            showToast('toast.exitPeerRefused', 'error', {
              params: { name: singleName, reason: first?.reason ?? refusalLabel('') }
            })
        } else if (refused.length === 0) showToast('toast.exitTyped', 'info', { params: { count: typed } })
        else
          showToast('toast.exitRefused', 'error', {
            params: { typed, refused: refused.map((r) => t('toast.exitRefusedItem', r)).join(', ') }
          })
      },
      (e: unknown) => {
        const msg = errorText(e)
        try {
          window.api.reportError('sidebar', `exit failed: ${msg}`)
        } catch {
          // Reporting must never mask the toast.
        }
        showToast('toast.exitFailed', 'error', { params: { reason: msg } })
      }
    )
  }

  const eligibility = session.skillEligibility
  const ineligible = eligibility && !eligibility.eligible ? eligibility.reason : null
  const skillsShown = !!eligibility && ineligible !== 'not-claude'
  const sequenceActive = sequence?.phase === 'running' || sequence?.phase === 'waiting-background'
  // Optional chaining: a runtime built before the count source existed has no field at all.
  const subagentCount = session.backgroundCounts?.subagents ?? 0
  const shellCount = session.backgroundCounts?.shells ?? 0
  const sequenceBlock = !skillsShown
    ? null
    : sequenceActive
      ? t('sidebar.skillSequenceActive', { step: String(sequence.step + 1), total: String(sequence.total) })
      : ineligible
        ? t(SKILL_BLOCK_KEY[ineligible])
        : null
  const skillEntries: ContextMenuEntry[] = skillsShown
    ? [
        { separator: true },
        {
          label: (
            <>
              {GLYPH_BADGES.torchLit} {t('sidebar.skillStart')}
            </>
          ),
          onSelect: () => void runSkill(session.id, 'start'),
          disabled: sequenceBlock !== null
        },
        {
          label: (
            <>
              {GLYPH_ACTIONS.checklist} {t('sidebar.skillEnd')}
            </>
          ),
          onSelect: () => void runSkill(session.id, 'end'),
          disabled: sequenceBlock !== null
        },
        {
          label: (
            <>
              {GLYPH_ACTIONS.stop} {t('sidebar.skillStopSoft')}
            </>
          ),
          onSelect: () => void runSkill(session.id, 'stop', 'soft'),
          disabled: sequenceBlock !== null,
          // One line for the whole group: the blocking reason replaces the
          // description of an entry that cannot run anyway.
          hint: sequenceBlock ?? t('sidebar.skillStopSoftHint')
        },
        { separator: true },
        {
          label: (
            <>
              {GLYPH_ACTIONS.pause} {t('sidebar.interrupt')}
            </>
          ),
          onSelect: interrupt,
          disabled: !session.peerId,
          danger: true,
          hint: t('sidebar.interruptHint')
        }
      ]
    : []

  const commit = (): void => {
    setEditing(false)
    if (draft.trim() && draft !== session.name) renameSession(session.id, draft.trim())
    else setDraft(session.name)
  }

  const className = [
    'row',
    selectedId === session.id ? 'row-selected' : '',
    locked ? 'row-locked' : '',
    dnd.dragId === session.id ? 'row-dragging' : '',
    dnd.overId === session.id && dnd.dragId !== session.id ? 'row-drag-over' : ''
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <li
      className={className}
      // Folded, the name is gone from the strip, so the row itself carries it --
      // except while its menu is open: the menu is a child and would inherit it.
      title={collapsed && !menuPos ? session.name : undefined}
      // Draggable to reorder; disabled while renaming so the text input keeps
      // its normal selection/caret behaviour.
      draggable={!editing && !collapsed}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move'
        dnd.onDragStart(session.id)
      }}
      onDragEnter={() => dnd.onDragEnter(session.id)}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => dnd.onDrop(e, session.id)}
      onDragEnd={dnd.onDragEnd}
      onClick={() => setSelected(session.id)}
      onContextMenu={(e) => {
        e.preventDefault()
        setSelected(session.id)
        setMenuPos({ x: e.clientX, y: e.clientY })
      }}
      onDoubleClick={(e) => {
        // Mirror the tile head: double-click toggles maximize. Ignore
        // double-clicks that land on a button/input (they own their gesture).
        if ((e.target as HTMLElement).closest('button, input')) return
        setSelected(session.id)
        setMaximized(maximizedId === session.id ? null : session.id)
      }}
    >
      {!collapsed && (
        <input
          type="color"
          className="swatch"
          value={session.color || '#4f86ff'}
          title={t('sidebar.sessionColour')}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => void setColor(session.id, e.target.value)}
        />
      )}
      <span
        className={`dot dot-${session.status}${session.needsAttention ? ' dot-attention' : session.rateLimited ? ' dot-limited' : session.activity === 'working' ? ' dot-thinking' : session.activity === 'unknown' ? ' dot-unknown' : ''}`}
        title={
          session.needsAttention
            ? t('status.needsAttention')
            : session.rateLimited
              ? t('status.rateLimited')
              : session.activity === 'working'
                ? t('status.thinking')
                : session.activity === 'unknown'
                  ? t('status.unknown')
                  : t(`status.${session.status}`)
        }
      />
      {/* The ROLE glyph (card b5ba8cac) does NOT land here, although a comment
          in this spot used to reserve the slot: measured on screen, a badge
          inserted between the dot and .row-main pushes the session name from
          x=111 to x=132 on role-bearing rows ONLY, which is the very ragged
          left edge card b0042a27 removed by pulling the laurel out of
          .row-name. It is rendered after .row-main instead, next to the
          laurel — see there for why that placement also serves the folded
          rail without a second rule. */}
      {!collapsed && (
        <div className="row-main">
          {editing ? (
            <input
              className="row-edit"
              value={draft}
              autoFocus
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commit()
                if (e.key === 'Escape') {
                  setDraft(session.name)
                  setEditing(false)
                }
              }}
              onClick={(e) => e.stopPropagation()}
            />
          ) : (
            <span
              className="row-name"
              title={session.cwd}
              style={{ color: session.color || undefined }}
            >
              {session.name}
            </span>
          )}
          <span className="row-sub" title={session.cwd}>
            {session.worktree && (
              <span className="row-branch">
                {GLYPHS.git} {session.worktree.branch} ·{' '}
              </span>
            )}
            {session.peerId ??
              t('session.pending', { id: (session.sessionId || session.id).slice(0, 8) })}
          </span>
          {session.needsAttention &&
            (session.attentionSource === 'hook' ? (
              <span className="row-attention attention-static" title={t('attention.inInbox')}>
                {GLYPH_BADGES.warning} {t('attention.badge')}
              </span>
            ) : (
              <button
                type="button"
                className="row-attention"
                title={t('attention.dismiss')}
                onClick={(e) => {
                  e.stopPropagation()
                  void clearAttention(session.id)
                }}
              >
                {GLYPH_BADGES.warning} {t('attention.badge')}
              </button>
            ))}
          {session.rateLimited && (
            <span className="row-quota">
              {autoResumeOn && session.resumeAt
                ? t('quota.resumeAt', { time: formatClock(session.resumeAt) })
                : t('quota.limited')}
            </span>
          )}
        </div>
      )}
      {/* After .row-main, not before it: folded, .row-main is absent, so this
          order collapses to dot -> badges with no conditional rule, and unfolded
          every name keeps the same left edge. */}
      {locked && (
        <span className="row-lock" title={t('sidebar.lockedTitle')}>
          {GLYPH_BADGES.lock}
        </span>
      )}
      {roleGlyph(session.role) && (
        <span className="row-role" title={t('sidebar.roleTitle', { role: session.role ?? '' })}>
          {roleGlyph(session.role)}
        </span>
      )}
      {/* Team-lead mark: a badge of the ROW, anchored right of .row-main, not an
          ornament of the name -- inside .row-name it pushed lead names right and
          broke the left alignment of the list. */}
      {session.lead && (
        <span className="row-lead" title={t('sidebar.leadTitle')}>
          {GLYPH_BADGES.laurel}
        </span>
      )}
      {session.peerStatus === 'dormant' && (
        <span
          className="row-peer-off"
          role="img"
          title={t('sidebar.peerDormant')}
          aria-label={t('sidebar.peerDormant')}
        >
          {GLYPH_BADGES.torchOut}
        </span>
      )}
      {/* Folded, the numbers go without their glyph: the rail has no width for
          them, and the colour still tells the two counts apart. */}
      {(subagentCount > 0 || shellCount > 0) && (
        <span className={config.countBadgeStyle === 'pill' ? 'row-counts row-counts-pill' : 'row-counts'}>
          {subagentCount > 0 && (
            <span
              className="row-count row-count-subagent"
              role="img"
              title={t('sidebar.subagentCount', { count: String(subagentCount) })}
              aria-label={t('sidebar.subagentCount', { count: String(subagentCount) })}
            >
              {!collapsed && GLYPHS.agents}
              {subagentCount}
            </span>
          )}
          {shellCount > 0 && (
            <span
              className="row-count row-count-shell"
              role="img"
              title={t('sidebar.shellCount', { count: String(shellCount) })}
              aria-label={t('sidebar.shellCount', { count: String(shellCount) })}
            >
              {!collapsed && GLYPH_BADGES.lychnos}
              {shellCount}
            </span>
          )}
        </span>
      )}
      {!collapsed && sequenceActive && (
        <span
          className="row-seq"
          title={t(sequence.phase === 'waiting-background' ? 'sidebar.seqBadgeWaitingTitle' : 'sidebar.seqBadgeTitle', {
            step: String(Math.min(sequence.step + 1, sequence.total)),
            total: String(sequence.total)
          })}
        >
          {sequence.phase === 'waiting-background' && <span className="row-seq-glyph">{GLYPH_BADGES.clepsydra}</span>}
          {`${Math.min(sequence.step + 1, sequence.total)}/${sequence.total}`}
        </span>
      )}
      {/* Model + context fill: the tile's own statusLine report. A non-Claude
          tile can never report one, so it gets no ring. A Claude tile without
          a report (none yet, stopped, sandbox, status line off) drops the
          model badge and shows the barred ring: an empty slot would read as a
          zero context, and the renderer cannot tell those causes apart.
          Dropped folded like the row actions: the model name needs width the
          rail does not have. */}
      {!collapsed && session.liveStatus && (
        <span
          className="row-model"
          title={t('sidebar.modelBadgeTitle', {
            model: session.liveStatus.model,
            modelId: session.liveStatus.modelId
          })}
        >
          {shortModelLabel(session.liveStatus.modelId, session.liveStatus.model)}
        </span>
      )}
      {!collapsed &&
        session.claudeLaunch !== false &&
        (session.liveStatus ? (
          <ContextRing
            pct={session.liveStatus.contextPct}
            contextWindow={session.liveStatus.contextWindow}
            model={session.liveStatus.model}
          />
        ) : (
          <ContextRing unavailable pct={null} contextWindow={null} />
        ))}
      {/* Row actions: dropped folded rather than shrunk. They are hover-revealed
          affordances acting on a row the rail no longer names; not rendering
          them also keeps them out of the tab order, which hiding them with
          `visibility` would not. */}
      {!collapsed && (
        <span className="row-actions">
          <button
            className="row-btn"
            title={locked ? t('sidebar.unlock') : t('sidebar.lock')}
            aria-pressed={locked}
            onClick={(e) => {
              e.stopPropagation()
              toggleLock()
            }}
          >
            {locked ? GLYPH_ACTIONS.unlock : GLYPH_ACTIONS.lock}
          </button>
          {!editing && (
            <button
              className="row-btn"
              title={t('sidebar.renameTitle')}
              onClick={(e) => {
                e.stopPropagation()
                setDraft(session.name)
                setEditing(true)
              }}
            >
              {GLYPH_ACTIONS.edit}
            </button>
          )}
          <button
            className="row-btn"
            title={maximizedId === session.id ? t('common.restore') : t('common.maximize')}
            onClick={(e) => {
              e.stopPropagation()
              setSelected(session.id)
              setMaximized(maximizedId === session.id ? null : session.id)
            }}
          >
            {maximizedId === session.id ? GLYPH_ACTIONS.restore : GLYPH_ACTIONS.expand}
          </button>
          <button
            className="row-btn row-btn-danger"
            title={t('sidebar.removeTitle')}
            onClick={(e) => {
              e.stopPropagation()
              setConfirmingDelete(true)
            }}
          >
            {GLYPH_ACTIONS.close}
          </button>
        </span>
      )}
      {confirmingDelete && (
        <ConfirmDialog
          title={t('confirm.deleteTitle')}
          message={t('confirm.deleteMessage', { name: session.name })}
          confirmLabel={t('common.delete')}
          onCancel={() => setConfirmingDelete(false)}
          onConfirm={() => {
            setConfirmingDelete(false)
            const wt = session.worktree
            void removeSession(session.id)
            // Worktree session: offer (never force) to also remove the dir.
            if (wt) setConfirmingWorktree(wt)
          }}
        />
      )}
      {confirmingWorktree && (
        <ConfirmDialog
          title={t('confirm.removeWorktreeTitle')}
          message={t('confirm.removeWorktreeMessage', {
            branch: confirmingWorktree.branch,
            path: confirmingWorktree.path
          })}
          confirmLabel={t('confirm.removeWorktreeConfirm')}
          onCancel={() => setConfirmingWorktree(null)}
          onConfirm={() => {
            const wt = confirmingWorktree
            setConfirmingWorktree(null)
            window.api.removeWorktree(wt.path).then(
              () => showToast('toast.worktreeRemoved'),
              // Dirty/locked worktree: git refuses -- surface it, never force.
              () => showToast('toast.worktreeRemoveFailed', 'info')
            )
          }}
        />
      )}
      {editingRole && (
        <RoleDialog
          name={session.name}
          role={session.role ?? ''}
          exited={session.status === 'exited'}
          onConfirm={(role) => changeRole(role)}
          onCancel={() => setEditingRole(false)}
        />
      )}
      {relaunchAsk && (
        <ConfirmDialog
          title={t('confirm.relaunchTitle')}
          message={t('confirm.relaunchMessage')}
          confirmLabel={t('confirm.relaunchConfirm')}
          tone="neutral"
          details={relaunchAsk.tiles.map((tile) => `${tile.name}: ${t(RELAUNCH_REASON_KEY[tile.reason])}`)}
          onCancel={() => setRelaunchAsk(null)}
          onConfirm={() => {
            const ask = relaunchAsk
            setRelaunchAsk(null)
            ask.confirm(ask.tiles.map((tile) => tile.id))
          }}
        />
      )}
      {confirmingExitAll && (
        <ConfirmDialog
          title={t('confirm.exitAllTitle')}
          message={t('confirm.exitAllMessage', { count: exitAllIds.length })}
          confirmLabel={t('confirm.exitAllConfirm')}
          details={exitAllSkipped}
          onCancel={() => setConfirmingExitAll(false)}
          onConfirm={() => {
            setConfirmingExitAll(false)
            if (exitAllIds.length > 0) exitPeers(exitAllIds)
          }}
        />
      )}
      {menuPos && (
        <ContextMenu
          x={menuPos.x}
          y={menuPos.y}
          onClose={() => setMenuPos(null)}
          items={[
            {
              label: t('sidebar.copyPeerId'),
              onSelect: copyPeerId,
              disabled: !session.peerId
            },
            {
              label: t('sidebar.copyPeerTable'),
              onSelect: copyPeerTable,
              disabled: !peerTable
            },
            // Claude Code 2.1.235+ *may* own its own quota resume (card
            // fd1914cc), but that is not provable from here (the /config
            // toggle is conditional, consentGated, server-tracked) -- so the
            // global default is only gated OFF for this session while it
            // follows that default (`session.autoResume === undefined`);
            // this stays ACTIONABLE (never disabled) so the operator can
            // force it back on for this tile without restarting the app.
            session.claudeLaunch && session.autoResume === undefined
              ? {
                  label: t('sidebar.autoResumeNative'),
                  onSelect: () => void setAutoResume(session.id, true)
                }
              : {
                  label: autoResumeOn ? t('sidebar.autoResumeOff') : t('sidebar.autoResumeOn'),
                  onSelect: () => void setAutoResume(session.id, !autoResumeOn)
                },
            {
              label: (
                <>
                  {GLYPH_BADGES.laurel} {t('sidebar.setLead')}
                </>
              ),
              onSelect: () => setLead(),
              disabled: !!session.lead || remoteHint !== null,
              hint: remoteHint ?? undefined
            },
            {
              label: t('sidebar.editRole'),
              onSelect: () => setEditingRole(true),
              disabled: roleBlockedHint !== null,
              hint: roleBlockedHint ?? undefined
            },
            {
              label: (
                <>
                  {locked ? GLYPH_ACTIONS.unlock : GLYPH_ACTIONS.lock}{' '}
                  {locked ? t('sidebar.unlock') : t('sidebar.lock')}
                </>
              ),
              onSelect: toggleLock
            },
            {
              label: t('sidebar.viewDiff'),
              onSelect: () => openDiff({ dir: session.cwd, title: session.name })
            },
            ...(session.claudeLaunch
              ? [
                  {
                    label: t('sidebar.exitPeer'),
                    onSelect: () => exitPeers([session.id], session.name),
                    disabled: session.status === 'exited' || remoteHint !== null,
                    danger: true,
                    hint: remoteHint ?? undefined
                  }
                ]
              : []),
            {
              label: t('sidebar.exitAll'),
              onSelect: () => setConfirmingExitAll(true),
              disabled: exitAllIds.length === 0 || remoteHint !== null,
              danger: true,
              hint: remoteHint ?? undefined
            },
            ...skillEntries
          ]}
        />
      )}
    </li>
  )
}

export function Sidebar(): React.JSX.Element {
  const t = useT()
  const allSessions = useDeck((s) => s.sessions)
  // The supervisor lives in the Home rail view, not in the Agents list.
  const sessions = allSessions.filter((s) => !s.supervisor)
  const config = useDeck((s) => s.config!)
  const createSession = useDeck((s) => s.createSession)
  const reorderSessions = useDeck((s) => s.reorderSessions)
  const openWorkspaces = useDeck((s) => s.openWorkspaces)
  const setSidebarWidth = useDeck((s) => s.setSidebarWidth)
  const collapsed = useDeck((s) => s.sidebarCollapsed)
  const setSidebarCollapsed = useDeck((s) => s.setSidebarCollapsed)
  const updateConfig = useDeck((s) => s.updateConfig)
  const sandboxStatus = useDeck((s) => s.sandboxStatus)
  const setView = useDeck((s) => s.setView)
  const showToast = useDeck((s) => s.showToast)
  const [createOpen, setCreateOpen] = useState(false)
  const [dragId, setDragId] = useState<string | null>(null)
  const [overId, setOverId] = useState<string | null>(null)

  const dnd: RowDnd = {
    dragId,
    overId,
    onDragStart: (id) => setDragId(id),
    onDragEnter: (id) => setOverId(id),
    onDragEnd: () => {
      setDragId(null)
      setOverId(null)
    },
    onDrop: (e, targetId) => {
      e.preventDefault()
      const sourceId = dragId
      setDragId(null)
      setOverId(null)
      if (!sourceId) return
      // Drop in the lower half of the target row -> insert after it (lets a row
      // be dragged to the very bottom).
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
      const after = e.clientY > rect.top + rect.height / 2
      const ids = sessions.map((s) => s.id)
      const next = moveBeside(ids, sourceId, targetId, after)
      if (next.some((id, i) => id !== ids[i])) void reorderSessions(next)
    }
  }

  // Drag the right edge to resize; persist the final width on mouse-up.
  const startResize = (e: React.MouseEvent): void => {
    e.preventDefault()
    const onMove = (ev: MouseEvent): void => setSidebarWidth(ev.clientX)
    const onUp = (): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      void updateConfig({ sidebarWidth: useDeck.getState().sidebarWidth })
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  return (
    // Never mounted conditionally: folding is a width modifier on the SAME
    // element, otherwise the fold would take its own control away with it.
    <aside className={`sidebar${collapsed ? ' sidebar-collapsed' : ''}`}>
      <header className="sidebar-head">
        {/* The fold control comes FIRST and keeps the header's own left padding,
            so it sits at the same pixel in both states -- it is the one thing
            this header is guaranteed to hold. */}
        <button
          className="icon-btn sidebar-fold"
          aria-expanded={!collapsed}
          title={collapsed ? t('sidebar.unfoldTitle') : t('sidebar.foldTitle')}
          aria-label={collapsed ? t('sidebar.unfoldTitle') : t('sidebar.foldTitle')}
          onClick={() => setSidebarCollapsed(!collapsed)}
        >
          {collapsed ? GLYPH_ACTIONS.panelUnfold : GLYPH_ACTIONS.panelFold}
        </button>
        {/* The header carries the fold control and NOTHING else (card 19f5ab5b).
            The workspace name it used to print was one composed string
            ("auto · <space> · <launch time>") already shown in full by the OS
            window title (App.tsx), so printing it here spent the panel's whole
            top row on a duplicate. Settings likewise has no control here: it
            lives in the app menu bar (Edit > Settings…, Ctrl/Cmd+,) so
            configuration is reachable from every view, not only from Agents. */}
      </header>

      {/* Creation + sandbox are decisions, not signals: they need their labels
          and their confirmations, so the rail drops them entirely. */}
      {!collapsed && (
        <div className="sidebar-actions">
          <button
            className="primary"
            onClick={() => void createSession({})}
            title={t('sidebar.addPeerTitle')}
          >
            {t('sidebar.addPeer')}
          </button>
          <button
            className="icon-btn"
            title={t('sidebar.advancedTitle')}
            onClick={() => setCreateOpen(true)}
          >
            <span className="sidebar-advanced-caret">{GLYPH_ACTIONS.forward}</span>
          </button>
          {/* Workspaces: an ACTION, so it belongs with the other actions rather
              than in the header, and it sits next to the sandbox jar because
              both answer "which environment am I in". */}
          <button
            className="icon-btn"
            title={t('sidebar.workspaces')}
            onClick={() => openWorkspaces(true)}
          >
            {GLYPH_BADGES.capsa}
          </button>
          {/* Sandbox pill (operator request 2c, option A): where agents will
              execute, one glance and one click. Grey = sandbox off (click opens
              the Docker view — ENABLING stays behind its trust-changing
              confirms there); amber stroke = enabled but the container is not
              running (click warms it up in the background); blue stroke = the
              container is live (click opens the Docker view to manage it). */}
          <button
            className={`icon-btn sandbox-pill${
              sandboxStatus?.enabled === true
                ? sandboxStatus.containerState === 'running'
                  ? ' pithos-live'
                  : ' pithos-stale'
                : ''
            }`}
            title={
              sandboxStatus?.enabled === true
                ? sandboxStatus.containerState === 'running'
                  ? t('sidebar.sandboxRunning')
                  : t('sidebar.sandboxStart')
                : t('sidebar.sandboxOff')
            }
            onClick={() => {
              if (sandboxStatus?.enabled === true && sandboxStatus.containerState !== 'running') {
                window.api
                  .sandboxWarmUp()
                  .then(() => showToast('toast.sandboxPreparing'))
                  .catch((e: unknown) =>
                    window.api.reportError('sandbox', `warm-up dispatch failed: ${String(e)}`)
                  )
                return
              }
              setView('sandbox')
            }}
          >
            <PithosGlyph needsAuth={sandboxStatus?.enabled === true && sandboxStatus.authed === false} />
          </button>
        </div>
      )}
      {createOpen && <CreateMenu onClose={() => setCreateOpen(false)} />}

      <ul className="rows">
        {sessions.map((s) => (
          <SessionRow key={s.id} session={s} dnd={dnd} roster={sessions} collapsed={collapsed} />
        ))}
        {sessions.length === 0 && !collapsed && (
          <li className="rows-empty">{t('sidebar.noSessions')}</li>
        )}
      </ul>

      {/* Rendered ALWAYS and hidden by CSS when folded, unlike every other
          block above: MessageBar keeps its draft in a local `useState`, so
          unmounting it would throw away text the operator had typed, with no
          warning and nothing to undo. `display: none` keeps the component
          mounted (draft intact) and still takes its textarea out of the tab
          order. */}
      <MessageBar />

      {!collapsed && (
        <footer className="sidebar-foot" title={config.projectDir}>
          <span className="foot-label">{t('sidebar.project')}</span>
          <span className="foot-path">{config.projectDir}</span>
        </footer>
      )}

      {/* No resize handle on the rail: its width is a constant, and dragging it
          would overwrite the persisted open width with the rail's. */}
      {!collapsed && (
        <div className="sidebar-resize" onMouseDown={startResize} title={t('sidebar.resizeTitle')} />
      )}
    </aside>
  )
}
