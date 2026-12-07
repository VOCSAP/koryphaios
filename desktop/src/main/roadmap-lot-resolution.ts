// Inputs are already validated and mutation branches already replayed; the broker judges the body again.
import { createHash } from 'node:crypto'
import { DEFAULT_ROADMAP_LOT_ID, isNamedRoadmapLot } from '../../../shared/roadmap-lot'
import {
  canonicalLotResolution,
  lotGestureDelta,
  lotPlanText,
  lotResolutionSizeRefusal,
  type LotGestureLot,
  type LotSnapshot
} from '../../../shared/roadmap-lot-sync'
import { lotQueueDeltaLots, parseLotQueueOps, type LotQueueDeltaOp } from '../../../shared/roadmap-queue-delta'
import type { RoadmapSyncLotResolveRequest } from '../../../shared/types'
import {
  lotClosedOnPrincipal,
  type LotAdoptRefusal,
  type LotConflictBranch,
  type LotConflictChoices,
  type LotConflictInput,
  type LotConflictModel
} from '../shared/roadmap-lot-conflict'

/** `new_lot` leaves a lot closed on the principal as it is and moves the branch's open work out of it. */
export type LotResolutionChoice = { kind: 'keep' } | { kind: 'adopt'; branch: number } | { kind: 'new_lot'; branch: number }

export interface LotResolutionCard {
  lot_id: string | null
  terminal: boolean
  inactive: boolean
}

export interface LotResolutionRequest {
  input: LotConflictInput
  model: LotConflictModel
  choices: LotConflictChoices
  choice: LotResolutionChoice
  cards: ReadonlyMap<string, LotResolutionCard>
  broker_id: string
  /** What the operator was shown: nothing is composed once the conflict or its facts moved. */
  seen: { revision: number; facts_seq: number | null }
}

export type LotResolutionRefusal =
  | { code: 'refused_by_choices'; reasons: LotAdoptRefusal[] }
  | { code: 'read_moved' | 'nothing_closed' | 'too_large' }
  | { code: 'principal_closed'; lot_ids: string[] }
  /** `card_elsewhere`: held by a lot the resolution may not take a card from. */
  | { code: 'card_elsewhere' | 'card_unknown'; card_ids: string[] }

export interface LotResolutionWrite {
  lot_id: string
  before: LotSnapshot | null
  after: LotSnapshot
}

export type LotResolutionComposition =
  | {
      ok: true
      body: RoadmapSyncLotResolveRequest
      /** What each lot the body changes becomes, to be read before signing. */
      writes: LotResolutionWrite[]
      /** Purged lots the body brings back closed, with the cards put back in them. */
      restored: { lot_id: string; members: string[] }[]
    }
  | { ok: false; refusal: LotResolutionRefusal }

type MutationBranch = Extract<LotConflictBranch, { kind: 'mutation' }>

/** One lot as the resolution leaves it; `takes` when its cards come from the branch. */
interface Target {
  after: LotSnapshot
  takes: boolean
}

const refuse = (refusal: LotResolutionRefusal): LotResolutionComposition => ({ ok: false, refusal })

const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex')

/** The same decision always names the same new lot. */
function derivedLotId(parts: readonly (string | number)[]): string {
  const hex = hashOf(JSON.stringify(parts))
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-')
}

function signed(
  { input, broker_id }: LotResolutionRequest,
  meta: ReturnType<typeof lotGestureDelta>['meta'],
  ops: LotQueueDeltaOp[],
  restored: { lot_id: string; members: string[] }[],
  writes: LotResolutionWrite[]
): LotResolutionComposition {
  const parsed = parseLotQueueOps(ops)
  if (lotResolutionSizeRefusal({ meta, ops, restore: restored }) || (!parsed.ok && parsed.code === 'too_large')) {
    return refuse({ code: 'too_large' })
  }
  const lots = input.current.map((lot) => ({ lot_id: lot.lot_id, expected_upstream_rev: lot.upstream_rev }))
  if (lotQueueDeltaLots(ops).includes(DEFAULT_ROADMAP_LOT_ID)) {
    lots.push({ lot_id: DEFAULT_ROADMAP_LOT_ID, expected_upstream_rev: input.default_queue_rev })
  }
  const { project_key, conflict_id, revision } = input
  const resolution = { lots, ...(restored.length > 0 ? { restore: restored } : {}), meta, ops }
  const canonical = canonicalLotResolution({ project_key, conflict_id, revision, resolution })
  return {
    ok: true,
    body: {
      target: 'lot_conflict',
      route: '/roadmap/sync/resolve',
      broker_id,
      project_key,
      conflict_id,
      revision,
      // Derived from the content: a replica refuses for good one id under two contents.
      resolution_id: hashOf(canonical),
      resolution,
      by: 'deck'
    },
    writes,
    restored
  }
}

export function composeLotResolution(request: LotResolutionRequest): LotResolutionComposition {
  const { input, model, choices, choice, cards, seen } = request
  const reasons: LotAdoptRefusal[] =
    choice.kind === 'keep' ? (choices.keep_refused ? [choices.keep_refused] : []) : choices.adopt[choice.branch]!.refused
  if (reasons.length > 0) return refuse({ code: 'refused_by_choices', reasons })
  const factsSeq = model.effects.kind === 'read' ? model.effects.facts_seq : null
  if (seen.revision !== input.revision || seen.facts_seq !== factsSeq) return refuse({ code: 'read_moved' })
  if (choice.kind === 'keep') return signed(request, [], [], [], [])

  const branch = input.branches[choice.branch] as MutationBranch
  const standing = new Map(input.current.map((lot) => [lot.lot_id, lot]))
  const touched = branch.lots.map((lot) => ({ ...lot, proposed: lot.proposed!, now: standing.get(lot.lot_id)! }))
  const offer = choices.adopt[choice.branch]!
  if (choice.kind === 'adopt' && offer.stranded.length > 0) return refuse({ code: 'principal_closed', lot_ids: offer.stranded })
  const transfers = choice.kind === 'new_lot' ? touched.filter((lot) => offer.transfers.includes(lot.lot_id)) : []
  if (choice.kind === 'new_lot' && transfers.length === 0) return refuse({ code: 'nothing_closed' })

  const holders = new Map(input.current.flatMap((lot) => (lot.snapshot?.members ?? []).map((id) => [id, lot] as const)))
  const places = input.card_places && new Map(input.card_places.map((place) => [place.card_id, place]))
  const unknown = new Set<string>()
  // Served places speak for the cards no snapshot of this conflict holds; they carry no `inactive`, read here alone.
  const known = (id: string): LotResolutionCard | undefined => {
    const card = cards.get(id)
    const place = places && !holders.has(id) ? places.get(id) : card
    if (!card || !place) {
      unknown.add(id)
      return undefined
    }
    return { lot_id: place.lot_id, terminal: place.terminal, inactive: card.inactive }
  }
  const waved = (waves: LotSnapshot['waves']): string[][] =>
    waves
      .map((wave) =>
        wave.filter((id) => {
          const card = known(id)
          return card !== undefined && !card.terminal && !card.inactive
        })
      )
      .filter((wave) => wave.length > 0)
  // A replica keeps its own places for a lot a conflict holds, so without served places the principal's snapshots alone say who is in one.
  const beyondConflict = (lot: string | null): string | null => (lot !== null && standing.has(lot) ? null : lot)
  const holder = (id: string): string | null => {
    const snapshotted = holders.get(id)?.lot_id
    if (snapshotted !== undefined) return snapshotted
    const lot = known(id)?.lot_id ?? null
    return places ? lot : beyondConflict(lot)
  }

  const targets = new Map<string, Target>()
  for (const { lot_id, base, proposed, now } of touched) {
    if (lotClosedOnPrincipal(now)) continue
    const held = now.snapshot
    if (held === null) {
      targets.set(lot_id, { after: { ...proposed, waves: waved(proposed.waves) }, takes: true })
      continue
    }
    // Each unit the branch changed from its own base replaces the principal's; the colour stays.
    const was = base?.kind === 'known' ? base.snapshot : null
    const replanned = was === null || lotPlanText(was) !== lotPlanText(proposed)
    const closes = proposed.closed_at !== null
    const members = replanned ? proposed.members : held.members
    const waves = replanned ? waved(proposed.waves) : held.waves
    targets.set(lot_id, {
      after: {
        ...held,
        name: was?.name === proposed.name ? held.name : proposed.name,
        color: closes ? null : held.color,
        closed_at: proposed.closed_at,
        members: closes ? members.filter((id) => known(id)?.terminal === true) : members,
        waves: closes ? [] : waves
      },
      takes: replanned
    })
  }

  const restored: { lot_id: string; members: string[] }[] = []
  for (const { lot_id, base, proposed, now } of transfers) {
    const common = input.bases.find((entry) => entry.lot_id === lot_id)?.base
    if (now.purged !== null && common?.kind === 'known') {
      restored.push({ lot_id, members: proposed.members.filter((id) => known(id)?.terminal === true && (holder(id) ?? lot_id) === lot_id) })
    }
    const work = proposed.members.filter((id) => known(id)?.terminal === false)
    if (work.length === 0) continue
    targets.set(derivedLotId([input.project_key, input.conflict_id, input.revision, lot_id]), {
      after: {
        name: proposed.name,
        color: proposed.color ?? (base?.kind === 'known' ? base.snapshot.color : null),
        closed_at: null,
        created_by: proposed.created_by,
        created_at: proposed.created_at,
        members: work,
        waves: waved(proposed.waves),
        execution_refs: []
      },
      takes: true
    })
  }

  const taken = new Map([...targets].flatMap(([lot, target]) => (target.takes ? target.after.members.map((id) => [id, lot] as const) : [])))
  const without = (lot: string, snapshot: LotSnapshot): LotSnapshot => {
    const stays = (id: string): boolean => (taken.get(id) ?? lot) === lot
    if (snapshot.members.every(stays)) return snapshot
    return {
      ...snapshot,
      members: snapshot.members.filter(stays),
      waves: snapshot.waves.map((wave) => wave.filter(stays)).filter((wave) => wave.length > 0)
    }
  }
  const lots: LotGestureLot[] = []
  for (const now of input.current) {
    if (lotClosedOnPrincipal(now)) continue
    const after = targets.get(now.lot_id)?.after ?? now.snapshot
    if (after) lots.push({ lot_id: now.lot_id, before: now.snapshot, after: without(now.lot_id, after) })
  }
  for (const [lot_id, target] of targets) {
    if (!standing.has(lot_id)) lots.push({ lot_id, before: null, after: target.after })
  }

  const elsewhere = new Set<string>()
  const outside = new Map<string, { from: string | null; to: string | null }>()
  for (const { lot_id, before, after } of lots) {
    for (const id of after.members) {
      if (before?.members.includes(id)) continue
      const source = holders.get(id)
      if (source && !lotClosedOnPrincipal(source)) continue
      const from = holder(id)
      if (from === lot_id) continue
      if (source || (from !== null && isNamedRoadmapLot(from))) elsewhere.add(id)
      else if (from !== null) outside.set(id, { from, to: lot_id })
    }
  }
  for (const id of branch.queue?.entering ?? []) {
    const now = holder(id)
    if (now !== null && now !== DEFAULT_ROADMAP_LOT_ID && !lots.some((lot) => lot.lot_id === now)) elsewhere.add(id)
    else outside.set(id, { from: now, to: DEFAULT_ROADMAP_LOT_ID })
  }
  // A rank naming a finished or inactive card is dropped, as `waved` drops them; the principal would refuse the whole resolution for it.
  const entering = new Set(branch.queue?.entering ?? [])
  const rankable = (id: string): boolean => {
    const card = known(id)
    return card !== undefined && !card.terminal && !card.inactive
  }
  const ranks: LotQueueDeltaOp[] = []
  for (const rank of choice.kind === 'adopt' ? branch.queue?.ranks ?? [] : []) {
    const anchor = rank.op === 'join' ? rank.anchor : 'before' in rank ? rank.before : 'after' in rank ? rank.after : undefined
    const ids = rank.ids.filter(rankable)
    if (ids.length === 0 || (anchor !== undefined && !rankable(anchor))) continue
    for (const id of anchor === undefined ? ids : [...ids, anchor]) {
      if (!entering.has(id) && holder(id) !== DEFAULT_ROADMAP_LOT_ID) elsewhere.add(id)
    }
    ranks.push({ ...rank, ids, lot_id: DEFAULT_ROADMAP_LOT_ID })
  }
  if (unknown.size > 0) return refuse({ code: 'card_unknown', card_ids: [...unknown].sort() })
  if (elsewhere.size > 0) return refuse({ code: 'card_elsewhere', card_ids: [...elsewhere].sort() })

  const { meta, ops: moves } = lotGestureDelta(lots, outside)
  // A rank on a card entering the queue comes after the move that brings it in.
  const ops = [...moves, ...ranks]
  const changed = new Set([...lotQueueDeltaLots(ops), ...meta.map((change) => change.lot_id)])
  return signed(
    request,
    meta,
    ops,
    restored,
    lots.filter((lot) => changed.has(lot.lot_id))
  )
}
