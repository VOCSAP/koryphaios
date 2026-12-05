// Pure rules of the Workflow lane of a named lot: which gestures the operator
// may attempt in each execution state, how two lots of the same name are told
// apart, and which locale key a refusal reads. No React, no window.api.

import type {
  LotGestureCode,
  RoadmapItem,
  RoadmapLot,
  RoadmapLotBranches,
  RoadmapLotDoneElsewhere,
  RoadmapLotOpenSend,
  RoadmapLotState,
  RoadmapSyncStatus
} from '@shared/types'
import { laneLotOf, queuedItems, WF_DEFAULT_LOT_ID, wavesOf } from '@shared/workflow'

/** The named lot a card belongs to; null for a card of the default queue. */
export function namedLotOf(item: RoadmapItem): string | null {
  const lot = laneLotOf(item)
  return lot === WF_DEFAULT_LOT_ID ? null : lot
}

export function openLots(lots: readonly RoadmapLot[]): RoadmapLot[] {
  return lots.filter((l) => l.closed_at === null)
}

/** What is told of the journal entries a lot has yet to share; a zero or a false says nothing is shown. */
export interface LotUnsharedTold {
  waiting: number
  blocked: number
  /** The broker cut its list before naming this lot. */
  unknown: boolean
  /** Journal entries of the project that count in no lot. */
  unreadable: number
}

export function lotUnshared(offline: RoadmapSyncStatus['lot_offline'], lotId: string): LotUnsharedTold {
  const told = typeof offline === 'object' ? offline : undefined
  const line = told?.unshared?.find((entry) => entry.lot_id === lotId)
  return {
    waiting: line?.waiting ?? 0,
    blocked: line?.blocked ?? 0,
    unknown: line === undefined && told?.unshared_truncated === true,
    unreadable: told?.unshared_unreadable ?? 0
  }
}

/** The selection, or the default queue once the selected lot is closed or gone. */
export function effectiveLotId(selected: string, lots: readonly RoadmapLot[]): string {
  if (selected === WF_DEFAULT_LOT_ID) return selected
  return openLots(lots).some((l) => l.id === selected) ? selected : WF_DEFAULT_LOT_ID
}

/**
 * here: held by this operator through a lead of this window; elsewhere: this
 * operator, another window; other: another operator. An interrupted execution
 * is reported as such whoever held it, `own` tells the two apart.
 */
export type LotExec = 'none' | 'here' | 'elsewhere' | 'other' | 'interrupted'

export function lotExec(state: RoadmapLotState | null, leadPeerIds: readonly string[]): LotExec {
  const ex = state?.execution
  if (!ex) return 'none'
  if (ex.state === 'interrupted') return 'interrupted'
  if (!ex.own) return 'other'
  return leadPeerIds.includes(ex.controller_peer_id) ? 'here' : 'elsewhere'
}

export interface LotGates {
  order: boolean
  dispatch: boolean
  resume: boolean
  closeExecution: boolean
  deleteLot: boolean
  removeSend: (send: RoadmapLotOpenSend) => boolean
}

/** What the lane offers; the broker stays the judge, these only spare a refusal the operator can predict. */
export function lotGates(input: {
  state: RoadmapLotState | null
  leadPeerIds: readonly string[]
  writable: boolean
  hasLead: boolean
}): LotGates {
  const { state, leadPeerIds, writable, hasLead } = input
  const exec = lotExec(state, leadPeerIds)
  const own = state?.execution?.own ?? false
  const foreign = exec === 'other' || (exec === 'interrupted' && !own)
  const takesWork = writable && hasLead && !state?.branches?.quarantined
  return {
    order: writable && !foreign,
    dispatch: takesWork && (exec === 'none' || exec === 'here'),
    resume: takesWork && exec === 'interrupted' && own,
    closeExecution: writable && own && (exec === 'here' || exec === 'interrupted'),
    deleteLot: writable && !foreign,
    removeSend: (send) => writable && send.own && !foreign
  }
}

export type LotBranchView = 'none' | 'quarantined' | 'awaiting' | 'truncated' | 'remote' | 'confirm'

/** A foreign execution left unconfirmed holds the next send or start back, whether or not the lot reads suspended. */
export function lotBranchView(branches: RoadmapLotBranches | undefined, remote: boolean): LotBranchView {
  if (!branches) return 'none'
  if (branches.quarantined) return 'quarantined'
  if (branches.awaiting_total > 0) return 'awaiting'
  if (branches.confirmed || branches.foreign_total === 0) return 'none'
  if (branches.foreign_total > branches.foreign.length) return 'truncated'
  return remote ? 'remote' : 'confirm'
}

/** Locale keys of the branch chip, one table for the Deck lane and the phone. */
export const BRANCH_CHIP: Record<Exclude<LotBranchView, 'none'>, { label: string; hint: string }> = {
  quarantined: { label: 'roadmap.lot.branches.quarantined', hint: 'roadmap.lot.refused.lot_quarantined' },
  awaiting: { label: 'roadmap.lot.branches.awaiting', hint: 'roadmap.lot.branches.awaitingHint' },
  confirm: { label: 'roadmap.lot.branches.unconfirmed', hint: 'roadmap.lot.branches.unconfirmedHint' },
  truncated: { label: 'roadmap.lot.branches.truncated', hint: 'roadmap.lot.branches.truncatedHint' },
  remote: { label: 'roadmap.lot.branches.inDeck', hint: 'roadmap.lot.branches.unconfirmedHint' }
}

/** The count a branch chip tells: the broker's totals, never the length of a list it may have cut. */
export function lotBranchCount(view: Exclude<LotBranchView, 'none'>, branches: RoadmapLotBranches): number {
  return view === 'awaiting' ? branches.awaiting_total : branches.foreign_total
}

/** The phone reads at most this many lots; past it, the rest is left to the Deck. */
export const LOT_MOBILE_READ_CAP = 8

/**
 * The open lots the phone reads, in the lot list's order: those holding a card
 * of the shown list, and those an open conflict names. `more` counts the ones
 * the cap leaves out.
 */
export function lotsToRead(
  lots: readonly RoadmapLot[],
  items: readonly RoadmapItem[],
  conflictLotIds: readonly string[]
): { ids: string[]; more: number } {
  const withCard = new Set<string>()
  for (const item of items) {
    const lot = namedLotOf(item)
    if (lot !== null) withCard.add(lot)
  }
  const named = new Set(conflictLotIds)
  const relevant = openLots(lots)
    .map((l) => l.id)
    .filter((id) => withCard.has(id) || named.has(id))
  return { ids: relevant.slice(0, LOT_MOBILE_READ_CAP), more: Math.max(0, relevant.length - LOT_MOBILE_READ_CAP) }
}

export type LotMobileRead = RoadmapLotState | 'unreadable'

export interface LotMobileNotice {
  lotId: string
  read: 'ok' | 'unreadable'
  view: LotBranchView
  branches: RoadmapLotBranches | undefined
  doneElsewhere: RoadmapLotDoneElsewhere[]
}

/**
 * The lots the phone has something to tell of, in the order read: a lot whose
 * read failed is told as unreadable, never as quiet; a lot still loading and a
 * quiet one are left out.
 */
export function lotMobileNotices(
  ids: readonly string[],
  reads: ReadonlyMap<string, LotMobileRead>,
  remote: boolean
): LotMobileNotice[] {
  const notices: LotMobileNotice[] = []
  for (const lotId of ids) {
    const read = reads.get(lotId)
    if (read === undefined) continue
    if (read === 'unreadable') {
      notices.push({ lotId, read: 'unreadable', view: 'none', branches: undefined, doneElsewhere: [] })
      continue
    }
    const view = lotBranchView(read.branches, remote)
    const doneElsewhere = read.done_elsewhere ?? []
    if (view === 'none' && doneElsewhere.length === 0) continue
    notices.push({ lotId, read: 'ok', view, branches: read.branches, doneElsewhere })
  }
  return notices
}

/**
 * The picker label of each open lot. Two lots may share a name: the creation
 * day tells them apart, and the time when they were created the same day.
 */
export function lotLabels(
  lots: readonly RoadmapLot[],
  locale: string | undefined
): Map<string, { name: string; suffix: string | null }> {
  const open = openLots(lots)
  const count = new Map<string, number>()
  for (const l of open) count.set(l.name, (count.get(l.name) ?? 0) + 1)
  const day = (l: RoadmapLot): string =>
    new Date(l.created_at).toLocaleDateString(locale, { day: 'numeric', month: 'short' })
  const out = new Map<string, { name: string; suffix: string | null }>()
  for (const l of open) {
    if ((count.get(l.name) ?? 0) < 2) {
      out.set(l.id, { name: l.name, suffix: null })
      continue
    }
    const sameDay = open.some((o) => o.id !== l.id && o.name === l.name && day(o) === day(l))
    const suffix = sameDay
      ? new Date(l.created_at).toLocaleString(locale, {
          day: 'numeric',
          month: 'short',
          hour: '2-digit',
          minute: '2-digit'
        })
      : day(l)
    out.set(l.id, { name: l.name, suffix })
  }
  return out
}

/** The `--lot-N` slot of a card's lot; null for the default queue and a closed lot. */
export function lotColorOf(item: RoadmapItem, lots: readonly RoadmapLot[]): number | null {
  const id = namedLotOf(item)
  if (id === null) return null
  const lot = lots.find((l) => l.id === id)
  return lot && lot.closed_at === null ? lot.color : null
}

// Literal keys, so the locale guards see each one produced; the Record type
// fails the build when a code joins LotGestureCode without its message.
const REFUSAL_KEYS: Record<LotGestureCode, string> = {
  lot_invalid_request: 'roadmap.lot.refused.lot_invalid_request',
  lot_unauthorized: 'roadmap.lot.refused.lot_unauthorized',
  lot_replica_read_only: 'roadmap.lot.refused.lot_replica_read_only',
  lot_unknown: 'roadmap.lot.refused.lot_unknown',
  lot_unknown_card: 'roadmap.lot.refused.lot_unknown_card',
  lot_unknown_send: 'roadmap.lot.refused.lot_unknown_send',
  lot_closed: 'roadmap.lot.refused.lot_closed',
  lot_mismatch: 'roadmap.lot.refused.lot_mismatch',
  lot_directive: 'roadmap.lot.refused.lot_directive',
  lot_card_locked: 'roadmap.lot.refused.lot_card_locked',
  lot_card_terminal: 'roadmap.lot.refused.lot_card_terminal',
  lot_card_inactive: 'roadmap.lot.refused.lot_card_inactive',
  lot_queue_incomplete: 'roadmap.lot.refused.lot_queue_incomplete',
  lot_queue_stale: 'roadmap.lot.refused.lot_queue_stale',
  lot_open_send: 'roadmap.lot.refused.lot_open_send',
  lot_execution_open_sends: 'roadmap.lot.refused.lot_execution_open_sends',
  lot_execution_held: 'roadmap.lot.refused.lot_execution_held',
  lot_execution_interrupted: 'roadmap.lot.refused.lot_execution_interrupted',
  lot_execution_not_started: 'roadmap.lot.refused.lot_execution_not_started',
  lot_execution_unproven: 'roadmap.lot.refused.lot_execution_unproven',
  lot_execution_grantee: 'roadmap.lot.refused.lot_execution_grantee',
  lot_execution_controller: 'roadmap.lot.refused.lot_execution_controller',
  lot_execution_stale: 'roadmap.lot.refused.lot_execution_stale',
  lot_execution_replica: 'roadmap.lot.refused.lot_execution_replica',
  lot_execution_concurrent: 'roadmap.lot.refused.lot_execution_concurrent',
  lot_frontier_too_wide: 'roadmap.lot.refused.lot_frontier_too_wide',
  lot_executions_full: 'roadmap.lot.refused.lot_executions_full',
  lot_broker_mismatch: 'roadmap.lot.refused.lot_broker_mismatch',
  lot_quarantined: 'roadmap.lot.refused.lot_quarantined',
  no_lead: 'roadmap.lot.refused.no_lead',
  branches_truncated: 'roadmap.lot.refused.branches_truncated',
  branches_unread: 'roadmap.lot.refused.branches_unread',
  branches_awaiting: 'roadmap.lot.refused.branches_awaiting',
  unsupported: 'roadmap.lot.refused.unsupported',
  failed: 'roadmap.lot.refused.failed'
}

/** A code the Deck does not know (a newer broker) reads the generic failure. */
export function lotRefusalKey(code: LotGestureCode): string {
  return REFUSAL_KEYS[code] ?? REFUSAL_KEYS.failed
}

/** A lot's waves with one card taken out, empty waves dropped. */
export function lotWavesWithout(items: RoadmapItem[], id: string): string[][] {
  return wavesOf(queuedItems(items))
    .map((w) => w.filter((x) => x !== id))
    .filter((w) => w.length > 0)
}
