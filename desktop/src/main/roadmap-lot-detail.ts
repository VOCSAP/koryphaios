// The broker's answer on one lot conflict is untrusted: it is read with the core readers, all or nothing.
import { logWarn, reportError } from './log'
import { DEFAULT_ROADMAP_LOT_ID, ROADMAP_ID_REGEX, ROADMAP_LOT_AUTHOR_REGEX } from '../../../shared/roadmap-lot'
import {
  BROKER_ID_REGEX,
  QUEUE_MUTATION_ID_REGEX,
  canonicalLotBase,
  parseAutonomousDelta,
  pickLotConflictSummary,
  proposeLots,
  readLotCardPlacesPart,
  readLotDefaultQueuePart,
  readLotEffectsPart,
  type AutonomousDelta,
  type LotBase,
  type LotProposal,
  type LotSnapshot
} from '../../../shared/roadmap-lot-sync'
import type { RoadmapLotConflictDetail, RoadmapLotConflictEffects, RoadmapLotConflictSummary } from '../../../shared/types'
import type {
  LotConflictBase,
  LotConflictBranch,
  LotConflictBranchQueue,
  LotConflictCurrent,
  LotConflictEffects,
  LotConflictInput,
  LotConflictRankOp,
  LotConflictSnapshot,
  LotEffectsReading,
  LotOwnEffectsReading
} from '../shared/roadmap-lot-conflict'
import type { LotConflictDetailRead } from '../shared/types'

// The web project cannot compile the core types, so the Deck mirrors them: these fail once a field differs.
type SameShape<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Proven<T extends true> = T
type Flat<T> = T extends object ? { [K in keyof T]: Flat<T[K]> } : T
export type LotConflictMirrorsCore = [
  Proven<SameShape<LotConflictEffects, RoadmapLotConflictEffects>>,
  Proven<SameShape<LotConflictSnapshot, LotSnapshot>>,
  Proven<SameShape<Flat<LotConflictBase>, Flat<LotBase>>>,
  Proven<SameShape<Flat<LotConflictCurrent>, Flat<RoadmapLotConflictDetail['current'][number]>>>,
  Proven<SameShape<Pick<LotConflictInput, keyof RoadmapLotConflictSummary>, RoadmapLotConflictSummary>>,
  Proven<SameShape<Flat<Pick<LotConflictInput, 'card_places'>>, Flat<Pick<RoadmapLotConflictDetail, 'card_places'>>>>,
  Proven<
    SameShape<
      Flat<Pick<LotConflictInput, 'default_queue' | 'default_queue_omitted'>>,
      Flat<Pick<RoadmapLotConflictDetail, 'default_queue' | 'default_queue_omitted'>>
    >
  >
]

const FINGERPRINT = /^[0-9a-f]{64}$/

/** A conflict two copies of one fact opened is named `fact:` and the fact id. */
export const isLotConflictId = (value: unknown): value is string =>
  typeof value === 'string' && ROADMAP_ID_REGEX.test(value.replace(/^fact:/, ''))

const record = (value: unknown, where: string): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`${where} is not an object`)
  return value as Record<string, unknown>
}

const entries = (value: unknown, where: string): unknown[] => {
  if (!Array.isArray(value)) throw new TypeError(`${where} is not a list`)
  return value
}

const matching = (value: unknown, grammar: RegExp, where: string): string => {
  if (typeof value !== 'string' || !grammar.test(value)) throw new TypeError(`${where} is malformed`)
  return value
}

const count = (value: unknown, where: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new TypeError(`${where} is not a count`)
  return value
}

type ServedQueue = Pick<LotConflictInput, 'default_queue' | 'default_queue_omitted'>

type Replay =
  | LotProposal
  | { ok: false; code: 'touches_default_queue' | 'default_queue_moved' | 'default_queue_omitted' | 'default_queue_ranked' }

function replay(delta: AutonomousDelta, served: ServedQueue): Replay {
  if (delta.default_queue === null) return proposeLots(delta, null)
  if (served.default_queue_omitted !== undefined) return { ok: false, code: 'default_queue_omitted' }
  if (served.default_queue === undefined) return { ok: false, code: 'touches_default_queue' }
  if (delta.ops.some((op) => (op.op === 'clear' || op.op === 'remove') && op.lot_id === DEFAULT_ROADMAP_LOT_ID)) {
    return { ok: false, code: 'default_queue_ranked' }
  }
  const quoted = delta.default_queue.expected_queue_rev
  if (quoted === undefined) return proposeLots(delta, null)
  return quoted === served.default_queue.rev ? proposeLots(delta, served.default_queue.waves) : { ok: false, code: 'default_queue_moved' }
}

function branchQueue(delta: AutonomousDelta, proposal: Extract<LotProposal, { ok: true }>): LotConflictBranchQueue | undefined {
  if (delta.default_queue === null) return undefined
  const entering: string[] = []
  const leaving: string[] = []
  for (const [id, origin] of proposal.origins) {
    const now = proposal.membership.get(id)
    if (now === DEFAULT_ROADMAP_LOT_ID && origin !== DEFAULT_ROADMAP_LOT_ID) entering.push(id)
    if (origin === DEFAULT_ROADMAP_LOT_ID && now !== DEFAULT_ROADMAP_LOT_ID) leaving.push(id)
  }
  const ranks = delta.ops.flatMap((op): LotConflictRankOp[] => {
    if ((op.op !== 'place' && op.op !== 'join') || op.lot_id !== DEFAULT_ROADMAP_LOT_ID) return []
    const { lot_id: _, ...rank } = op
    return [rank]
  })
  return { entering: entering.sort(), leaving: leaving.sort(), ...(ranks.length > 0 ? { ranks } : {}) }
}

/** A served mutation replayed over its own bases; throws on one its own grammar refuses. */
function mutationBranch(raw: unknown, served: ServedQueue): Extract<LotConflictBranch, { kind: 'mutation' }> {
  const branch = record(raw, 'a branch')
  const mutation = record(branch.mutation, 'a mutation')
  const lots = [...entries(mutation.lots, 'mutation.lots')]
  if (mutation.default_queue !== null) {
    const rev = record(mutation.default_queue, 'default_queue').expected_queue_rev
    lots.push({ lot_id: DEFAULT_ROADMAP_LOT_ID, ...(rev === null ? {} : { expected_queue_rev: rev }) })
  }
  const parsed = parseAutonomousDelta(lots, mutation.meta, mutation.ops)
  if (!parsed.ok) throw new TypeError(parsed.error)
  const proposal = replay(parsed.delta, served)
  const queue = proposal.ok ? branchQueue(parsed.delta, proposal) : undefined
  return {
    kind: 'mutation',
    replica_id: matching(branch.replica_id, ROADMAP_LOT_AUTHOR_REGEX, 'replica_id'),
    mutation_id: matching(branch.mutation_id, QUEUE_MUTATION_ID_REGEX, 'mutation_id'),
    proposal: proposal.ok ? 'replayed' : proposal.code,
    lots: parsed.delta.lots.map(({ lot_id, base }) => ({ lot_id, base, proposed: proposal.ok ? proposal.lots.get(lot_id)! : null })),
    ...(queue ? { queue } : {})
  }
}

function factBranch(raw: unknown): Extract<LotConflictBranch, { kind: 'fact' }> {
  const branch = record(raw, 'a branch')
  return {
    kind: 'fact',
    fingerprint: matching(branch.fingerprint, FINGERPRINT, 'fingerprint'),
    origin_broker_id:
      branch.fact === null ? null : matching(record(branch.fact, 'a fact').origin_broker_id, BROKER_ID_REGEX, 'origin_broker_id')
  }
}

function currentLot(raw: unknown): LotConflictCurrent {
  const lot = record(raw, 'a lot')
  const upstream_rev = count(lot.upstream_rev, 'upstream_rev')
  const held = lot.snapshot === null ? null : canonicalLotBase({ kind: 'known', upstream_rev, snapshot: lot.snapshot })
  const closedAt = lot.purged === null ? null : record(lot.purged, 'purged').closed_at
  if (closedAt !== null && typeof closedAt !== 'string') throw new TypeError('purged is malformed')
  return {
    lot_id: matching(lot.lot_id, ROADMAP_ID_REGEX, 'lot_id'),
    upstream_rev,
    queue_rev: count(lot.queue_rev, 'queue_rev'),
    snapshot: held?.kind === 'known' ? held.snapshot : null,
    purged: closedAt === null ? null : { closed_at: closedAt }
  }
}

function detailInput(raw: unknown): LotConflictInput {
  const summary = pickLotConflictSummary(raw)
  const detail = record(raw, 'the detail')
  const fact = summary.conflict_id.startsWith('fact:')
  const bases = entries(detail.bases, 'bases').map((entry) => {
    const { lot_id, base } = record(entry, 'a base')
    return { lot_id: matching(lot_id, ROADMAP_ID_REGEX, 'lot_id'), base: canonicalLotBase(base) }
  })
  const served = readLotDefaultQueuePart(detail)
  const branches = entries(detail.branches, 'branches').map(
    (entry): LotConflictBranch => (fact ? factBranch(entry) : mutationBranch(entry, served))
  )
  const current = entries(detail.current, 'current').map(currentLot)
  const named = new Set(current.map((lot) => lot.lot_id))
  if (current.length !== summary.lot_ids.length || !summary.lot_ids.every((id) => named.has(id))) {
    throw new TypeError('current does not name exactly the lots of the conflict')
  }
  if (branches.some((branch) => branch.kind === 'mutation' && branch.lots.some((lot) => !named.has(lot.lot_id)))) {
    throw new TypeError('a branch touches a lot outside the conflict')
  }
  return {
    ...summary,
    bases,
    branches,
    unreadable: count(detail.unreadable, 'unreadable'),
    current,
    default_queue_rev: count(detail.default_queue_rev, 'default_queue_rev'),
    ...readLotCardPlacesPart(detail),
    ...served
  }
}

/** The effects alone may be unreadable: keeping the principal takes nothing from them. */
function effectsReading(
  part: { effects?: unknown; effects_omitted?: unknown },
  lotIds: readonly string[],
  unreadable: (cause: TypeError) => void
): LotEffectsReading {
  try {
    const { effects, effects_omitted } = readLotEffectsPart(part)
    if (effects_omitted !== undefined) return { kind: 'omitted' }
    if (effects === undefined) return { kind: 'unsupported' }
    if (effects.executions.some((execution) => !lotIds.includes(execution.lot_id))) {
      throw new TypeError('effects name a lot outside the conflict')
    }
    return { kind: 'read', effects }
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    unreadable(error)
    return { kind: 'unreadable' }
  }
}

function ownPart(detail: Record<string, unknown>, lotIds: readonly string[], conflictId: string): { own?: LotOwnEffectsReading } {
  const own = effectsReading({ effects: detail.own_effects, effects_omitted: detail.own_effects_omitted }, lotIds, (cause) =>
    reportError('roadmap', 'the unconfirmed facts of a lot conflict are unreadable', new Error(`conflict ${conflictId}`, { cause }))
  )
  return own.kind === 'unsupported' ? {} : { own }
}

export type LotConflictDetailAnswer = Extract<LotConflictDetailRead, { kind: 'read' | 'unavailable' }>

/** `unavailable` is a replica holding the summary alone; anything else not wholly understood throws. */
export function readLotConflictDetailAnswer(raw: unknown, projectKey: string, conflictId: string): LotConflictDetailAnswer {
  try {
    const answer = record(raw, 'the answer')
    const source = answer.lot_conflicts_source
    if (source === 'pulled') return { kind: 'unavailable' }
    if (source !== undefined && source !== 'upstream') throw new TypeError('the answer names an unknown source')
    const served = entries(answer.lot_conflicts, 'lot_conflicts')
    if (served.length !== 1) throw new TypeError('the answer does not hold one conflict')
    const input = detailInput(served[0])
    if (input.project_key !== projectKey || input.conflict_id !== conflictId) {
      throw new TypeError('the answer describes another conflict')
    }
    const held = record(served[0], 'the detail')
    return {
      kind: 'read',
      input,
      effects: effectsReading(held, input.lot_ids, (cause) =>
        reportError('roadmap', 'the effects of a lot conflict are unreadable', new Error(`conflict ${conflictId}`, { cause }))
      ),
      // A replica alone tells its own facts: served by the principal itself, they would be shown as written here.
      ...(source === 'upstream' ? ownPart(held, input.lot_ids, conflictId) : {}),
      broker_id: matching(answer.broker_id, BROKER_ID_REGEX, 'broker_id')
    }
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    // The reason may quote the broker, and a paired phone reads the journal and this error: the log file alone gets it.
    logWarn('roadmap', 'the detail of a lot conflict is not readable', { conflict_id: conflictId, reason: error.message })
    reportError('roadmap', 'the detail of a lot conflict is not readable, detail in the Deck log file')
    throw new Error(`the detail of lot conflict ${conflictId} is not readable`)
  }
}

/** The window names a conflict and nothing else: the project and the broker are main's. */
export function registerLotConflictChannel(
  regHandle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => void,
  read: (conflictId: string) => Promise<LotConflictDetailRead>
): void {
  regHandle('roadmapSync:lotConflict', (_e, conflictId) => {
    if (!isLotConflictId(conflictId)) throw new Error('roadmapSync:lotConflict requires a lot conflict id')
    return read(conflictId)
  })
}
