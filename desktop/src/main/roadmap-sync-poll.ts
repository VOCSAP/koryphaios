// The Deck asks its OWN broker for its sync state and never addresses the upstream: pushing,
// pulling and relaying locks are the local broker's job.

import { hostname } from 'node:os'
import { revealFormatChars } from '../../../shared/text'
import { resolveBrokerEndpoint } from './broker-client'
import { logInfo, logWarn, reportError } from './log'
import {
  computeDeckProjectKey,
  fetchLotConflicts,
  fetchRoadmapConflicts,
  fetchRoadmapSyncStatus,
  isRedirectRefusal,
  RoadmapRequestError,
  type LotConflictList
} from './roadmap-service'
import type { RoadmapLotListState, RoadmapSyncConflict, RoadmapSyncEvent, RoadmapSyncStatus } from '../shared/types'

/**
 * The poll's own view of the broker, which is NOT only a protocol mode:
 * 'legacy' marks a broker whose /roadmap/sync/status route does not exist. It
 * never travels to the renderer -- what a legacy broker gets broadcast is the
 * inert `{ mode: 'local' }` status below.
 */
type RoadmapSyncPollMode = RoadmapSyncStatus['mode'] | 'legacy'

/** The inbox tick this poll rides. */
export const DECK_POLL_CADENCE_MS = 10_000

/**
 * One bound for every read of a poll: under the tick, so that a silent route costs no later read, and well
 * above the broker's wait on its database. A read left to the request's default deadline would hold the poll
 * for several ticks and journal that deadline on its own.
 */
export const ROADMAP_SYNC_POLL_BOUND_MS = DECK_POLL_CADENCE_MS - 1_000

/** How long a poll parked on a redirect waits before it asks for the status again unprompted. */
export const REDIRECT_REPROBE_MS = 5 * 60_000

/** The machine name as the window and a paired phone show it, on one line; undefined when the system gives none. */
export function hostLabel(raw: string): string | undefined {
  const shown = revealFormatChars(raw.trim()).replace(
    /[\n\t]/g,
    (char) => `<U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}>`
  )
  return shown.slice(0, 64) || undefined
}

/** What one poll reads, over an endpoint resolved once. */
export interface RoadmapSyncRead {
  /** Key of the open project, which the conflict reads and the lot status are scoped to. */
  project: () => string
  /** Without a project, the status tells no journal count. */
  status: (signal: AbortSignal, project?: string) => Promise<RoadmapSyncStatus>
  /** Card conflicts of a project. */
  conflicts: (project: string, signal: AbortSignal) => Promise<RoadmapSyncConflict[]>
  lotConflicts: (project: string, mode: RoadmapSyncStatus['mode'], signal: AbortSignal) => Promise<LotConflictList>
}

export interface RoadmapSyncPollDeps {
  open: () => RoadmapSyncRead
  broadcast: (channel: 'roadmap:sync', event: RoadmapSyncEvent) => void
  /** Names this machine in every event. */
  host: string | undefined
  logInfo: (message: string) => void
  /** A failed read, for the log file alone. */
  traceFailure: (error: unknown) => void
  /** A failed status read, for the log file and the journal. */
  reportFailure: (error: unknown) => void
  /** The same for the card conflicts of a replica, then for the lot conflicts. */
  reportCardsFailure: (error: unknown) => void
  reportLotFailure: (error: unknown) => void
  /** Monotonic milliseconds; the process clock when absent. */
  now?: () => number
}

/**
 * One read of a poll that may fail alone: it then answers what it last read of the same project, and says so.
 * One report per outage, re-armed by the next success.
 */
function isolatedRead<T>(report: (error: unknown) => void, redirected: () => void) {
  let last: { project: string; value: T } | null = null
  let failing = false
  return async (project: string, read: () => Promise<T>): Promise<{ value: T | null; stale: boolean }> => {
    try {
      const value = await read()
      last = { project, value }
      failing = false
      return { value, stale: false }
    } catch (error) {
      if (isRedirectRefusal(error)) redirected()
      if (!failing) {
        failing = true
        report(error)
      }
      return { value: last?.project === project ? last.value : null, stale: true }
    }
  }
}

/** The lot lists of a status cover every project: only the open one's entries leave this process. */
function ownLotStatus(status: RoadmapSyncStatus, project: () => string): RoadmapSyncStatus {
  const { lot_offline: offline, lot_quarantine: quarantine } = status
  if (typeof offline !== 'object' && typeof quarantine !== 'object') return status
  const key = project()
  const own = <T extends { project_key: string }>(list: T[], total: number): [T[], number] => {
    const kept = list.filter((entry) => entry.project_key === key)
    // Entries past the cut may be this project's, so they stay in the total.
    return [kept, kept.length + total - list.length]
  }
  const told = { ...status }
  if (typeof offline === 'object') {
    const [blocked, blocked_total] = own(offline.blocked, offline.blocked_total)
    const [conflicts, conflicts_total] = own(offline.conflicts, offline.conflicts_total)
    const [resolutions, resolutions_total] = own(offline.resolutions, offline.resolutions_total)
    told.lot_offline = {
      ...offline,
      blocked,
      blocked_total,
      conflicts,
      conflicts_total,
      resolutions,
      resolutions_total,
      ...(offline.unshared ? { unshared: offline.unshared.filter((entry) => entry.project_key === key) } : {})
    }
  }
  if (typeof quarantine === 'object') {
    const [lots, total] = own(quarantine.lots, quarantine.total)
    told.lot_quarantine = total > 0 ? { total, lots } : undefined
  }
  return told
}

export interface RoadmapSyncCurrent {
  /** The project read; null when the broker announced nothing about lots. */
  projectKey: string | null
  event: RoadmapSyncEvent
}

export interface RoadmapSyncPoll {
  poll: () => Promise<void>
  /** Asks a parked broker once more: the one that came back may be another. */
  reprobe: () => void
  /** What the last poll that answered told, broadcast or not; null before one. */
  current: () => RoadmapSyncCurrent | null
}

/** The state is broadcast on a change alone: a window or a client opened since reads it here. */
export function registerRoadmapSyncChannel(
  regHandle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => void,
  current: RoadmapSyncPoll['current']
): void {
  regHandle('roadmapSync:current', () => current()?.event ?? null)
}

/**
 * Signature of what the renderer would actually render. Conflicts carry the
 * upstream `content_rev` and the local `updated_at`, not just the id set: an
 * edit landing on an ALREADY conflicted card changes every line of the
 * resolution dialog while leaving the ids identical.
 */
function roadmapSyncSignature({ status, conflicts, conflicts_stale, lot_list }: RoadmapSyncEvent): string {
  const health = [
    status.mode,
    status.online,
    status.since,
    status.conflicts,
    status.pending_push,
    // Both refusal counters, because neither implies a new `last_error`: the
    // upstream can refuse the same card twice, or refuse a lock while the
    // latest message still names a content refusal, and the banner would then
    // keep showing a count nobody updated.
    status.refused,
    status.refused_locks,
    // The renderer toasts the DELTA of this counter, so a pass that only
    // replaced queue positions must still be broadcast: without it the
    // increment would be folded into whichever later change happened to move
    // another field, and announced as if it had just occurred.
    status.queue_replaced,
    status.lot_blocked_facts,
    status.lot_unreadable_facts,
    status.last_error
  ].join('|')
  const rows = conflicts
    .map((c) => `${c.local.id}:${c.remote.content_rev}:${c.local.updated_at}`)
    .join(',')
  const lots = JSON.stringify([status.lot_conflicts, status.lot_offline, status.lot_quarantine, conflicts_stale, lot_list])
  return `${health}#${rows}#${lots}`
}

export function createRoadmapSyncPoll(deps: RoadmapSyncPollDeps): RoadmapSyncPoll {
  let mode: RoadmapSyncPollMode | null = null
  let probeDue = true
  let lastSignature = ''
  let last: RoadmapSyncCurrent | null = null
  let errorReported = false
  let inFlight = false
  const now = deps.now ?? (() => performance.now())
  let redirectedAt: number | null = null
  let statusRedirected = false
  const park = (): void => {
    redirectedAt = now()
  }
  const unpark = (): void => {
    redirectedAt = null
    statusRedirected = false
  }
  const readCards = isolatedRead<RoadmapSyncConflict[]>(deps.reportCardsFailure, park)
  const readLots = isolatedRead<RoadmapLotListState>(deps.reportLotFailure, park)

  const cardConflicts = async (read: RoadmapSyncRead, signal: AbortSignal) => {
    const project = read.project()
    return readCards(project, () => read.conflicts(project, signal))
  }

  const lotConflicts = async (
    read: RoadmapSyncRead,
    mode: RoadmapSyncStatus['mode'],
    signal: AbortSignal
  ): Promise<RoadmapLotListState> => {
    const project = read.project()
    const { value, stale } = await readLots(project, async () => {
      const list = await read.lotConflicts(project, mode, signal)
      if (!list.supported) throw new Error('the broker announces lot conflicts and serves no list of them')
      return { conflicts: list.conflicts, complete: list.complete }
    })
    const known = value ?? { conflicts: [], complete: false }
    return stale ? { ...known, stale } : known
  }

  const emit = (read: RoadmapSyncEvent, projectKey: string | null): void => {
    const event = deps.host === undefined ? read : { ...read, host: deps.host }
    last = { projectKey, event }
    const signature = roadmapSyncSignature(event)
    if (signature === lastSignature) return
    lastSignature = signature
    deps.broadcast('roadmap:sync', event)
  }

  const poll = async (): Promise<void> => {
    // Two reads at once would share the state above, and the older answer could land last.
    if (inFlight) return
    // A redirect can be mended while the broker stays up, which no reprobe tells; a missing route cannot.
    if (!probeDue && (redirectedAt === null ? mode === 'legacy' : now() - redirectedAt < REDIRECT_REPROBE_MS)) return
    inFlight = true
    try {
      const read = deps.open()
      const signal = AbortSignal.timeout(ROADMAP_SYNC_POLL_BOUND_MS)
      // A replica alone holds a journal: naming the project to any other broker would only resolve it for nothing.
      const status = await read.status(signal, mode === 'replica' ? read.project() : undefined)
      mode = status.mode
      unpark()
      probeDue = false
      errorReported = false
      const announced = status.lot_conflicts !== undefined || status.lot_offline !== undefined
      // Side by side, so that a read that fails or hangs keeps nothing from the other.
      const [cards, lot_list] = await Promise.all([
        status.mode === 'replica' ? cardConflicts(read, signal) : null,
        announced ? lotConflicts(read, status.mode, signal) : null
      ])
      emit(
        {
          status: ownLotStatus(status, read.project),
          conflicts: cards?.value ?? [],
          ...(cards?.stale ? { conflicts_stale: true as const } : {}),
          ...(lot_list ? { lot_list } : {})
        },
        announced ? read.project() : null
      )
    } catch (e) {
      if (isRedirectRefusal(e)) {
        // Journalled whatever the mode: the broker answers, so no outage banner tells it.
        if (!statusRedirected) deps.reportFailure(e)
        statusRedirected = true
        park()
        probeDue = false
        emit({ status: { mode: 'local' }, conflicts: [] }, null)
        return
      }
      unpark()
      // A broker that does not serve the route is a VERSION gap, not an outage:
      // the mode is parked on the terminal 'legacy' and the poll stops until a
      // reprobe. One inert broadcast leaves the renderer with no badge, no
      // banner and no conflict list. A transport failure carries no status and
      // falls through to the outage branch below.
      if (e instanceof RoadmapRequestError && e.status === 404) {
        if (mode !== 'legacy') {
          deps.logInfo('broker has no /roadmap/sync/status route; replication polling stopped')
        }
        mode = 'legacy'
        probeDue = false
        errorReported = false
        emit({ status: { mode: 'local' }, conflicts: [] }, null)
        return
      }
      // One trace per outage, never one per tick: the health tracker owns the
      // broker-down banner, this only records that the replication state itself
      // went unreadable. Re-armed by the next success.
      if (!errorReported) {
        errorReported = true
        // Outside a replica there is no replication to lose: the journal would only repeat the outage.
        if (mode === null || mode === 'replica') deps.reportFailure(e)
        else deps.traceFailure(e)
      }
      probeDue = false
    } finally {
      inFlight = false
    }
  }

  return {
    poll,
    reprobe: () => {
      probeDue = true
    },
    current: () => last
  }
}

/** What the Deck main entry alone holds. */
export interface DeckRoadmapSyncHost {
  /** Read on every poll that asks for conflicts. */
  projectDir: () => string
  /** Sends a state event to the window and the companions. */
  broadcast: (channel: string, payload: unknown) => void
}

/** The poll over the Deck's own broker and log sinks. */
export function createDeckRoadmapSyncPoll(host: DeckRoadmapSyncHost): RoadmapSyncPoll {
  return createRoadmapSyncPoll({
    open: () => {
      const endpoint = resolveBrokerEndpoint()
      let key: string | null = null
      return {
        project: () => (key ??= computeDeckProjectKey(host.projectDir())),
        status: (signal, project) => fetchRoadmapSyncStatus(endpoint, signal, project),
        conflicts: (project, signal) => fetchRoadmapConflicts(endpoint, project, signal),
        lotConflicts: (project, mode, signal) => fetchLotConflicts(endpoint, project, mode, signal)
      }
    },
    broadcast: host.broadcast,
    host: hostLabel(hostname()),
    logInfo: (message) => logInfo('roadmap', message),
    traceFailure: (error) => logWarn('roadmap', 'replication status poll failed; sync state and conflicts are stale', error),
    reportFailure: (error) => reportError('roadmap', 'replication status poll failed; sync state and conflicts are stale', error),
    reportCardsFailure: (error) => reportError('roadmap', 'card conflict read failed; the card conflicts shown are stale', error),
    reportLotFailure: (error) => reportError('roadmap', 'lot conflict read failed; the lot conflicts shown are stale', error)
  })
}
