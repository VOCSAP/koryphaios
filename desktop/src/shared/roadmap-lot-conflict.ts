// Inputs are already validated and mutation branches already replayed.
import type { RoadmapItem } from './types'

export interface LotConflictSnapshot {
  name: string
  color: number | null
  closed_at: string | null
  created_by: string
  created_at: string
  members: readonly string[]
  waves: readonly (readonly string[])[]
  execution_refs: readonly string[]
}

export type LotConflictBase = { kind: 'new' } | { kind: 'known'; upstream_rev: number; snapshot: LotConflictSnapshot }

export interface LotConflictCurrent {
  lot_id: string
  upstream_rev: number
  queue_rev: number
  /** Null for a lot the principal holds no row of. */
  snapshot: LotConflictSnapshot | null
  purged: { closed_at: string } | null
}

export interface LotConflictBranchLot {
  lot_id: string
  /** The base this branch wrote over, which need not be the base of the conflict. */
  base: LotConflictBase | null
  /** What the branch makes of that base; null when it was not replayed. */
  proposed: LotConflictSnapshot | null
}

/** A place or join the branch made on the default queue, as the core writes it without its lot. */
export type LotConflictRankOp =
  | ({ op: 'place'; ids: string[] } & ({ before: string } | { after: string } | { at: 'start' | 'end' }))
  | { op: 'join'; ids: string[]; anchor: string }

export interface LotConflictBranchQueue {
  entering: string[]
  leaving: string[]
  /** In the order the branch made them; absent when it ranks nothing. */
  ranks?: LotConflictRankOp[]
}

export type LotConflictBranch =
  | {
      kind: 'mutation'
      replica_id: string
      mutation_id: string
      proposal:
        | 'replayed'
        | 'unknown_base'
        | 'invalid'
        | 'touches_default_queue'
        | 'default_queue_moved'
        | 'default_queue_omitted'
        | 'default_queue_ranked'
      lots: LotConflictBranchLot[]
      /** On a replayed mutation that touches the default queue. */
      queue?: LotConflictBranchQueue
    }
  /** One of the diverging copies of a fact; `origin_broker_id` is null for a copy the broker could not serve. */
  | { kind: 'fact'; fingerprint: string; origin_broker_id: string | null }

/** Where the principal holds a card the conflict cites and no current snapshot of its lots holds. */
export interface LotConflictCardPlace {
  card_id: string
  /** Null for a card in no lot. */
  lot_id: string | null
  queue: number | null
  terminal: boolean
}

/** The default queue of the principal at `rev`: one wave per rank, closed cards left out. */
export interface LotConflictDefaultQueue {
  rev: number
  waves: string[][]
}

export interface LotConflictInput {
  conflict_id: string
  project_key: string
  revision: number
  lot_ids: string[]
  card_ids: string[]
  reasons: string[]
  state: 'open' | 'merged' | 'resolved'
  merged_into: string | null
  resolution_id: string | null
  bases: { lot_id: string; base: LotConflictBase | null }[]
  branches: LotConflictBranch[]
  /** Stored bases and branches left out because their grammar refuses them. */
  unreadable: number
  /** One entry for each lot of the conflict. */
  current: LotConflictCurrent[]
  default_queue_rev: number
  /** Absent from a principal that does not serve it; a cited card it holds no row of is left out. */
  card_places?: LotConflictCardPlace[]
  /** Served when a mutation of the conflict touches the default queue; `rev` is `default_queue_rev`. */
  default_queue?: LotConflictDefaultQueue
  /** In place of `default_queue`, past the cards a queue delta may name. */
  default_queue_omitted?: 'queue_over_limit'
}

export interface LotConflictSend {
  card_id: string
  operation_id: string
  claimed: boolean
  settled: boolean
}

export type LotConflictExecutionState = 'running' | 'interrupted' | 'closed'
export type LotConflictInterruption = 'run-ended' | 'controller-gone' | 'controller-silent'
export type LotConflictFactKind = 'start' | 'send' | 'settle' | 'claim' | 'interrupt' | 'close'

export interface LotConflictExecution {
  lot_id: string
  execution_ref: string
  origin_broker_id: string
  relayed_by: string | null
  /** The controlling peer; null for an execution of another broker, which its origin alone names. */
  controller: string | null
  state: LotConflictExecutionState
  interrupt_reason: LotConflictInterruption | null
  sends_total: number
  sends: LotConflictSend[]
  /** `received_at` is null for a fact stored without a reception instant. */
  last_fact: { kind: LotConflictFactKind; seq: number; received_at: string | null }
}

export interface LotConflictEffects {
  facts_seq: number
  unreadable: number
  executions_total: number
  executions: LotConflictExecution[]
}

export type LotEffectsReading =
  /** The broker that served the detail tells no effects. */
  | { kind: 'unsupported' }
  | { kind: 'unreadable' }
  /** The broker leaves them out: the facts held of these lots pass a bound on what it serves. */
  | { kind: 'omitted' }
  | { kind: 'read'; effects: LotConflictEffects }

/**
 * What the facts a replica wrote and its principal has not confirmed tell, served in the shape of effects. Only what
 * waits is known from them: a false flag or 'running' says nothing, that fact may be at the principal already.
 */
export type LotOwnEffectsReading = Exclude<LotEffectsReading, { kind: 'unsupported' }>

export interface LotDifference {
  name: { from: string; to: string } | null
  color: { from: number | null; to: number | null } | null
  closed_at: { from: string | null; to: string | null } | null
  joined: string[]
  left: string[]
  waves_changed: boolean
}

/** 'unknown' is a side that cannot be compared, never an absence of difference. */
export type LotChange = LotDifference | 'new' | 'unknown'

export interface LotConflictLot {
  lot_id: string
  short_id: string
  name: string | null
  base: LotConflictBase | null
  principal: LotConflictSnapshot | null
  upstream_rev: number
  purged: { closed_at: string } | null
  since_base: LotChange
}

export type LotConflictBranchView =
  | (Omit<Extract<LotConflictBranch, { kind: 'mutation' }>, 'lots'> & { lots: (LotConflictBranchLot & { change: LotChange })[] })
  | Extract<LotConflictBranch, { kind: 'fact' }>

export type LotEffectsView =
  | { kind: 'unsupported' }
  | { kind: 'unreadable' }
  | { kind: 'omitted' }
  | {
      kind: 'read'
      facts_seq: number
      unreadable: number
      executions_total: number
      /** The broker cut a list: what is shown is not all there is. */
      truncated: boolean
      lots: { lot_id: string; executions: LotConflictExecution[] }[]
    }

export interface LotConflictModel {
  conflict_id: string
  revision: number
  state: LotConflictInput['state']
  reasons: string[]
  /** Two copies of one fact: such a conflict is settled without any change. */
  fact: boolean
  unreadable: number
  lots: LotConflictLot[]
  branches: LotConflictBranchView[]
  effects: LotEffectsView
}

const planText = (waves: LotConflictSnapshot['waves']): string =>
  JSON.stringify(waves.filter((wave) => wave.length > 0).map((wave) => [...new Set(wave)].sort()))

const changed = <T>(from: T, to: T): { from: T; to: T } | null => (from === to ? null : { from, to })

const without = (ids: readonly string[], held: readonly string[]): string[] => ids.filter((id) => !held.includes(id)).sort()

function lotChange(base: LotConflictBase | null, side: LotConflictSnapshot | null): LotChange {
  if (base === null || side === null) return 'unknown'
  if (base.kind === 'new') return 'new'
  const was = base.snapshot
  return {
    name: changed(was.name, side.name),
    color: changed(was.color, side.color),
    closed_at: changed(was.closed_at, side.closed_at),
    joined: without(side.members, was.members),
    left: without(was.members, side.members),
    waves_changed: planText(was.waves) !== planText(side.waves)
  }
}

export const lotSnapshotChange = (before: LotConflictSnapshot | null, after: LotConflictSnapshot): LotChange =>
  before === null ? 'new' : lotChange({ kind: 'known', upstream_rev: 0, snapshot: before }, after)

export const lotClosedOnPrincipal = (lot: Pick<LotConflictCurrent, 'snapshot' | 'purged'>): boolean =>
  lot.purged !== null || (lot.snapshot?.closed_at ?? null) !== null

/** Cards a composition takes out of a lot and puts in no other. */
export function releasedCards(
  writes: readonly { before: LotConflictSnapshot | null; after: LotConflictSnapshot }[],
  restored: readonly { members: readonly string[] }[]
): string[] {
  const held = new Set([...writes.flatMap((write) => write.after.members), ...restored.flatMap((lot) => lot.members)])
  const left = writes.flatMap((write) => write.before?.members ?? []).filter((id) => !held.has(id))
  return [...new Set(left)].sort()
}

export interface LotResolutionCard {
  lot_id: string | null
  terminal: boolean
  inactive: boolean
}

export const lotResolutionCards = (
  items: readonly Pick<RoadmapItem, 'id' | 'lot_id' | 'status' | 'inactive'>[]
): Map<string, LotResolutionCard> =>
  new Map(
    items.map((item) => [
      item.id,
      { lot_id: item.lot_id ?? null, terminal: item.status === 'done' || item.status === 'archived', inactive: item.inactive === true }
    ])
  )

/**
 * Reads a card where the resolution reads it; undefined for a card it cannot read.
 * Served places speak for the cards no snapshot of this conflict holds; they carry no `inactive`, read on the board alone.
 */
export function lotCardReader(
  input: Pick<LotConflictInput, 'current' | 'card_places'>,
  cards: ReadonlyMap<string, LotResolutionCard>
): (id: string) => LotResolutionCard | undefined {
  const holders = new Set(input.current.flatMap((lot) => lot.snapshot?.members ?? []))
  const places = input.card_places && new Map(input.card_places.map((place) => [place.card_id, place]))
  return (id) => {
    const card = cards.get(id)
    const place = places && !holders.has(id) ? places.get(id) : card
    if (!card || !place) return undefined
    return { lot_id: place.lot_id, terminal: place.terminal, inactive: card.inactive }
  }
}

/** A finished or inactive card is left out of what a resolution writes: the principal would refuse the whole resolution for it. */
export const lotCardStands = (card: LotResolutionCard | undefined): card is LotResolutionCard =>
  card !== undefined && !card.terminal && !card.inactive

export const rankAnchor = (rank: LotConflictRankOp): string | undefined =>
  rank.op === 'join' ? rank.anchor : 'before' in rank ? rank.before : 'after' in rank ? rank.after : undefined

/** The cards of a rank the resolution writes, or null when it leaves the whole rank out; reads the anchor only when a card stands. */
export function writtenRank(rank: LotConflictRankOp, read: (id: string) => LotResolutionCard | undefined): string[] | null {
  const ids = rank.ids.filter((id) => lotCardStands(read(id)))
  const anchor = rankAnchor(rank)
  return ids.length === 0 || (anchor !== undefined && !lotCardStands(read(anchor))) ? null : ids
}

export function effectsView(reading: LotEffectsReading): LotEffectsView {
  if (reading.kind !== 'read') return { kind: reading.kind }
  const { facts_seq, unreadable, executions_total, executions } = reading.effects
  const byLot = new Map<string, LotConflictExecution[]>()
  for (const execution of executions) {
    const own = byLot.get(execution.lot_id)
    if (own) own.push(execution)
    else byLot.set(execution.lot_id, [execution])
  }
  return {
    kind: 'read',
    facts_seq,
    unreadable,
    executions_total,
    truncated: executions.length < executions_total || executions.some((one) => one.sends.length < one.sends_total),
    lots: [...byLot].map(([lot_id, own]) => ({ lot_id, executions: own }))
  }
}

export function lotConflictModel(input: LotConflictInput, reading: LotEffectsReading): LotConflictModel {
  const branches = input.branches.map((branch): LotConflictBranchView =>
    branch.kind === 'fact'
      ? branch
      : { ...branch, lots: branch.lots.map((lot) => ({ ...lot, change: lotChange(lot.base, lot.proposed) })) }
  )
  const proposedName = (lot_id: string): string | undefined =>
    input.branches
      .flatMap((branch) => (branch.kind === 'mutation' ? branch.lots : []))
      .find((lot) => lot.lot_id === lot_id && lot.proposed !== null)?.proposed?.name
  const lots = input.current.map((now): LotConflictLot => {
    const base = input.bases.find((entry) => entry.lot_id === now.lot_id)?.base ?? null
    const baseName = base?.kind === 'known' ? base.snapshot.name : undefined
    return {
      lot_id: now.lot_id,
      short_id: now.lot_id.slice(0, 8),
      name: now.snapshot?.name ?? baseName ?? proposedName(now.lot_id) ?? null,
      base,
      principal: now.snapshot,
      upstream_rev: now.upstream_rev,
      purged: now.purged,
      since_base: lotChange(base, now.snapshot)
    }
  })
  return {
    conflict_id: input.conflict_id,
    revision: input.revision,
    state: input.state,
    reasons: input.reasons,
    fact: input.conflict_id.startsWith('fact:'),
    unreadable: input.unreadable,
    lots,
    branches,
    effects: effectsView(reading)
  }
}

export type LotAdoptRefusal =
  | 'conflict_not_open'
  | 'fact_conflict'
  | 'effects_unsupported'
  | 'effects_unreadable'
  | 'effects_omitted'
  | 'effects_truncated'
  | 'effects_unreadable_entries'
  | 'unreadable_entries'
  | 'branch_not_replayable'

export interface LotAdoptChoice {
  /** Index in the model's branches. */
  branch: number
  /** Empty when the branch may be adopted. */
  refused: LotAdoptRefusal[]
  /** Lots whose colour in this branch is not carried over: the principal's stays. */
  color_kept: string[]
  /** Lots closed on one side only, between the principal and this branch. */
  closure: string[]
  /** Lots the principal closed and this branch leaves open: adopting is refused for them. */
  stranded: string[]
  /** Lots a new lot answers: the stranded ones, and the purged ones the branch wrote. */
  transfers: string[]
}

export interface LotConflictChoices {
  /** Keeping the principal's plan takes nothing from the branches: only a settled conflict refuses it. */
  keep_refused: 'conflict_not_open' | null
  adopt: LotAdoptChoice[]
}

export function lotConflictChoices(model: LotConflictModel): LotConflictChoices {
  const open = model.state === 'open'
  const shared: LotAdoptRefusal[] = []
  if (!open) shared.push('conflict_not_open')
  if (model.fact) shared.push('fact_conflict')
  if (model.effects.kind === 'unsupported') shared.push('effects_unsupported')
  if (model.effects.kind === 'unreadable') shared.push('effects_unreadable')
  if (model.effects.kind === 'omitted') shared.push('effects_omitted')
  if (model.effects.kind === 'read' && model.effects.truncated) shared.push('effects_truncated')
  if (model.effects.kind === 'read' && model.effects.unreadable > 0) shared.push('effects_unreadable_entries')
  if (model.unreadable > 0) shared.push('unreadable_entries')

  const principals = new Map(model.lots.map((lot) => [lot.lot_id, lot]))
  const adopt = model.branches.map((branch, index): LotAdoptChoice => {
    const refused = [...shared]
    if (branch.kind === 'mutation' && branch.proposal !== 'replayed') refused.push('branch_not_replayable')
    const color_kept: string[] = []
    const closure: string[] = []
    const stranded: string[] = []
    const transfers: string[] = []
    for (const { lot_id, proposed } of branch.kind === 'mutation' ? branch.lots : []) {
      if (proposed === null) continue
      const held = principals.get(lot_id)
      const principal = held?.principal ?? null
      const purged = held?.purged ?? null
      const heldClosed = lotClosedOnPrincipal({ snapshot: principal, purged })
      const proposedClosed = proposed.closed_at !== null
      if (heldClosed !== proposedClosed) closure.push(lot_id)
      else if (!heldClosed && principal && principal.color !== proposed.color) color_kept.push(lot_id)
      if (heldClosed && !proposedClosed) stranded.push(lot_id)
      if (purged !== null || (heldClosed && !proposedClosed)) transfers.push(lot_id)
    }
    return { branch: index, refused, color_kept, closure, stranded, transfers }
  })
  return { keep_refused: open ? null : 'conflict_not_open', adopt }
}
