// Pure module, no electron/node-pty import, so bun test can exercise
// broadcastStop against a fake StopDeps.
// StopMode/StopOutcome/StopReport are mirrored by value in the renderer's
// AgentStopControls component: rename a field here only alongside that copy.

import type { DirectiveOutcome, ExitOutcome, ExitReport, InjectRefusal, SessionRuntime } from '@shared/types'
import { resolveDirectiveTargets } from './directive'

/**
 * pause: bare ESC, not idle-gated, but GATED on screen-state (card 120148eb)
 * -- its own contract is reversible, so it refuses ('refused-modal') rather
 * than risk quitting the CLI on a modal-showing tile.
 * hard: bare ESC, not idle-gated, NOT gated -- its contract is to end the
 * session by force, right now, so the same worst case is in-contract.
 * soft: idle-gated conversation-turn injection.
 */
export type StopMode = 'pause' | 'soft' | 'hard'

export const STOP_MODES: readonly StopMode[] = ['pause', 'soft', 'hard']

/**
 * Fail-closed, not a deny-list: only the literal 'hard' skips the interrupt
 * gate.
 * Every other value, including any future StopMode, maps to 'pause'.
 */
export function toInterruptMode(mode: StopMode): 'pause' | 'hard' {
  return mode === 'hard' ? 'hard' : 'pause'
}

export type InterruptResult = 'interrupted' | 'no-terminal'

export type StopRefusal = InjectRefusal

export type InjectOutcome = DirectiveOutcome

export interface StopOutcome {
  /** Tile id. Always present -- unlike peerId, which is null until the peer registers. */
  id: string
  peerId: string | null
  /**
   * 'error' is not produced by interrupt()/injectCommand() themselves (they
   * never throw) -- it is broadcastStop's own translation of a REJECTED
   * promise (Promise.allSettled 'rejected' branch), so one throwing tile
   * still gets a truthful entry instead of silently vanishing from the vector.
   */
  result: InterruptResult | InjectOutcome | 'error'
}

export interface StopReport {
  mode: StopMode
  outcomes: StopOutcome[]
  /**
   * Requested peerIds with no live, peer-resolved tile to stop -- malformed,
   * dormant, absent, or ambiguous (several live tiles share the id)
   * (resolveDirectiveTargets's `missing`, same meaning as executeDirective's).
   * Only ever non-empty when `peerIds` was passed: the peerIds-absent
   * ("everyone") path has nothing to report as missing. Omitted rather than
   * `[]` when there is nothing to show.
   */
  missing?: string[]
  /**
   * Absent/partial in 'soft' mode: a soft stop asks, it does not touch the
   * lock table. Built by the IPC layer (ipc.ts), not by broadcastStop --
   * lock-park/lock-release don't exist broker-side yet, so `error` carries
   * that failure instead of blocking the stop primitive itself.
   */
  locks: { parked?: number; released?: number; error?: string }
}

/** Injected dependencies: keeps this module free of electron/node-pty imports. */
export interface StopDeps {
  /**
   * Full SessionRuntime (not a narrowed {id, peerId} shape): the peerIds-present
   * path delegates to resolveDirectiveTargets, which needs `status` to exclude
   * exited tiles the same way executeDirective's live sessions already do.
   */
  list(): SessionRuntime[]
  /**
   * `mode` (card 120148eb) so the real implementation (SessionService.interrupt,
   * session-service.ts) can gate Pause on the same screen-state guard
   * injectCommand uses while leaving Hard unguarded -- see that method's own
   * doc for why. broadcastStop below always passes its own `mode` through
   * verbatim; there is no separate un-gated overload to fall back to.
   */
  interrupt(id: string, mode: StopMode): InterruptResult | StopRefusal
  injectCommand(id: string, command: string): Promise<InjectOutcome>
  journal(line: string): void
}

export interface StopDispatchResult {
  outcomes: StopOutcome[]
  missing: string[]
}

/** pause/hard touch the roadmap lock table (park/release); soft only asks. */
export function stopTouchesLocks(mode: StopMode): boolean {
  return mode === 'pause' || mode === 'hard'
}

/**
 * The peer_ids to lock-park/lock-release: derived from `outcomes` (what was
 * ACTUALLY dispatched to), never from a fresh service.list() -- a caller
 * re-deriving from the live tile set would park/release cards for tiles this
 * broadcast never touched (review round, correction 1/N4).
 */
export function lockTargets(outcomes: StopOutcome[]): string[] {
  return [...new Set(outcomes.map((o) => o.peerId).filter((p): p is string => p !== null))]
}

/**
 * Soft-stop injects a conversation turn rather than acting on the PTY directly,
 * unlike pause/hard.
 * Kept to a single line with no embedded newline for readability in the
 * terminal, not correctness.
 */
export const SOFT_STOP_MESSAGE =
  'Operator soft stop: finish the current turn, then stop. Do not start new work. ' +
  'Before stopping, release any roadmap card you hold (set it back to planned and clear your lock), ' +
  "and send your team-lead a one-line report of where you stopped."

/**
 * peerIds absent, present-and-empty, and present-and-non-empty are three
 * distinct cases: absent targets every live tile, present-and-empty is refused
 * rather than treated as "everyone", present-and-non-empty targets exactly
 * those peers.
 * Uses Promise.allSettled so one throwing or slow tile never blocks another's
 * outcome.
 */
export async function broadcastStop(
  mode: StopMode,
  deps: StopDeps,
  peerIds?: string[]
): Promise<StopDispatchResult> {
  if (peerIds !== undefined && peerIds.length === 0) {
    throw new Error(
      'broadcastStop: peerIds, when provided, must be non-empty -- omit it for "all tiles", never pass an empty array to mean that'
    )
  }
  const all = deps.list()
  let targets: Array<{ id: string; peerId: string | null }>
  let missing: string[]
  let ambiguous: string[] = []
  if (peerIds === undefined) {
    // The header button: every LIVE tile, peer-resolved or not -- a tile
    // whose peer hasn't registered yet is still a real process worth
    // stopping. Unlike the peerIds-present path below, matching is by tile
    // (not by peerId), so resolveDirectiveTargets (which requires a
    // peer-resolved session to ever match) doesn't apply here; exited tiles
    // are filtered the same way executeDirective's `live` set is (correction 3).
    targets = all.filter((s) => s.status !== 'exited')
    missing = []
  } else {
    // Delegates target resolution to resolveDirectiveTargets rather than a
    // hand-rolled filter.
    // That resolver assumes a real string[] and throws on a non-string element;
    // a non-string peerId here is filtered out and reported via `missing`
    // instead of crashing the call.
    const wellTyped: string[] = []
    const badType: string[] = []
    for (const p of peerIds) {
      if (typeof p === 'string') wellTyped.push(p)
      else badType.push(String(p))
    }
    const resolved = resolveDirectiveTargets(wellTyped, all)
    targets = resolved.matched
    missing = [...resolved.missing, ...badType]
    ambiguous = resolved.ambiguous
  }
  const settled = await Promise.allSettled(
    targets.map(async (t): Promise<StopOutcome> => {
      if (mode === 'soft') {
        const result = await deps.injectCommand(t.id, SOFT_STOP_MESSAGE)
        return { id: t.id, peerId: t.peerId, result }
      }
      const result = deps.interrupt(t.id, mode)
      return { id: t.id, peerId: t.peerId, result }
    })
  )
  const outcomes: StopOutcome[] = targets.map((t, i) => {
    // Iterate targets (not settled) so `t` never comes from an indexed
    // re-lookup of a same-length-by-construction array under
    // noUncheckedIndexedAccess -- the `r` guard below is the honest way to
    // keep the compiler's possibly-undefined check instead of asserting it away.
    const r = settled[i]
    if (r && r.status === 'fulfilled') {
      // Per-target journal line (review round, correction 7): matches
      // executeDirective's one-line-per-target template, so a soft stop
      // where most tiles time out still leaves an audit trail of which
      // agents actually complied, not just a final count.
      deps.journal(`stop ${mode} -> "${t.peerId ?? t.id}": ${r.value.result}`)
      return r.value
    }
    deps.journal(`stop ${mode} -> "${t.peerId ?? t.id}": error (${String(r ? r.reason : 'missing settle result')})`)
    return { id: t.id, peerId: t.peerId, result: 'error' }
  })
  if (missing.length > 0) {
    // Read resolveDirectiveTargets's own `ambiguous` field rather than
    // re-deriving it from `all`/`targets` -- re-filtering here would
    // duplicate the liveness predicate in a second place (review round).
    const ambigNote =
      ambiguous.length > 0 ? ` (${ambiguous.length} ambiguous, several live tiles share the id: ${ambiguous.join(', ')})` : ''
    deps.journal(`stop ${mode}: ${missing.length} target(s) not reachable: ${missing.join(', ')}${ambigNote}`)
  }
  deps.journal(`stop ${mode}: ${outcomes.length} target(s)`)
  return { outcomes, missing }
}

/**
 * Soft-stop's idle wait, kept separate from DIRECTIVE_IDLE_WAIT_MS on purpose:
 * tuning one must never detune the other, since a global stop is expected to
 * give up on an unresponsive tile much sooner than a routine /clear or
 * /compact would.
 */
export const STOP_IDLE_WAIT_MS = 15_000

export const EXIT_COMMAND = '/exit'

export const MAX_TILE_ID_LENGTH = 64

/** Ten names cover the tiles that close during one confirmation; the count still reports the rest. */
export const MISSING_JOURNAL_IDS = 10

export interface ExitDeps {
  list(): SessionRuntime[]
  /** A running Skills sequence holds its tile with no ceiling: a turn queued behind it would never settle. */
  sequenceActive(id: string): boolean
  /** Types `command` in the tile's own turn, refusing a draft, a modal or a tile that stays busy. */
  injectOnEmptyComposer(id: string, command: string): Promise<DirectiveOutcome>
  journal(line: string): void
}

/**
 * Types `/exit` into each listed live tile, in parallel across tiles. The ids
 * are the renderer's explicit list: an empty one is refused, never read as
 * "every tile".
 */
export async function broadcastExit(deps: ExitDeps, tileIds: unknown): Promise<ExitReport> {
  const refused = new Error(`agents:exit: tileIds must be a non-empty array of ids of 1 to ${MAX_TILE_ID_LENGTH} characters`)
  if (!Array.isArray(tileIds) || tileIds.length === 0) throw refused
  const ids: string[] = []
  // Indexed, not `every`: `every` skips the holes of a sparse array, which survives the IPC clone.
  for (let i = 0; i < tileIds.length; i++) {
    const id: unknown = tileIds[i]
    if (typeof id !== 'string' || id.length === 0 || id.length > MAX_TILE_ID_LENGTH) throw refused
    ids.push(id)
  }
  const live = new Map<string, SessionRuntime>()
  for (const s of deps.list()) {
    if (s.status !== 'exited' && !s.supervisor) live.set(s.id, s)
  }
  const targets: SessionRuntime[] = []
  const missing: string[] = []
  for (const id of new Set(ids)) {
    const tile = live.get(id)
    if (tile) targets.push(tile)
    else missing.push(id)
  }
  const settled = await Promise.allSettled(
    targets.map(
      async (t): Promise<ExitOutcome> =>
        t.claudeLaunch !== true
          ? 'not-claude'
          : deps.sequenceActive(t.id)
            ? 'sequence-active'
            : deps.injectOnEmptyComposer(t.id, EXIT_COMMAND)
    )
  )
  const outcomes = targets.map((t, i) => {
    const r = settled[i]
    if (r && r.status === 'fulfilled') {
      deps.journal(`exit -> "${t.name}": ${r.value === 'written' ? '/exit typed, the tile may still be up' : r.value}`)
      return { id: t.id, name: t.name, result: r.value }
    }
    deps.journal(`exit -> "${t.name}": error (${String(r ? r.reason : 'missing settle result')})`)
    return { id: t.id, name: t.name, result: 'error' as const }
  })
  if (missing.length > 0) {
    const named = missing.slice(0, MISSING_JOURNAL_IDS).join(', ')
    const more = missing.length > MISSING_JOURNAL_IDS ? ` +${missing.length - MISSING_JOURNAL_IDS} more` : ''
    deps.journal(`exit: ${missing.length} tile(s) not live: ${named}${more}`)
  }
  return { outcomes, missing }
}

export interface ExitService {
  list(): SessionRuntime[]
  sequenceActive(id: string): boolean
  injectOnEmptyComposer(id: string, command: string, idleWaitMs: number): Promise<DirectiveOutcome>
}

/** The agents:exit IPC handler; `arg` is the renderer's `{ tileIds }`. */
export function exitHandler(
  service: ExitService,
  journal: (line: string) => void
): (event: unknown, arg: unknown) => Promise<ExitReport> {
  return (_event, arg) =>
    broadcastExit(
      {
        list: () => service.list(),
        sequenceActive: (id) => service.sequenceActive(id),
        injectOnEmptyComposer: (id, command) => service.injectOnEmptyComposer(id, command, STOP_IDLE_WAIT_MS),
        journal
      },
      (arg as { tileIds?: unknown } | null | undefined)?.tileIds
    )
}
