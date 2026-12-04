// Which single banner the top strip shows. Pure, so the PRIORITY between the
// four states is testable without mounting the renderer: the states overlap in
// real life (a link that comes back both clears the offline banner and reveals
// the conflicts it produced), and only one bar may ever be painted -- the
// banner is a fixed overlay, two of them would stack over the window.
//
// No React, no electron, no @shared alias: importable by a relative path from
// bun test.

import type {
  HostRoadmapMcpStatus,
  OperatorTrustState,
  RoadmapSyncEvent,
  RoadmapSyncOfflineReason,
  RoadmapSyncStatus
} from './types'

export type StatusBannerKind =
  | 'broker-stopped'
  | 'broker-down'
  | 'operator-unconfigured'
  | 'operator-not-trusted'
  | 'operator-incompatible'
  | 'operator-identity-unreadable'
  | 'operator-invalid'
  | 'operator-unreachable'
  | 'host-roadmap-missing'
  | 'host-roadmap-wrong-scope'
  | 'conflicts'
  | 'conflicts-partial'
  | 'refused'
  | 'lot-quarantine'
  | 'lot-facts-stuck'
  | 'replica-offline'
  | 'queue-undelivered'

export interface StatusBannerInput {
  /** The operator stopped the local broker on purpose: not dismissable, only Start clears it. */
  brokerManualStop: boolean
  /** Reachability of the LOCAL broker; null until the first poll answers. */
  brokerUp: boolean | null
  /** The operator hid the banner of the outage currently open. */
  brokerDismissed: boolean
  operatorTrust: OperatorTrustState
  /**
   * Conflicts of THIS project -- the same count as the Roadmap rail badge,
   * never `status.conflicts`, which the broker computes across every project.
   */
  conflicts: number
  /** What `conflictReading` tells of this project. */
  reading?: ConflictReading
  status: RoadmapSyncStatus
  /** Host kory-roadmap probe verdict; null until it answers. Absent = no host banner. */
  hostRoadmapMcp?: HostRoadmapMcpStatus | null
  /** The operator hid the lot fact banner at the counts now reported. */
  lotFactsDismissed?: boolean
  /** The operator hid the quarantine banner for the lots now reported. */
  lotQuarantineDismissed?: boolean
}

export function bannerKind(input: StatusBannerInput): StatusBannerKind | null {
  if (input.brokerManualStop) return 'broker-stopped'
  if (input.brokerUp === false) return input.brokerDismissed ? null : 'broker-down'
  if (input.conflicts + (input.reading?.lots ?? 0) > 0) return 'conflicts'
  // `online === true` and not merely "not false": an undefined online is a
  // broker that never reported one, and a refusal counter without a link state
  // must not be read as a healthy link.
  if (input.status.online === true && (input.status.refused ?? 0) > 0) {
    return queueUndelivered(input) ? 'queue-undelivered' : 'refused'
  }
  if (lotQuarantineKey(input.status) !== null && !input.lotQuarantineDismissed) return 'lot-quarantine'
  if (lotFactsKey(input.status) !== null && !input.lotFactsDismissed) return 'lot-facts-stuck'
  if (input.operatorTrust === 'unconfigured') return 'operator-unconfigured'
  if (input.operatorTrust === 'not-trusted') return 'operator-not-trusted'
  if (input.operatorTrust === 'incompatible') return 'operator-incompatible'
  if (input.operatorTrust === 'identity-unreadable') return 'operator-identity-unreadable'
  if (input.operatorTrust === 'invalid') return 'operator-invalid'
  if (input.operatorTrust === 'unreachable') return 'operator-unreachable'
  if (input.hostRoadmapMcp === 'missing') return 'host-roadmap-missing'
  if (input.hostRoadmapMcp === 'wrong-scope') return 'host-roadmap-wrong-scope'
  // Missing conflicts ask nothing of the operator, so every state that does goes first.
  if (input.reading?.partial) return queueUndelivered(input) ? 'queue-undelivered' : 'conflicts-partial'
  if (input.status.mode === 'replica' && input.status.online === false) return 'replica-offline'
  if (queueUndelivered(input)) return 'queue-undelivered'
  return null
}

export interface ConflictReading {
  /** Lot conflicts of the project known here, each once however many lots it ties. */
  lots: number
  /** A conflict may be missing from the counts: a read failed, a value was unreadable or a bound cut a list. */
  partial: boolean
}

export interface KnownLotConflict {
  conflict_id: string
  /** Null for a conflict the lot list does not hold. */
  revision: number | null
}

export interface KnownLotConflicts {
  /** Each conflict once however many lots it ties, those of the lot list first. */
  entries: KnownLotConflict[]
  /** A lot conflict may be missing: a read failed, a value was unreadable or a bound cut a list. */
  partial: boolean
}

export function knownLotConflicts({ status, lot_list }: RoadmapSyncEvent): KnownLotConflicts {
  const offline = typeof status.lot_offline === 'object' ? status.lot_offline : null
  const revisions = new Map<string, number | null>()
  for (const { conflict_id, revision } of lot_list?.conflicts ?? []) revisions.set(conflict_id, revision)
  for (const { conflict_id } of offline?.conflicts ?? []) if (!revisions.has(conflict_id)) revisions.set(conflict_id, null)
  const unread = lot_list?.stale === true || status.lot_offline === 'unreadable' || status.lot_conflicts === 'unreadable'
  const cut = lot_list?.complete === false || (offline !== null && offline.conflicts_total > offline.conflicts.length)
  return { entries: [...revisions].map(([conflict_id, revision]) => ({ conflict_id, revision })), partial: unread || cut }
}

export function conflictReading(event: RoadmapSyncEvent): ConflictReading {
  const { entries, partial } = knownLotConflicts(event)
  return { lots: entries.length, partial: partial || event.conflicts_stale === true }
}

/** The rail badge of the Roadmap view: "+" when conflicts may be missing, "!" when none is known then. */
export function conflictBadge(cards: number, { lots, partial }: ConflictReading): string | null {
  const total = cards + lots
  if (total === 0) return partial ? '!' : null
  if (total > 99) return '99+'
  return partial ? `${total}+` : `${total}`
}

/** The quarantined lots with where each was seen, which a dismissal holds for; null while there is none. */
export function lotQuarantineKey({ lot_quarantine: told }: RoadmapSyncStatus): string | null {
  if (typeof told !== 'object') return null
  return `${told.total}:${told.lots.map((lot) => `${lot.lot_id}:${lot.source}`).join(',')}`
}

/** The one sentence of the quarantine: a lot taking no new work wins over a refused push, which suspends nothing. */
export function lotQuarantineText({ lot_quarantine: told }: RoadmapSyncStatus): { key: string; count: number } | null {
  if (typeof told !== 'object') return null
  const refused = told.lots.filter((lot) => lot.source === 'push-refused').length
  // A lot past the cut of the list is not known to take work, so it counts as stopped.
  const stopped = told.total - refused
  if (stopped > 0) return { key: 'banner.lotQuarantined', count: stopped }
  return { key: 'banner.lotPushRefused', count: refused }
}

/** Both lot fact counts as one value, which a dismissal holds for; null while both are zero. */
export function lotFactsKey(status: RoadmapSyncStatus): string | null {
  const blocked = status.lot_blocked_facts ?? 0
  const unreadable = status.lot_unreadable_facts ?? 0
  return blocked > 0 || unreadable > 0 ? `${blocked}:${unreadable}` : null
}

/** The one sentence of the lot fact state: an unreadable fact stops the sharing, so it wins. */
export function lotFactsText(status: RoadmapSyncStatus): { key: string; count: number } | null {
  if ((status.lot_unreadable_facts ?? 0) > 0) return { key: 'banner.lotFactsUnreadable', count: status.lot_unreadable_facts! }
  if ((status.lot_blocked_facts ?? 0) > 0) return { key: 'banner.lotFactsBlocked', count: status.lot_blocked_facts! }
  return null
}

// Pending alone is the normal state between two passes: only a failure says
// the order is not reaching the other machines.
function queueUndelivered(input: StatusBannerInput): boolean {
  const outbox = input.status.queue_outbox
  return !!outbox && outbox.pending > 0 && outbox.last_failure !== null
}

/**
 * The i18n key for the replica-offline banner (card 7974fb83): none of the
 * three reasons changes retry/backoff or federation dormancy, only which
 * sentence is true. 'stale_upstream' and 'refused' are not network outages --
 * naming them 'unreachable' sends the operator hunting for a problem that is
 * not there. Falls back to the original wording for 'transport', null, and
 * undefined (an older broker that has never sent the field) alike.
 */
export function replicaOfflineTextKey(reason: RoadmapSyncOfflineReason | null | undefined): string {
  if (reason === 'stale_upstream') return 'banner.replicaStale'
  if (reason === 'refused') return 'banner.replicaRefused'
  return 'banner.replicaOffline'
}
