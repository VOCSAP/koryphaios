import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  LotGestureCode,
  LotGestureRefusal,
  LotGestureResult,
  RoadmapItem,
  RoadmapLot,
  RoadmapLotDoneElsewhere,
  RoadmapLotForeignBranch,
  RoadmapLotOpenSend,
  RoadmapLotState
} from '@shared/types'
import {
  buildAppendToQueue,
  doneElsewhereOffLane,
  laneItems,
  lotQueueSource,
  WF_DEFAULT_LOT_ID,
  type QueueSource
} from '@shared/workflow'
import { GLYPH_ACTIONS, GLYPH_BADGES } from './icons'
import { useDeck } from '../store'
import { useT } from '../i18n'
import { ConfirmDialog } from './ConfirmDialog'
import { ContextMenu, type ContextMenuEntry, type ContextMenuItem } from './ContextMenu'
import { dispatchFeedback } from '../dispatch-feedback'
import {
  effectiveLotId,
  lotBranchView,
  lotExec,
  lotGates,
  lotLabels,
  lotRefusalKey,
  lotUnshared,
  lotWavesWithout,
  namedLotOf,
  openLots,
  type LotBranchView,
  type LotExec
} from '../lot-lane'
import { useDeckHost } from './lot-conflict-parts'

type Toast = ReturnType<typeof useDeck.getState>['showToast']

/** Toasts a refusal under its own locale key; a stale queue is news, not an error. */
export function toastLotRefusal(showToast: Toast, r: LotGestureRefusal): void {
  showToast(lotRefusalKey(r.code), r.code === 'lot_queue_stale' ? 'info' : 'error')
}

async function readLotState(lotId: string): Promise<LotGestureResult<{ state: RoadmapLotState }>> {
  try {
    return await window.api.roadmapLotState(lotId)
  } catch (e) {
    window.api.reportError('roadmap', `lot state read failed: ${e instanceof Error ? e.message : String(e)}`)
    return { ok: false, code: 'failed' }
  }
}

/**
 * Appends a card of a named lot to that lot's own queue, its unmet dependencies
 * of the same lot with it, under the queue_rev just read. 'already' when the
 * card is queued there already.
 */
export async function appendToNamedLot(
  queue: QueueSource,
  item: RoadmapItem,
  lotId: string
): Promise<LotGestureResult | 'already'> {
  const read = await readLotState(lotId)
  if (!read.ok) return read
  const { state } = read
  if (state.queue.some((q) => q.card_id === item.id)) return 'already'
  if (state.queue_rev === undefined) return { ok: false, code: 'unsupported' }
  const payload = buildAppendToQueue(lotQueueSource(queue, lotId, state.queue), item.id)
  return window.api.roadmapLotOrder(lotId, payload.waves, state.queue_rev)
}

async function removeFromNamedLot(queue: QueueSource, item: RoadmapItem, lotId: string): Promise<LotGestureResult> {
  const read = await readLotState(lotId)
  if (!read.ok) return read
  const { state } = read
  if (state.queue_rev === undefined) return { ok: false, code: 'unsupported' }
  const waves = lotWavesWithout(lotQueueSource(queue, lotId, state.queue).all, item.id)
  return window.api.roadmapLotOrder(lotId, waves, state.queue_rev)
}

function LotDot({ color }: { color: number | null }): React.JSX.Element {
  return color === null ? (
    <span className="wf-lot-dot is-empty" />
  ) : (
    <span className="wf-lot-dot" style={{ '--lot-color': `var(--lot-${color})` } as React.CSSProperties} />
  )
}

const EXEC_CHIP: Record<Exclude<LotExec, 'none'>, { label: string; hint: string }> = {
  here: { label: 'roadmap.lot.state.here', hint: 'roadmap.lot.state.hereHint' },
  elsewhere: { label: 'roadmap.lot.state.elsewhere', hint: 'roadmap.lot.state.elsewhereHint' },
  other: { label: 'roadmap.lot.state.other', hint: 'roadmap.lot.state.otherHint' },
  interrupted: { label: 'roadmap.lot.state.interrupted', hint: 'roadmap.lot.state.interruptedHint' }
}

const BRANCH_CHIP: Record<Exclude<LotBranchView, 'none'>, { label: string; hint: string }> = {
  quarantined: { label: 'roadmap.lot.branches.quarantined', hint: 'roadmap.lot.refused.lot_quarantined' },
  awaiting: { label: 'roadmap.lot.branches.awaiting', hint: 'roadmap.lot.branches.awaitingHint' },
  confirm: { label: 'roadmap.lot.branches.unconfirmed', hint: 'roadmap.lot.branches.unconfirmedHint' },
  truncated: { label: 'roadmap.lot.branches.truncated', hint: 'roadmap.lot.branches.truncatedHint' },
  remote: { label: 'roadmap.lot.branches.inDeck', hint: 'roadmap.lot.branches.unconfirmedHint' }
}

const ELSEWHERE_CHIP: Record<
  RoadmapLotDoneElsewhere['status'],
  { className: string; glyph: React.JSX.Element; label: string; hint: string }
> = {
  done: {
    className: 'rm-badge wf-elsewhere rm-badge-status-done',
    glyph: GLYPH_BADGES.checkboxOn,
    label: 'roadmap.lot.doneElsewhere.done',
    hint: 'roadmap.lot.doneElsewhere.doneHint'
  },
  archived: {
    className: 'rm-badge wf-elsewhere',
    glyph: GLYPH_BADGES.archive,
    label: 'roadmap.lot.doneElsewhere.archived',
    hint: 'roadmap.lot.doneElsewhere.archivedHint'
  }
}

type NameDialog = { mode: 'create' | 'rename'; name: string }

export interface LotLane {
  /** Every lot, closed ones included, for the board. */
  lots: RoadmapLot[]
  /** The lane's lot: the selection, or the default queue once it is closed. */
  lotId: string
  source: QueueSource
  canOrder: boolean
  canDispatch: boolean
  /** A card enters a named lot through its menu's move entry only, never by a creation in the lane. */
  canCreate: boolean
  emptyText: string | undefined
  manualHint: string | undefined
  headStart: React.ReactNode
  headActions: React.ReactNode
  band: React.ReactNode
  /** Says a card of the shown lot is closed on the replica's upstream; null otherwise. */
  elsewhereBadge: (cardId: string) => React.ReactNode
  /** Mounted once by the view, outside the lane, so the fullscreen toggle keeps them. */
  overlays: React.ReactNode
  reorder: (ids: string[], waves: string[][]) => Promise<void>
  dispatch: () => Promise<void>
  appendToQueue: (item: RoadmapItem) => Promise<void>
  removeFromQueue: (item: RoadmapItem) => Promise<void>
  /** The card menu's move entry; null on a broker without lots. */
  moveEntry: (item: RoadmapItem, x: number, y: number, locked: boolean) => ContextMenuItem | null
  /**
   * The card with the rank its own lot gives it. The card list serves a named
   * lot's rank as null, so only the state of the lot shown here can say it.
   */
  withLotRank: (item: RoadmapItem) => RoadmapItem
  /** True when the card's queue may not be changed from here (its lot is read only). */
  readOnlyFor: (item: RoadmapItem) => boolean
  /**
   * Non-null for a card of a named lot other than the lane's: its rank is unknown
   * here (no extra state read), so Add and Remove stay disabled with this hint.
   */
  queueHintFor: (item: RoadmapItem) => string | null
  /** True, with the reason on screen, when the lane's lot cannot be ordered yet: call before any write. */
  orderRefusedNow: () => boolean
}

/**
 * The lot side of the Workflow view. The default queue keeps its own paths,
 * handed in by the view; a named lot reads its state from the broker and
 * writes through the lot gestures only.
 */
export function useLotLane({
  queue,
  refresh,
  hasLead,
  leadPeerIds,
  defaultReorder,
  defaultDispatch,
  defaultAppend,
  defaultRemove
}: {
  queue: QueueSource
  refresh: () => Promise<void>
  hasLead: boolean
  leadPeerIds: readonly string[]
  defaultReorder: (ids: string[], waves: string[][]) => Promise<void>
  defaultDispatch: () => Promise<void>
  defaultAppend: (item: RoadmapItem) => Promise<void>
  defaultRemove: (item: RoadmapItem) => Promise<void>
}): LotLane {
  const t = useT()
  const showToast = useDeck((s) => s.showToast)
  const locale = useDeck((s) => s.config?.locale) || undefined
  const remote = useDeck((s) => s.remote)
  const offline = useDeck((s) => s.roadmapSync.status.lot_offline)
  const host = useDeckHost(t)
  const [lots, setLots] = useState<RoadmapLot[]>([])
  const [supported, setSupported] = useState(false)
  const [writable, setWritable] = useState(true)
  const [selected, setSelected] = useState<string>(WF_DEFAULT_LOT_ID)
  const [loadedState, setState] = useState<RoadmapLotState | null>(null)
  const [pickerAt, setPickerAt] = useState<{ x: number; y: number } | null>(null)
  const [moveMenu, setMoveMenu] = useState<{ x: number; y: number; item: RoadmapItem } | null>(null)
  const [nameDialog, setNameDialog] = useState<NameDialog | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [closeRefused, setCloseRefused] = useState<string[] | null>(null)
  // The lot, the digest and the list the operator reads, held as they were when the dialog opened.
  const [branchDialog, setBranchDialog] = useState<{
    lotId: string
    digest: string
    foreign: RoadmapLotForeignBranch[]
  } | null>(null)
  const [readFailure, setReadFailure] = useState<{ lotId: string; code: LotGestureCode } | null>(null)

  const lotId = effectiveLotId(selected, lots)
  const named = lotId !== WF_DEFAULT_LOT_ID
  const current = named ? lots.find((l) => l.id === lotId) : undefined
  // Between a lot change and its first answer, the previous lot's state is never read as this one's.
  const state = loadedState?.lot_id === lotId ? loadedState : null
  // Why the state is missing once the last read was refused; null while it is still loading.
  const failure = state === null && readFailure?.lotId === lotId ? readFailure.code : null
  const shownLot = useRef(lotId)
  shownLot.current = lotId
  // Two loads in flight may answer out of order, for one lot or across a lot
  // change (which always starts a new load): only the latest one lands.
  const loadSeq = useRef(0)

  const load = useCallback(async (): Promise<void> => {
    const want = shownLot.current
    const seq = ++loadSeq.current
    try {
      const list = await window.api.roadmapLotList()
      if (seq !== loadSeq.current) return
      if (list.ok) {
        setLots(list.lots)
        setWritable(list.writable)
        setSupported(true)
      } else if (list.code === 'unsupported') {
        setSupported(false)
      }
    } catch (e) {
      window.api.reportError('roadmap', `lot list read failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (want === WF_DEFAULT_LOT_ID) return
    const read = await readLotState(want)
    if (seq !== loadSeq.current) return
    // A refusal is already traced main-side, by the lot gesture that answered it.
    setState(read.ok ? read.state : null)
    setReadFailure(read.ok ? null : { lotId: want, code: read.code })
  }, [])

  useEffect(() => {
    setState(null)
    setConfirmDelete(false)
    setCloseRefused(null)
    setBranchDialog(null)
    setNameDialog(null)
  }, [lotId])

  useEffect(() => {
    void load()
  }, [load, queue.all, lotId])

  const settle = async (): Promise<void> => {
    await refresh()
    await load()
  }

  /** Runs one gesture; `onRefused` returns true when it handled the refusal itself. */
  const run = async <T extends object>(
    gesture: () => Promise<LotGestureResult<T>>,
    onOk?: (r: { ok: true } & T) => void,
    onRefused?: (r: LotGestureRefusal) => boolean
  ): Promise<void> => {
    try {
      const r = await gesture()
      if (r.ok) onOk?.(r)
      else if (!onRefused?.(r)) toastLotRefusal(showToast, r)
    } catch (e) {
      window.api.reportError('roadmap', `lot gesture failed: ${e instanceof Error ? e.message : String(e)}`)
      showToast(lotRefusalKey('failed'), 'error')
    }
    await settle()
  }

  const gates = lotGates({ state, leadPeerIds, writable, hasLead })
  const exec = named ? lotExec(state, leadPeerIds) : 'none'
  const branches = named ? state?.branches : undefined
  const branchView = lotBranchView(branches, remote)
  const epoch = state?.execution?.epoch
  const source = named ? lotQueueSource(queue, lotId, state?.queue ?? []) : queue
  const titleOf = (id: string): string => queue.all.find((i) => i.id === id)?.title ?? id.slice(0, 8)

  /** True, with the reason on screen, when the lane's lot cannot be ordered yet. */
  const orderRefusedNow = (): boolean => {
    if (!named || state !== null) return false
    if (failure !== null) toastLotRefusal(showToast, { ok: false, code: failure })
    else showToast('roadmap.lot.stateLoading', 'info')
    return true
  }

  const reorder = async (ids: string[], waves: string[][]): Promise<void> => {
    if (!named) return defaultReorder(ids, waves)
    if (orderRefusedNow() || state === null) return
    const rev = state.queue_rev
    if (rev === undefined) {
      showToast(lotRefusalKey('unsupported'), 'error')
      return
    }
    await run(() => window.api.roadmapLotOrder(lotId, waves, rev))
  }

  const dispatch = async (): Promise<void> => {
    if (!named) return defaultDispatch()
    try {
      const f = dispatchFeedback(await window.api.roadmapLotDispatch(lotId))
      showToast(f.key, f.level, { params: f.params })
    } catch (e) {
      window.api.reportError('roadmap', `lot dispatch failed: ${e instanceof Error ? e.message : String(e)}`)
      showToast(lotRefusalKey('failed'), 'error')
    }
    await settle()
  }

  const appendToQueue = async (item: RoadmapItem): Promise<void> => {
    const lid = namedLotOf(item)
    if (lid === null) return defaultAppend(item)
    await run(async () => {
      const r = await appendToNamedLot(queue, item, lid)
      if (r !== 'already') return r
      showToast('roadmap.lot.alreadyQueued', 'info')
      return { ok: true }
    })
  }

  const removeFromQueue = async (item: RoadmapItem): Promise<void> => {
    const lid = namedLotOf(item)
    if (lid === null) return defaultRemove(item)
    await run(() => removeFromNamedLot(queue, item, lid))
  }

  const withLotRank = (item: RoadmapItem): RoadmapItem => {
    const lid = namedLotOf(item)
    if (lid === null || lid !== lotId || state === null) return item
    const rank = state.queue.find((q) => q.card_id === item.id)?.queue ?? null
    return rank === item.queue ? item : { ...item, queue: rank }
  }

  const readOnlyFor = (item: RoadmapItem): boolean => namedLotOf(item) !== null && !writable

  const queueHintFor = (item: RoadmapItem): string | null => {
    const lid = namedLotOf(item)
    if (lid === null || lid === lotId) return null
    return t('roadmap.lot.showLotHint', { name: lots.find((l) => l.id === lid)?.name ?? lid.slice(0, 8) })
  }

  const labels = lotLabels(lots, locale)
  const open = openLots(lots)
  const lotName = (l: RoadmapLot): React.ReactNode => {
    const label = labels.get(l.id)
    return (
      <>
        <span className="wf-lot-name">{l.name}</span>
        {label?.suffix && <span className="wf-lot-suffix">{label.suffix}</span>}
      </>
    )
  }

  const moveEntry = (item: RoadmapItem, x: number, y: number, locked: boolean): ContextMenuItem | null => {
    if (!supported) return null
    const from = namedLotOf(item)
    const targets = open.filter((l) => l.id !== from).length + (from === null ? 0 : 1)
    return {
      label: (
        <>
          {GLYPH_ACTIONS.forward} {t('roadmap.lot.move')}
        </>
      ),
      disabled: locked || !writable || targets === 0,
      onSelect: () => setMoveMenu({ x, y, item })
    }
  }

  const moveTo = (item: RoadmapItem, to: string | null): void => {
    const name = to === null ? t('roadmap.lot.default') : (lots.find((l) => l.id === to)?.name ?? '')
    void run(
      () => window.api.roadmapLotMove([item.id], namedLotOf(item), to),
      () => showToast('roadmap.lot.moved', 'success', { params: { name } })
    )
  }

  const submitName = (d: NameDialog): void => {
    const name = d.name.trim()
    if (!name) return
    setNameDialog(null)
    if (d.mode === 'create') {
      void run(
        () => window.api.roadmapLotCreate(name),
        (r) => setSelected(r.lot.id)
      )
    } else if (named) {
      void run(() => window.api.roadmapLotRename(lotId, name))
    }
  }

  const closeExecution = (confirmCardIds?: string[]): void => {
    if (epoch === undefined) return
    void run(
      () => window.api.roadmapLotCloseExecution(lotId, epoch, confirmCardIds),
      undefined,
      (r) => {
        if (r.code !== 'lot_execution_open_sends' || confirmCardIds || !r.openCardIds?.length) return false
        setCloseRefused(r.openCardIds)
        return true
      }
    )
  }

  const pickerItems: ContextMenuEntry[] = [
    {
      label: (
        <span className="wf-lot-entry">
          <span className="wf-lot-check">{lotId === WF_DEFAULT_LOT_ID && GLYPH_ACTIONS.check}</span>
          <LotDot color={null} />
          <span className="wf-lot-name">{t('roadmap.lot.default')}</span>
        </span>
      ),
      onSelect: () => setSelected(WF_DEFAULT_LOT_ID)
    },
    ...open.map(
      (l): ContextMenuItem => ({
        label: (
          <span className="wf-lot-entry">
            <span className="wf-lot-check">{l.id === lotId && GLYPH_ACTIONS.check}</span>
            <LotDot color={l.color} />
            {lotName(l)}
          </span>
        ),
        onSelect: () => setSelected(l.id)
      })
    ),
    { separator: true },
    {
      label: (
        <span className="wf-lot-entry">
          <span className="wf-lot-check is-action">{GLYPH_ACTIONS.plus}</span>
          {t('roadmap.lot.create')}
        </span>
      ),
      disabled: !writable,
      onSelect: () => setNameDialog({ mode: 'create', name: '' })
    },
    {
      label: (
        <span className="wf-lot-entry">
          <span className="wf-lot-check is-action">{GLYPH_ACTIONS.edit}</span>
          {t('roadmap.lot.rename')}
        </span>
      ),
      disabled: !writable || !named,
      onSelect: () => setNameDialog({ mode: 'rename', name: current?.name ?? '' })
    }
  ]

  const headStart = supported ? (
    <button
      type="button"
      className={`wf-lot-trigger${current ? ' has-lot' : ''}`}
      style={
        current && current.color !== null
          ? ({ '--lot-color': `var(--lot-${current.color})` } as React.CSSProperties)
          : undefined
      }
      title={t('roadmap.lot.pick')}
      aria-haspopup="menu"
      onClick={(e) => {
        const r = e.currentTarget.getBoundingClientRect()
        setPickerAt({ x: r.left, y: r.bottom + 4 })
      }}
    >
      {current ? lotName(current) : <span className="wf-lot-name">{t('roadmap.lot.default')}</span>}
      <span className="wf-lot-chevron">{GLYPH_ACTIONS.down}</span>
    </button>
  ) : null

  const unshared = lotUnshared(offline, lotId)
  const unsharedBadges = (
    <>
      {unshared.waiting > 0 && (
        <span className="rm-badge wf-lot-state" title={t('roadmap.lot.unshared.waitingHint', { host })}>
          {t('roadmap.lot.unshared.waiting', { count: unshared.waiting })}
        </span>
      )}
      {unshared.blocked > 0 && (
        <span className="rm-badge wf-lot-state is-interrupted" title={t('roadmap.lot.unshared.blockedHint', { host })}>
          {GLYPH_BADGES.warning} {t('roadmap.lot.unshared.blocked', { count: unshared.blocked })}
        </span>
      )}
      {unshared.unknown && (
        <span className="rm-badge wf-lot-state" title={t('roadmap.lot.unshared.unknownHint', { host })}>
          {t('roadmap.lot.unshared.unknown')}
        </span>
      )}
      {unshared.unreadable > 0 && (
        <span className="rm-badge wf-lot-state is-interrupted" title={t('roadmap.lot.unshared.unreadableHint', { host })}>
          {GLYPH_BADGES.warning} {t('roadmap.lot.unshared.unreadable', { count: unshared.unreadable })}
        </span>
      )}
    </>
  )

  const namedActions = named ? (
    <>
      {!writable && (
        <span className="rm-badge wf-lot-state" title={t('roadmap.lot.state.readOnlyHint')}>
          {GLYPH_BADGES.lock} {t('roadmap.lot.state.readOnly')}
        </span>
      )}
      {exec !== 'none' && (
        <span className={`rm-badge wf-lot-state is-${exec}`} title={t(EXEC_CHIP[exec].hint)}>
          {exec === 'interrupted' && GLYPH_BADGES.warning} {t(EXEC_CHIP[exec].label)}
        </span>
      )}
      {branches && branchView !== 'none' && (
        <span className="rm-badge wf-lot-state is-interrupted" title={t(BRANCH_CHIP[branchView].hint)}>
          {GLYPH_BADGES.warning}{' '}
          {t(BRANCH_CHIP[branchView].label, {
            count: branchView === 'awaiting' ? branches.awaiting_total : branches.foreign_total
          })}
        </span>
      )}
      {branches && branchView === 'confirm' && (
        <button
          className="btn btn-sm"
          title={t('roadmap.lot.branches.unconfirmedHint')}
          onClick={() => setBranchDialog({ lotId, digest: branches.digest, foreign: branches.foreign })}
        >
          {GLYPH_ACTIONS.check} {t('roadmap.lot.branches.confirm')}
        </button>
      )}
      {exec === 'interrupted' && (
        <button
          className="btn btn-sm"
          disabled={!gates.resume}
          title={t('roadmap.lot.resumeHint')}
          onClick={() => {
            if (epoch !== undefined) void run(() => window.api.roadmapLotResume(lotId, epoch))
          }}
        >
          {GLYPH_ACTIONS.restore} {t('roadmap.lot.resume')}
        </button>
      )}
      {exec !== 'none' && (
        <button
          className="btn btn-sm"
          disabled={!gates.closeExecution}
          title={t('roadmap.lot.closeExecutionHint')}
          onClick={() => closeExecution()}
        >
          {GLYPH_ACTIONS.stop} {t('roadmap.lot.closeExecution')}
        </button>
      )}
      <button
        className="btn btn-sm danger"
        disabled={!gates.deleteLot}
        title={t('roadmap.lot.deleteHint')}
        onClick={() => setConfirmDelete(true)}
      >
        {GLYPH_ACTIONS.trash} {t('roadmap.lot.delete')}
      </button>
    </>
  ) : null
  const headActions = (
    <>
      {unsharedBadges}
      {namedActions}
    </>
  )

  const elsewhereBadge = (cardId: string): React.ReactNode => {
    const status = state?.done_elsewhere?.find((c) => c.card_id === cardId)?.status
    if (!status) return null
    const chip = ELSEWHERE_CHIP[status]
    return (
      <span className={chip.className} title={t(chip.hint)}>
        {chip.glyph} {t(chip.label)}
      </span>
    )
  }

  const sends = named ? (state?.open_sends ?? []) : []
  const sendBand =
    sends.length > 0 ? (
      <div className="wf-sends">
        <span className="wf-sends-head">
          <span className="wf-sends-glyph">{GLYPH_ACTIONS.forward}</span>
          {t('roadmap.lot.sends', { count: sends.length })}
        </span>
        <ul className="wf-sends-list">
          {sends.map((s: RoadmapLotOpenSend) => (
            <li key={`${s.card_id}-${s.epoch}`} className="wf-send">
              <span className="wf-send-title">{titleOf(s.card_id)}</span>
              {elsewhereBadge(s.card_id)}
              <span className="wf-send-meta">
                {s.target_peer_id} · {new Date(s.sent_at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
              </span>
              <button
                className="btn btn-sm danger"
                disabled={!gates.removeSend(s)}
                title={t('roadmap.lot.removeSendHint')}
                onClick={() =>
                  void run(
                    () => window.api.roadmapLotRemoveSend(lotId, s.epoch, s.card_id),
                    () => showToast('roadmap.lot.removed', 'success')
                  )
                }
              >
                {GLYPH_ACTIONS.shears} {t('roadmap.lot.removeSend')}
              </button>
            </li>
          ))}
        </ul>
      </div>
    ) : null

  const offLane = doneElsewhereOffLane(state?.done_elsewhere ?? [], laneItems(source.all, lotId), sends)
  const offLaneBand =
    offLane.length > 0 ? (
      <div className="wf-sends">
        <span className="wf-sends-head">{t('roadmap.lot.doneElsewhere.offLane', { count: offLane.length })}</span>
        <ul className="wf-sends-list wf-elsewhere-list">
          {offLane.map((c) => (
            <li key={c.card_id} className="wf-send">
              <span className="wf-send-title">{titleOf(c.card_id)}</span>
              {elsewhereBadge(c.card_id)}
            </li>
          ))}
        </ul>
      </div>
    ) : null

  const band =
    sendBand || offLaneBand ? (
      <>
        {sendBand}
        {offLaneBand}
      </>
    ) : null

  const moveItems = (item: RoadmapItem): ContextMenuEntry[] => {
    const from = namedLotOf(item)
    const entries: ContextMenuEntry[] = []
    if (from !== null) {
      entries.push({
        label: (
          <span className="wf-lot-entry">
            <LotDot color={null} />
            <span className="wf-lot-name">{t('roadmap.lot.default')}</span>
          </span>
        ),
        onSelect: () => moveTo(item, null)
      })
    }
    for (const l of open) {
      if (l.id === from) continue
      entries.push({
        label: (
          <span className="wf-lot-entry">
            <LotDot color={l.color} />
            {lotName(l)}
          </span>
        ),
        onSelect: () => moveTo(item, l.id)
      })
    }
    return entries
  }

  const overlays = (
    <>
      {pickerAt && (
        <ContextMenu x={pickerAt.x} y={pickerAt.y} items={pickerItems} onClose={() => setPickerAt(null)} />
      )}
      {moveMenu && (
        <ContextMenu
          x={moveMenu.x}
          y={moveMenu.y}
          items={moveItems(moveMenu.item)}
          onClose={() => setMoveMenu(null)}
        />
      )}
      {nameDialog && (
        <div className="modal-backdrop" onMouseDown={() => setNameDialog(null)}>
          <form
            className="modal modal-confirm"
            onMouseDown={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault()
              submitName(nameDialog)
            }}
          >
            <h2>{t(nameDialog.mode === 'create' ? 'roadmap.lot.createTitle' : 'roadmap.lot.renameTitle')}</h2>
            <label className="field">
              <span>{t('roadmap.lot.nameLabel')}</span>
              <input
                autoFocus
                value={nameDialog.name}
                onChange={(e) => setNameDialog({ ...nameDialog, name: e.target.value })}
              />
            </label>
            <div className="modal-actions">
              <button type="button" onClick={() => setNameDialog(null)}>
                {t('common.cancel')}
              </button>
              <button type="submit" className="primary" disabled={!nameDialog.name.trim()}>
                {t(nameDialog.mode === 'create' ? 'roadmap.lot.createConfirm' : 'roadmap.lot.renameConfirm')}
              </button>
            </div>
          </form>
        </div>
      )}
      {confirmDelete && current && (
        <ConfirmDialog
          title={t('roadmap.lot.deleteTitle', { name: current.name })}
          message={t('roadmap.lot.deleteMessage')}
          confirmLabel={t('roadmap.lot.deleteConfirm')}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => {
            setConfirmDelete(false)
            const id = lotId
            void run(
              () => window.api.roadmapLotDelete(id),
              (r) => {
                setSelected(WF_DEFAULT_LOT_ID)
                showToast('roadmap.lot.deleted', 'success', { params: { count: r.released.length } })
              }
            )
          }}
        />
      )}
      {branchDialog && (
        <ConfirmDialog
          title={t('roadmap.lot.branches.title')}
          message={t('roadmap.lot.branches.message')}
          details={branchDialog.foreign.map((f) => {
            const named = { execution: f.execution_ref, origin: f.origin_broker_id.slice(0, 8) }
            return f.started_at === undefined
              ? t('roadmap.lot.branches.entry', named)
              : t('roadmap.lot.branches.entryStarted', { ...named, date: f.started_at })
          })}
          monoDetails
          confirmLabel={t('roadmap.lot.branches.confirm')}
          tone="neutral"
          onCancel={() => setBranchDialog(null)}
          onConfirm={() => {
            const { lotId: read, digest } = branchDialog
            setBranchDialog(null)
            void run(
              () => window.api.roadmapLotConfirmBranch(read, digest),
              () => showToast('roadmap.lot.branches.confirmed', 'success')
            )
          }}
        />
      )}
      {closeRefused && (
        <ConfirmDialog
          title={t('roadmap.lot.closeRefusedTitle')}
          message={t('roadmap.lot.closeRefusedMessage')}
          details={closeRefused.map(titleOf)}
          confirmLabel={t('roadmap.lot.closeAnyway')}
          onCancel={() => setCloseRefused(null)}
          onConfirm={() => {
            const ids = closeRefused
            setCloseRefused(null)
            closeExecution(ids)
          }}
        />
      )}
    </>
  )

  return {
    lots,
    lotId,
    source,
    canOrder: !named || gates.order,
    canDispatch: !named || gates.dispatch,
    canCreate: !named,
    emptyText: !named
      ? undefined
      : state !== null
        ? t('roadmap.lot.empty')
        : failure !== null
          ? t(lotRefusalKey(failure))
          : t('roadmap.lot.loading'),
    manualHint: named ? t('roadmap.lot.manualHint', { action: t('roadmap.dispatchFirst') }) : undefined,
    headStart,
    headActions,
    band,
    elsewhereBadge,
    overlays,
    reorder,
    dispatch,
    appendToQueue,
    removeFromQueue,
    moveEntry,
    withLotRank,
    readOnlyFor,
    queueHintFor,
    orderRefusedNow
  }
}
