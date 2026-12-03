// The Deck asks its OWN broker for its sync state and never addresses the upstream: pushing,
// pulling and relaying locks are the local broker's job.

import { resolveBrokerEndpoint } from './broker-client'
import { logInfo, logWarn, reportError } from './log'
import { computeDeckProjectKey, fetchRoadmapConflicts, fetchRoadmapSyncStatus, RoadmapRequestError } from './roadmap-service'
import type { RoadmapSyncConflict, RoadmapSyncEvent, RoadmapSyncStatus } from '../shared/types'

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

/** What one poll reads, over an endpoint resolved once. */
export interface RoadmapSyncRead {
  status: (signal: AbortSignal) => Promise<RoadmapSyncStatus>
  /** Card conflicts of the open project. */
  conflicts: (signal: AbortSignal) => Promise<RoadmapSyncConflict[]>
}

export interface RoadmapSyncPollDeps {
  open: () => RoadmapSyncRead
  broadcast: (channel: 'roadmap:sync', event: RoadmapSyncEvent) => void
  logInfo: (message: string) => void
  /** A failed read, for the log file alone. */
  traceFailure: (error: unknown) => void
  /** A failed read, for the log file and the journal. */
  reportFailure: (error: unknown) => void
}

export interface RoadmapSyncPoll {
  poll: () => Promise<void>
  /** Asks a broker parked as legacy once more: the one that came back may be another. */
  reprobe: () => void
}

/**
 * Signature of what the renderer would actually render. Conflicts carry the
 * upstream `content_rev` and the local `updated_at`, not just the id set: an
 * edit landing on an ALREADY conflicted card changes every line of the
 * resolution dialog while leaving the ids identical.
 */
function roadmapSyncSignature(status: RoadmapSyncStatus, conflicts: RoadmapSyncConflict[]): string {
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
  return `${health}#${rows}`
}

export function createRoadmapSyncPoll(deps: RoadmapSyncPollDeps): RoadmapSyncPoll {
  let mode: RoadmapSyncPollMode | null = null
  let probeDue = true
  let lastSignature = ''
  let errorReported = false
  let inFlight = false

  const poll = async (): Promise<void> => {
    // Two reads at once would share the state above, and the older answer could land last.
    if (inFlight) return
    // A legacy broker answers 404 for as long as its process runs: it waits for a reprobe.
    if (mode === 'legacy' && !probeDue) return
    inFlight = true
    try {
      const read = deps.open()
      const signal = AbortSignal.timeout(ROADMAP_SYNC_POLL_BOUND_MS)
      const status = await read.status(signal)
      mode = status.mode
      probeDue = false
      const conflicts = status.mode === 'replica' ? await read.conflicts(signal) : []
      const signature = roadmapSyncSignature(status, conflicts)
      if (signature !== lastSignature) {
        lastSignature = signature
        deps.broadcast('roadmap:sync', { status, conflicts })
      }
      errorReported = false
    } catch (e) {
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
        const inert: RoadmapSyncEvent = { status: { mode: 'local' }, conflicts: [] }
        const signature = roadmapSyncSignature(inert.status, inert.conflicts)
        if (signature !== lastSignature) {
          lastSignature = signature
          deps.broadcast('roadmap:sync', inert)
        }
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
    }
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
      return {
        status: (signal) => fetchRoadmapSyncStatus(endpoint, signal),
        conflicts: (signal) => fetchRoadmapConflicts(endpoint, computeDeckProjectKey(host.projectDir()), signal)
      }
    },
    broadcast: host.broadcast,
    logInfo: (message) => logInfo('roadmap', message),
    traceFailure: (error) => logWarn('roadmap', 'replication status poll failed; sync state and conflicts are stale', error),
    reportFailure: (error) => reportError('roadmap', 'replication status poll failed; sync state and conflicts are stale', error)
  })
}
