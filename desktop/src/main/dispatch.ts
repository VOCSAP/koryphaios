// Queue → team-lead dispatch (PLAN C15): pure helpers for the operator's
// ordered "send to the lead next" queue on roadmap items. The wiring (broker
// reads, targeted announce, auto-dispatch watcher) lives in index.ts.
//
// SECURITY (C8 rule): the dispatch message is a CODE CONSTANT — never an
// operator/repo template.
//
// No electron imports so it is unit-testable under `bun test`.

import type {
  AssignResult,
  DirectiveDispatch,
  DispatchedWaveMember,
  DispatchResult,
  RoadmapItem,
  StopResult
} from '../shared/types'
import type { GuardedWriteResult } from './roadmap-guarded-write'
// Dispatch-request shapes come from the REPO-ROOT shared/types.ts, the broker's
// own file: main-side only (no renderer/preload consumer), and
// desktop/tsconfig.node.json already carries the root file in its program.
// Type-only, so the repo-root bun harness never resolves it at runtime.
import type {
  AtomicDispatchCapability,
  AtomicDispatchDelivery,
  AtomicDispatchIntent,
  AtomicDispatchLot,
  AtomicDispatchMember,
  AtomicDispatchRefusal,
  DispatchedCard,
  DispatchRequest,
  DispatchRequestOutcome
} from '../../../shared/types'
import {
  DEFAULT_ROADMAP_LOT_ID,
  isNamedRoadmapLot,
  type RoadmapLotExecutionStateResponse,
  type RoadmapLotOpenSend
} from '../../../shared/roadmap-lot'
import { randomUUID } from 'node:crypto'
import { overlayLotQueue, queuedItems, resolveDependency, wavesOf } from '../shared/workflow'
import {
  composeAssignText,
  composeDispatchText,
  composeMultiDispatchText
} from '../../../shared/roadmap-dispatch-message'
import {
  ATOMIC_OPERATION_MARGIN_MS,
  fetchAtomicDispatchCapability,
  fetchDispatchRequests,
  resolveDispatchRequest,
  type BrokerEndpoint,
  type WindowSigner
} from './broker-client'
import { fetchLotExecutionState, isRedirectRefusal, listRoadmap, listRoadmapLots, postAtomicDispatch } from './roadmap-service'
import { dispatchedTargetsTail } from './directive-journal'
import { directiveKeys, isDirectiveCommand } from './directive'

// Re-exported so callers keep importing from './dispatch' while the queue
// order and the dependency rule are each derived in one place, the one the
// lane renders from.
export { queuedItems }

/** The next item to dispatch (lowest queue position), or null. */
export function firstQueued(items: RoadmapItem[]): RoadmapItem | null {
  return queuedItems(items)[0] ?? null
}

/** The position a newly queued item should take (max + 1). */
export function nextQueuePosition(items: RoadmapItem[]): number {
  return items.reduce((max, i) => (i.queue !== null && i.queue > max ? i.queue : max), 0) + 1
}

export { resolveDependency }

/** Why the automatic dispatch must not advance the queue this tick. */
export type AutoDispatchHold =
  | { kind: 'in-flight' }
  | { kind: 'empty' }
  | { kind: 'dependency'; head: RoadmapItem; unknown: string[]; pending: RoadmapItem[] }

/**
 * Gates only the automatic dispatch timer; the operator's manual "send first"
 * button calls dispatchNext() directly and stays unguarded on purpose.
 * `items` must include archived cards: a dependency that resolves to nothing
 * holds the queue, because the broker never deletes a card and an unresolved
 * entry is a mistyped or foreign id, not a finished prerequisite.
 * Second parameter is `{ size: number }` rather than a concrete collection type
 * because only the count of in-flight ids matters here.
 */
export function autoDispatchHold(items: RoadmapItem[], dispatchedIds: { size: number }): AutoDispatchHold | null {
  if (dispatchedIds.size > 0) return { kind: 'in-flight' }
  const head = firstQueued(items)
  if (!head) return { kind: 'empty' }
  const unknown: string[] = []
  const pending: RoadmapItem[] = []
  for (const depId of head.depends_on) {
    const dep = resolveDependency(items, depId)
    if (!dep) unknown.push(depId)
    else if (dep.status !== 'done' && dep.status !== 'archived') pending.push(dep)
  }
  return unknown.length > 0 || pending.length > 0 ? { kind: 'dependency', head, unknown, pending } : null
}

const DEFAULT_QUEUE_OVERRIDE = 'use "send first to team-lead" to override'

/** The journal reason for a queue held by the head's dependencies. */
export function dependencyHoldReason(
  hold: Extract<AutoDispatchHold, { kind: 'dependency' }>,
  override: string = DEFAULT_QUEUE_OVERRIDE
): string {
  const parts: string[] = []
  if (hold.unknown.length > 0) {
    parts.push(`depends on an id that matches no card: ${hold.unknown.join(', ')}; fix the card's depends_on`)
  }
  if (hold.pending.length > 0) {
    parts.push(`waiting on unfinished dependencies: ${hold.pending.map((i) => `"${i.title}"`).join(', ')}`)
  }
  return `next queued item "${hold.head.title}" ${parts.join('; ')} (${override})`
}

export function canAutoDispatchNext(items: RoadmapItem[], dispatchedIds: { size: number }): boolean {
  return autoDispatchHold(items, dispatchedIds) === null
}

export { composeDispatchText, composeMultiDispatchText, composeAssignText }

/**
 * Partitions a head wave (roadmap card 5852c074) into directive cards and
 * normal (announceable) items. Directive members execute immediately and are
 * NEVER announced (CT3 contract, preserved for the multi-item wave exactly as
 * it was for the single-item queue); the caller drives that side effect in
 * index.ts (Electron-coupled: executeDirective injects into live terminals),
 * this function only decides the split. Order within each bucket is
 * preserved from the input wave.
 */
export function splitWave(wave: RoadmapItem[]): { directives: RoadmapItem[]; normal: RoadmapItem[] } {
  const directives: RoadmapItem[] = []
  const normal: RoadmapItem[] = []
  for (const item of wave) {
    ;(item.kind === 'directive' ? directives : normal).push(item)
  }
  return { directives, normal }
}

/** Network calls injected into dispatchNormalWave, so it stays unit-testable. */
export interface DispatchWaveDeps {
  announce: (text: string) => Promise<number>
  /** 'skipped': the card closed since it was read; it is neither dispatched nor failed. */
  upsert: (item: RoadmapItem) => Promise<void | 'skipped'>
  warn: (line: string) => void
}

/**
 * Per-member atomicity: a member whose upsert throws is reported in `failed`
 * and excluded from `dispatched`, while sibling members that succeeded are
 * still included.
 * N=1 returns the single-item shape ({sent:true, title}) so existing consumers
 * stay behavior-identical; N>1 additionally carries count/titles.
 * If every member's upsert throws, the wave reports {sent:false,
 * reason:'error'} even though the announce already reached the lead.
 * A skipped member is warned about and listed in `result.skipped`; a wave
 * with only skipped members is still {sent:true}, the announce having been
 * delivered.
 */
export async function dispatchNormalWave(
  normal: RoadmapItem[],
  deps: DispatchWaveDeps
): Promise<{
  result: DispatchResult
  dispatched: RoadmapItem[]
  failed: { item: RoadmapItem; error: unknown }[]
  skipped: RoadmapItem[]
}> {
  if (normal.length === 0) {
    return { result: { sent: false, reason: 'empty-queue' }, dispatched: [], failed: [], skipped: [] }
  }
  const sent = await deps.announce(composeMultiDispatchText(normal))
  if (sent === 0) return { result: { sent: false, reason: 'no-lead' }, dispatched: [], failed: [], skipped: [] }
  const dispatched: RoadmapItem[] = []
  const failed: { item: RoadmapItem; error: unknown }[] = []
  const skipped: RoadmapItem[] = []
  for (const item of normal) {
    try {
      if ((await deps.upsert(item)) === 'skipped') {
        skipped.push(item)
        deps.warn(
          `wave member "${item.title}" was announced to the lead but its card closed before it was unqueued: the lead holds an order for a closed card`
        )
      } else dispatched.push(item)
    } catch (error) {
      failed.push({ item, error })
    }
  }
  const withSkipped = (r: DispatchResult): DispatchResult =>
    skipped.length === 0
      ? r
      : { ...r, skipped: skipped.map((i): DispatchedWaveMember => ({ id: i.id, title: i.title, kind: i.kind })) }
  if (dispatched.length === 0) {
    const result: DispatchResult = failed.length === 0 ? { sent: true } : { sent: false, reason: 'error' }
    return { result: withSkipped(result), dispatched, failed, skipped }
  }
  const result: DispatchResult =
    dispatched.length === 1
      ? { sent: true, title: dispatched[0]!.title }
      : { sent: true, count: dispatched.length, titles: dispatched.map((i) => i.title) }
  return { result: withSkipped(result), dispatched, failed, skipped }
}

/**
 * True when the wave left at least one tracked member: a wave whose members
 * were all skipped is sent but tracks nothing, so the barrier must not treat it
 * as in flight.
 */
export function dispatchTracked(result: DispatchResult): boolean {
  return result.sent && (result.dispatched?.length ?? 0) > 0
}

const OPERATION_LIFETIME_MS = 300_000

export interface AtomicPort {
  capability: AtomicDispatchCapability
  projectKey: string
  groupId: string
  /** This window's live run for the group, signed with a send of a named lot; null: none can be sent. */
  runRef: string | null
  /** A fresh id per attempt; only an unknown answer is settled under the id it was sent with. */
  newOperationId: () => string
  /** Signs and posts. A lost or unreadable answer is `unknown`, never a throw. */
  post: (action: 'execute' | 'resolve', intent: AtomicDispatchIntent) => Promise<AtomicDispatchDelivery>
}

export function atomicOperationId(nowMs: number, uuid: string, capability: AtomicDispatchCapability): string {
  const lifetime = Math.min(OPERATION_LIFETIME_MS, capability.max_operation_ms - ATOMIC_OPERATION_MARGIN_MS)
  return `${nowMs + lifetime}:${uuid}`
}

export interface AtomicPortHost {
  endpoint: BrokerEndpoint
  capability: AtomicDispatchCapability
  projectKey: string
  groupId: string
  groupSecretHash: string | null
  /** The run the window has published, with the group it was published for. */
  run: { runRef: string; groupId: string } | null
}

/** A run published for another group would bind a lot to a window that does not lead this one. */
export function windowRunRef(run: AtomicPortHost['run'], groupId: string): string | null {
  return run && run.groupId === groupId ? run.runRef : null
}

/**
 * Signs as this window for the group it works in at the time of signing: a run
 * published for another group proves nothing about the window leading this one.
 */
export function windowSigner(host: {
  run: () => AtomicPortHost['run']
  groupId: () => string
  sign: WindowSigner
}): WindowSigner {
  return (payload, gate) => (windowRunRef(host.run(), host.groupId()) === null ? null : host.sign(payload, gate))
}

export function brokerAtomicPort(host: AtomicPortHost): AtomicPort {
  const { endpoint, capability, projectKey, groupId, groupSecretHash, run } = host
  const runRef = windowRunRef(run, groupId)
  return {
    capability,
    projectKey,
    groupId,
    runRef,
    newOperationId: () => atomicOperationId(Date.now(), randomUUID(), capability),
    post: (action, intent) => postAtomicDispatch(endpoint, { action, intent, groupSecretHash, runRef })
  }
}

const toMember = (item: RoadmapItem): DispatchedWaveMember => ({ id: item.id, title: item.title, kind: item.kind })

function tokensOf(item: RoadmapItem): AtomicDispatchMember {
  if (item.content_rev === undefined || item.dispatch_state_tag === undefined) {
    throw new Error(`card "${item.title}" carries no revision or state tag, so the broker cannot check it is unchanged`)
  }
  return { id: item.id, expected_content_rev: item.content_rev, expected_dispatch_state_tag: item.dispatch_state_tag }
}

type SentDelivery = Extract<AtomicDispatchDelivery, { delivery: 'sent' }>

/** A sent outcome confirms exactly the intent's members: none missing, none extra, none twice. */
function confirmsEveryMember(intent: AtomicDispatchIntent, sent: SentDelivery): boolean {
  const ids = sent.cards.map((c) => c.id)
  return (
    ids.length === intent.members.length &&
    new Set(ids).size === ids.length &&
    intent.members.every((m) => ids.includes(m.id))
  )
}

/** An outcome that does not match what was asked is no outcome: it is unknown and gets settled. */
function checkedAnswer(intent: AtomicDispatchIntent, answer: AtomicDispatchDelivery): AtomicDispatchDelivery {
  if (answer.delivery !== 'sent' || confirmsEveryMember(intent, answer)) return answer
  return { delivery: 'unknown', operation_id: intent.operation_id, reason: 'invalid-response' }
}

async function attemptAtomic(
  port: AtomicPort,
  mode: AtomicDispatchIntent['mode'],
  targetKind: AtomicDispatchIntent['target_kind'],
  toPeerId: string,
  items: RoadmapItem[],
  lot?: AtomicDispatchLot
): Promise<{ delivery: AtomicDispatchDelivery; intent: AtomicDispatchIntent; redirected?: true }> {
  if (items.length > port.capability.max_members) {
    throw new Error(`${items.length} cards exceed the ${port.capability.max_members} the broker accepts in one dispatch`)
  }
  const intent: AtomicDispatchIntent = {
    broker_id: port.capability.broker_id,
    operation_id: port.newOperationId(),
    project_key: port.projectKey,
    group_id: port.groupId,
    mode,
    target_kind: targetKind,
    to_peer_id: toPeerId,
    members: items.map(tokensOf),
    ...(lot ? { lot } : {})
  }
  const first = checkedAnswer(intent, await port.post('execute', intent))
  if (first.delivery !== 'unknown') return { delivery: first, intent }
  try {
    return { delivery: checkedAnswer(intent, await port.post('resolve', intent)), intent }
  } catch (e) {
    // Thrown on, the redirect would leave a delivery in doubt that nothing remembers.
    if (!isRedirectRefusal(e)) throw e
    return { delivery: first, intent, redirected: true }
  }
}

const PARKED_DELIVERY =
  'unconfirmed delivery parked: the broker answered a redirect, not asked again until a dispatch by hand'

/** A delivery that stayed unknown: kept so a later tick settles it under the same id instead of resending. */
export interface PendingDispatch {
  intent: AtomicDispatchIntent
  members: DispatchedWaveMember[]
  /** Heads the journal lines that settle it; set for a named lot. */
  label?: string
  /** Its resolve was redirected: only a gesture of the operator asks it again. */
  redirected?: true
}

export interface AtomicWaveDeps {
  port: AtomicPort
  /** The lead, or the only active session; null when no request must be made at all. */
  target: () => { peerId: string; kind: 'lead' | 'sole-active-fallback' } | null
  /** The normal members of the head wave as the broker lists them now. */
  reread: () => Promise<RoadmapItem[]>
  journal: (line: string) => void
  warn: (line: string) => void
  /** Absent for the default queue; kept as is on the retry. */
  lot?: AtomicDispatchLot
}

export interface WaveOutcome {
  result: DispatchResult
  /** Only members the broker confirmed sent. */
  dispatched: RoadmapItem[]
  failed: { item: RoadmapItem; error: unknown }[]
  pending: PendingDispatch | null
}

export function sentPayload(members: DispatchedWaveMember[]): Pick<DispatchResult, 'title' | 'count' | 'titles'> {
  return members.length === 1
    ? { title: members[0]!.title }
    : { count: members.length, titles: members.map((m) => m.title) }
}

/**
 * A refusal that proves a card or the queue moved is retried once on a fresh
 * read under a new operation id; an unknown answer is settled, never resent.
 */
export async function dispatchWaveAtomic(normal: RoadmapItem[], deps: AtomicWaveDeps): Promise<WaveOutcome> {
  const none = (result: DispatchResult): WaveOutcome => ({ result, dispatched: [], failed: [], pending: null })
  if (normal.length === 0) return none({ sent: false, reason: 'empty-queue' })
  const target = deps.target()
  if (!target) return none({ sent: false, reason: 'no-lead' })
  let members = normal
  let left: DispatchedWaveMember[] = []
  for (let attempt = 0; ; attempt++) {
    const { delivery, intent, redirected } = await attemptAtomic(deps.port, 'wave', target.kind, target.peerId, members, deps.lot)
    if (delivery.delivery === 'sent') {
      const dispatched = members
      deps.journal(
        `wave of ${dispatched.length} item(s) sent to ${target.kind === 'lead' ? 'the lead' : 'the only active session'} "${target.peerId}"`
      )
      const sentMembers = dispatched.map(toMember)
      return {
        result: {
          sent: true,
          delivery: 'sent',
          ...sentPayload(sentMembers),
          dispatched: sentMembers,
          ...(left.length > 0 ? { notSent: left } : {})
        },
        dispatched,
        failed: [],
        pending: null
      }
    }
    if (delivery.delivery === 'unknown') {
      const unconfirmed = members.map(toMember)
      deps.warn(`wave delivery to "${target.peerId}" is unconfirmed after resolve (${delivery.reason}): not resent`)
      if (redirected) deps.journal(PARKED_DELIVERY)
      return {
        result: {
          sent: false,
          delivery: 'unknown',
          reason: 'unconfirmed',
          unconfirmed,
          ...(left.length > 0 ? { notSent: left } : {})
        },
        dispatched: [],
        failed: [],
        pending: { intent, members: unconfirmed, ...(redirected ? { redirected } : {}) }
      }
    }
    if (attempt === 0 && (delivery.reason === 'card-changed' || delivery.reason === 'queue-changed')) {
      const fresh = await deps.reread()
      const freshIds = new Set(fresh.map((i) => i.id))
      left = normal.filter((i) => !freshIds.has(i.id)).map(toMember)
      for (const m of left) deps.warn(`card "${m.title}" left the wave before the retry: not sent`)
      if (fresh.length === 0) {
        return none({ sent: false, delivery: 'not-sent', reason: delivery.reason, notSent: normal.map(toMember) })
      }
      members = fresh
      continue
    }
    const named = delivery.card_ids.length > 0 ? members.filter((m) => delivery.card_ids.includes(m.id)) : members
    return none({
      sent: false,
      delivery: 'not-sent',
      reason: delivery.reason === 'no-target' ? 'no-lead' : delivery.reason,
      notSent: [...named.map(toMember), ...left]
    })
  }
}

export interface DispatchWaveSelection {
  /** null when the broker does not serve the atomic route. */
  atomic: AtomicWaveDeps | null
  legacy: DispatchWaveDeps
  trace: (line: string) => void
}

export async function dispatchWave(normal: RoadmapItem[], selection: DispatchWaveSelection): Promise<WaveOutcome> {
  if (selection.atomic) return dispatchWaveAtomic(normal, selection.atomic)
  selection.trace('broker serves no atomic dispatch: the wave is announced before its cards are written (previous order)')
  const previous = await dispatchNormalWave(normal, selection.legacy)
  return { result: previous.result, dispatched: previous.dispatched, failed: previous.failed, pending: null }
}

export type SettledDispatch =
  | { state: 'sent'; members: DispatchedWaveMember[] }
  | { state: 'not-sent' | 'abandoned'; members: [] }
  | { state: 'unknown' }

/** Only a gesture of the operator gives up a delivery in doubt, since it may have reached its peer. */
export async function settleUnconfirmed(
  pending: PendingDispatch,
  port: AtomicPort | null,
  manual: boolean
): Promise<SettledDispatch> {
  if (!port) return manual ? { state: 'abandoned', members: [] } : { state: 'unknown' }
  const answer = checkedAnswer(pending.intent, await port.post('resolve', pending.intent))
  if (answer.delivery === 'sent') return { state: 'sent', members: pending.members }
  if (answer.delivery === 'not-sent') return { state: 'not-sent', members: [] }
  const final = answer.reason === 'expired' || answer.reason === 'broker-mismatch'
  return manual && final ? { state: 'abandoned', members: [] } : { state: 'unknown' }
}

/** A first redirect parks the delivery; a gesture made on a delivery already parked gives it up. */
async function settleOrPark(
  pending: PendingDispatch,
  port: AtomicPort | null,
  manual: boolean,
  parking: () => void
): Promise<SettledDispatch> {
  // As this call found it: of two gestures in flight, neither gives up what the other has just parked.
  const parked = pending.redirected === true
  if (parked && !manual) return { state: 'unknown' }
  try {
    return await settleUnconfirmed(pending, port, manual)
  } catch (e) {
    if (!isRedirectRefusal(e)) throw e
    if (parked) return { state: 'abandoned', members: [] }
    if (!pending.redirected) {
      pending.redirected = true
      parking()
    }
    return { state: 'unknown' }
  }
}

export interface UnconfirmedGate {
  /** Remembers a wave whose delivery stayed unknown; null leaves what is already remembered. */
  remember: (pending: PendingDispatch | null) => void
  /**
   * The result to return instead of dispatching while a delivery is unconfirmed,
   * or null when the dispatch may go on. A delivery that turns out sent is
   * handed to `track`; nothing new is ever sent in the same call.
   */
  beforeDispatch: (
    port: AtomicPort | null,
    manual: boolean,
    track: (members: DispatchedWaveMember[]) => void
  ) => Promise<DispatchResult | null>
}

export function createUnconfirmedGate(journal: DispatcherDeps['journal']): UnconfirmedGate {
  let pending: PendingDispatch | null = null
  return {
    remember: (next) => {
      if (next) pending = next
    },
    beforeDispatch: async (port, manual, track) => {
      if (!pending) return null
      const current = pending
      const settled = await settleOrPark(current, port, manual, () => journal(`${current.label ?? ''}${PARKED_DELIVERY}`))
      if (settled.state === 'unknown') {
        return { sent: false, delivery: 'unknown', reason: 'unconfirmed', unconfirmed: current.members }
      }
      pending = null
      if (settled.state === 'sent') {
        track(settled.members)
        journal(`${current.label ?? ''}unconfirmed wave delivery settled: ${settled.members.length} item(s) were sent`)
        return { sent: true, delivery: 'sent', ...sentPayload(settled.members), dispatched: settled.members }
      }
      const outcome =
        settled.state === 'abandoned'
          ? 'unconfirmed wave delivery given up by the operator: it may have reached the lead'
          : 'unconfirmed wave delivery settled: it was not sent'
      journal(`${current.label ?? ''}${outcome}`)
      return null
    }
  }
}

/**
 * Two distinct fixed notes: an empty target_peer_ids can't be fixed by
 * re-queuing, an unreachable target can. A target that was live and refused
 * gets a third note built from the report, naming each reason.
 */
export const UNRESOLVED_TARGET_NOTE =
  '[dispatch] marked done with no live target resolved -- nothing was injected. Safe to re-queue once the requested target is reachable: no live session was touched.'

export const NO_TARGET_REQUESTED_NOTE =
  '[dispatch] marked done with zero target_peer_ids set -- nothing was ever requested, so nothing was injected. Re-queuing alone will NOT fix this: set target_peer_ids first.'

/** Picks the note that matches why nothing was injected. */
export function unresolvedDirectiveNote(item: RoadmapItem, report: DirectiveDispatch): string {
  if (item.target_peer_ids.length === 0) return NO_TARGET_REQUESTED_NOTE
  const refused = report.refused ?? []
  if (refused.length === 0) return UNRESOLVED_TARGET_NOTE
  const named = refused.map(({ peerId, reason }) => `${peerId} (${reason})`).join(', ')
  return `[dispatch] marked done, nothing was injected: the live target(s) refused the command -- ${named}. Re-queue once they can take input.`
}

export interface DirectiveWaveDeps {
  /** 'skipped': the card closed since it was read; its command is not run. */
  markDone: (item: RoadmapItem) => Promise<void | 'skipped'>
  /** Uses executor-owned resolver buckets so this layer never re-derives liveness. */
  execute: (item: RoadmapItem) => Promise<DirectiveDispatch>
  journal: (line: string) => void
  reportError: (message: string, error: unknown) => void
  /** Called only after a valid directive settles with no writes or pending targets. */
  noteUnresolved: (item: RoadmapItem, report: DirectiveDispatch) => Promise<void>
}

/**
 * markDone always runs before execute: replaying an injection on retry is real,
 * non-reversible context loss, while losing a directive after a mark just costs
 * a re-queue.
 * If markDone throws, the item is neither marked nor executed and stays queued
 * for the next drain pass; earlier siblings already committed keep their
 * mark+execute.
 * A card whose execute resolves but reaches zero live targets is still marked
 * done; deps.noteUnresolved is what tells the operator to re-queue it.
 * A card whose execute throws is absent from the returned array rather than
 * present with empty lists, since nothing is known about what it reached.
 */
export async function runDirectiveWave(
  directives: RoadmapItem[],
  deps: DirectiveWaveDeps
): Promise<DirectiveDispatch[]> {
  const executed: DirectiveDispatch[] = []
  for (const item of directives) {
    const label = isDirectiveCommand(item.directive) ? directiveKeys(item.directive) : `${item.directive ?? '?'}`
    if ((await deps.markDone(item)) === 'skipped') continue
    try {
      const report = await deps.execute(item)
      executed.push(report)
      deps.journal(
        `directive card dispatched: "${item.title}" (${label}) -> ${dispatchedTargetsTail(
          report.injected.length,
          report.unreached.length
        )}`
      )
      // Parse refusals use directive:null and must not receive unresolved notes.
      if (report.directive !== null && report.injected.length === 0 && (report.pending?.length ?? 0) === 0) {
        try {
          await deps.noteUnresolved(item, report)
        } catch (e) {
          deps.reportError(`could not post the unresolved-target note for "${item.title}"`, e)
        }
      }
    } catch (e) {
      deps.journal(
        `directive card "${item.title}" (${label}) marked done but execution threw: ${
          e instanceof Error ? e.message : String(e)
        }`
      )
      deps.reportError(`directive execution threw after done-upsert for "${item.title}"`, e)
    }
  }
  return executed
}

/**
 * Projection, not derivation: the three buckets come straight from the
 * executor's own DirectiveDispatch, nothing here re-inspects sessions.
 * A normal card carries three empty buckets, indistinguishable from a directive
 * that reached nothing except by `kind`, so kind is carried per card rather
 * than assumed per branch.
 * An empty `cards` array is a success (nothing was eligible), never turned into
 * an error.
 */
export function composeDispatchOutcome(result: DispatchResult): DispatchRequestOutcome {
  const cards: DispatchedCard[] = [
    ...(result.directives ?? []).map((d): DispatchedCard => {
      const missing = d.unreached.map((u) => u.peerId)
      return {
        id: d.id,
        title: d.title,
        kind: 'directive',
        matched: d.injected.map((t) => t.peerId),
        missing,
        ambiguous: d.unreached.filter((u) => u.reason === 'ambiguous').map((u) => u.peerId),
        ...(d.refused ? { refused: d.refused.map(({ peerId, reason }) => ({ peerId, reason })) } : {}),
        ...(d.pending ? { pending: d.pending.map((t) => t.peerId) } : {})
      }
    }),
    ...(result.dispatched ?? []).map((m): DispatchedCard => ({
      id: m.id,
      title: m.title,
      kind: m.kind,
      matched: [],
      missing: [],
      ambiguous: []
    }))
  ]
  return { cards, note: dispatchOutcomeNote(result, cards.length) }
}

/** One readable line, used as-is by the requesting agent. */
function dispatchOutcomeNote(result: DispatchResult, cardCount: number): string {
  const titles = (members: DispatchedWaveMember[] | undefined): string =>
    (members ?? []).map((m) => `"${m.title}"`).join(', ')
  const ran = result.directives?.length ?? 0
  const ranNote = `${ran} directive card${ran === 1 ? '' : 's'} executed by the Deck`
  if (result.delivery === 'unknown') {
    const unconfirmed = `delivery NOT confirmed for ${titles(result.unconfirmed) || 'the wave'}: the order may or may not have reached the team-lead and was not resent; check before requesting again`
    return ran === 0 ? unconfirmed : `${unconfirmed}; ${ranNote}`
  }
  if (result.delivery === 'not-sent') {
    const named = titles(result.notSent)
    const head = `not sent (${result.reason ?? 'refused'})${named ? `: ${named}` : ''}`
    if (ran === 0) return `${head}; no card was moved and nothing was announced`
    return `${head}; no card of the wave was moved or announced; ${ranNote}`
  }
  const skipped = result.skipped?.length ?? 0
  if (cardCount === 0 && skipped === 0) {
    // Not an error, and the reason matters: an empty queue and a missing
    // team-lead are both "nothing happened", for very different operator
    // actions.
    return `nothing eligible to dispatch (${result.reason ?? 'no reason reported'})`
  }
  const directives = result.directives?.length ?? 0
  const announced = result.dispatched?.length ?? 0
  const parts = [
    announced > 0 ? `${announced} card${announced === 1 ? '' : 's'} announced to the team-lead` : '',
    skipped > 0
      ? `${skipped} card${skipped === 1 ? '' : 's'} announced to the team-lead but closed before they were unqueued`
      : '',
    (result.notSent?.length ?? 0) > 0
      ? `${titles(result.notSent)} not sent: left the wave before the retry`
      : '',
    directives > 0 ? `${directives} directive card${directives === 1 ? '' : 's'} executed by the Deck` : ''
  ].filter(Boolean)
  return parts.join('; ')
}

/**
 * Everything runDispatchRequestPoll touches, injected: a decision left beside
 * the Electron wiring could not run under `bun test`.
 */
export interface DispatchRequestPollDeps {
  /** The pending requests parked broker-side for this project. */
  list: () => Promise<DispatchRequest[]>
  /**
   * True while a dispatch of this lot, the default queue when absent, is already
   * running. READ, never re-implemented: the re-entrancy guard is the
   * dispatcher's and stays the single one. See the park branch below for why
   * this is a read and not a lock.
   */
  inFlight: (lotId?: string) => boolean
  /** True while the next wave of a named lot must wait on its sends; never rejects. */
  holds: (lotId: string) => Promise<boolean>
  /** The lot the request names, the default queue when absent. */
  dispatch: (lotId?: string) => Promise<DispatchResult>
  resolve: (id: string, outcome: DispatchRequestOutcome) => Promise<void>
  reportError: (message: string, error: unknown) => void
}

/**
 * Park, not drain: a request whose lot has a dispatch in flight, or whose named
 * lot waits on its sends, is not resolved and stays pending for a later tick,
 * rather than queuing behind that run.
 * A dispatch that throws is still answered with a failure note; silence is the
 * one outcome that's never acceptable, since a swallowed exception would look
 * identical to an honest timeout.
 * A resolve that throws is reported without aborting the remaining requests of
 * the same tick.
 */
export async function runDispatchRequestPoll(deps: DispatchRequestPollDeps): Promise<void> {
  const requests = await deps.list()
  // One barrier read per lot and per poll.
  const waiting = new Map<string, boolean>()
  for (const req of requests) {
    const lotId = req.lot_id
    if (lotId !== undefined) {
      const held = waiting.get(lotId) ?? (await deps.holds(lotId))
      waiting.set(lotId, held)
      if (held) continue
    }
    // A lot taken up here waits for the next poll, parked or not: its run may end while a later request is served.
    if (lotId !== undefined) waiting.set(lotId, true)
    if (deps.inFlight(lotId)) continue
    let outcome: DispatchRequestOutcome
    try {
      outcome = composeDispatchOutcome(await deps.dispatch(lotId))
    } catch (e) {
      deps.reportError(`dispatch request ${req.id} failed to dispatch`, e)
      outcome = { cards: [], note: `dispatch failed: ${e instanceof Error ? e.message : String(e)}` }
    }
    try {
      await deps.resolve(req.id, outcome)
    } catch (e) {
      deps.reportError(`dispatch request ${req.id} could not be resolved`, e)
    }
  }
}

/**
 * Answers the requests waiting on a lot with an automatic send of its wave: left
 * pending, one would be served later and send a further wave.
 */
export async function answerLotRequests(
  lotId: string,
  result: DispatchResult,
  deps: Pick<DispatchRequestPollDeps, 'list' | 'resolve'> & { failed: (error: unknown) => void }
): Promise<void> {
  const outcome = composeDispatchOutcome(result)
  for (const req of await deps.list()) {
    if (req.lot_id !== lotId) continue
    try {
      await deps.resolve(req.id, outcome)
    } catch (e) {
      deps.failed(e)
    }
  }
}

/**
 * Priority order: a successful auto-dispatch always clears the flag; otherwise
 * an in-flight wave (dispatchedSize > 0) leaves it unchanged; otherwise it
 * tracks whether the queue still has a head.
 * An empty queue never arms the barrier since there is nothing to be blocked
 * on.
 */
export function nextBarrierPending(
  current: boolean,
  dispatchedSize: number,
  dispatchSucceeded: boolean,
  queueHasHead: boolean
): boolean {
  if (dispatchSucceeded) return false
  if (dispatchedSize > 0) return current
  return queueHasHead
}

/** What one barrier read uses: all derived from a single endpoint and project key. */
export interface BarrierSource {
  capability: (signal: AbortSignal) => Promise<AtomicDispatchCapability | null>
  state: (
    lotId: string,
    signal: AbortSignal
  ) => Promise<Pick<RoadmapLotExecutionStateResponse, 'open_sends' | 'execution' | 'queue' | 'branches'>>
  /** Archived cards included. */
  list: (signal: AbortSignal) => Promise<RoadmapItem[]>
  /** Read for the journal lines of a named lot alone. */
  lotName: (lotId: string, signal: AbortSignal) => Promise<string | null>
}

/** The sends the barrier waits on: this operator's own waves, on cards the roadmap still lists. */
export function waitingSends(openSends: RoadmapLotOpenSend[], items: RoadmapItem[]): RoadmapLotOpenSend[] {
  const listed = new Set(items.map((i) => i.id))
  return openSends.filter((s) => s.own && s.mode === 'wave' && listed.has(s.card_id))
}

/** Under the watch interval, so a broker that stops answering costs one tick. */
const BARRIER_READ_TIMEOUT_MS = 10_000

const BRANCHES_UNCONFIRMED = 'the lot also ran on another broker and the operator has not confirmed the branch'
const QUARANTINED = 'the lot holds one execution under two origins: close it, the work goes on in another lot'

interface BarrierRead {
  openSends: RoadmapLotOpenSend[]
  execution: RoadmapLotExecutionStateResponse['execution']
  branches: RoadmapLotExecutionStateResponse['branches']
  /** Queued as the lot read here orders them. */
  items: RoadmapItem[]
}

/** null: this broker keeps no send register. */
async function readBarrier(source: BarrierSource, lotId: string, signal: AbortSignal): Promise<BarrierRead | null> {
  if ((await source.capability(signal))?.lots !== 1) return null
  // Sends before cards: a card sent after an older list would read as absent.
  const { open_sends, execution, queue, branches } = await source.state(lotId, signal)
  const items = await source.list(signal)
  return {
    openSends: open_sends,
    execution,
    branches,
    items: isNamedRoadmapLot(lotId) ? overlayLotQueue(items, queue) : items
  }
}

/** Past the deadline, rejects and aborts the work, so no request stays open behind the next tick. */
function withinDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  ms: number,
  step = 'the barrier read'
): Promise<T> {
  const controller = new AbortController()
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const late = new Error(`${step} did not answer within ${ms} ms`)
      // Rejected first: the abort makes the work fail too, with a less telling error.
      reject(late)
      controller.abort(late)
    }, ms)
    void work(controller.signal)
      .then(resolve, reject)
      .finally(() => clearTimeout(timer))
  })
}

export interface DispatchWatcherDeps {
  /** Called once per reading tick. */
  openRead: () => BarrierSource
  /** The automatic dispatch of one lot; it never starts a named one. */
  dispatch: (lotId: string) => Promise<DispatchResult>
  /** Answers the requests pending on a named lot with the wave just sent for it; `failed` takes each one it could not. */
  answerRequests: (lotId: string, result: DispatchResult, failed: (error: unknown) => void) => Promise<void>
  journal: (line: string) => void
  warn: (line: string) => void
  reportError: (message: string, error: unknown) => void
  /** The log file alone, for a lot error: it may quote the broker, and a paired phone reads the journal. */
  traceError: (message: string, error: unknown) => void
  /** Deadline of one whole read; 10 seconds when absent. */
  readTimeoutMs?: number
}

/** What the Deck lends the watcher; the endpoint and project key are read once per read. */
export interface DeckWatcherHost {
  endpoint: () => BrokerEndpoint
  projectKey: () => string
  /** Proves this window, which a named lot must be held by to advance. */
  window: WindowSigner
  dispatch: DispatchWatcherDeps['dispatch']
  journal: { add: (kind: 'dispatch', line: string) => unknown }
  warn: DispatchWatcherDeps['warn']
  reportError: (source: 'dispatch', message: string, error: unknown) => void
  traceError: (source: 'dispatch', message: string, error: unknown) => void
}

export async function readLotName(
  endpoint: BrokerEndpoint,
  projectKey: string,
  lotId: string,
  signal?: AbortSignal
): Promise<string | null> {
  return (await listRoadmapLots(endpoint, projectKey, signal)).lots.find((lot) => lot.id === lotId)?.name ?? null
}

export function deckWatcherDeps(host: DeckWatcherHost): DispatchWatcherDeps {
  return {
    openRead: () => {
      const endpoint = host.endpoint()
      const key = host.projectKey()
      return {
        capability: (signal) => fetchAtomicDispatchCapability(endpoint, fetch, signal),
        // The default queue has no holder, and a rejected proof must not stop its barrier.
        state: (lotId, signal) =>
          fetchLotExecutionState(endpoint, key, lotId, signal, isNamedRoadmapLot(lotId) ? host.window : null),
        list: (signal) => listRoadmap(endpoint, key, { include_archived: true }, signal),
        lotName: (lotId, signal) => readLotName(endpoint, key, lotId, signal)
      }
    },
    dispatch: host.dispatch,
    answerRequests: (lotId, result, failed) => {
      const endpoint = host.endpoint()
      const key = host.projectKey()
      return answerLotRequests(lotId, result, {
        list: () => fetchDispatchRequests(key, { endpoint }, host.window),
        resolve: (id, outcome) => resolveDispatchRequest(id, outcome, { endpoint }),
        failed
      })
    },
    journal: (line) => void host.journal.add('dispatch', line),
    warn: host.warn,
    reportError: (message, error) => host.reportError('dispatch', message, error),
    traceError: (message, error) => host.traceError('dispatch', message, error)
  }
}

export interface DispatchWatcher {
  /** Members of a lot confirmed sent: waited on until a later register read releases them. */
  track: (lotId: string, members: DispatchedWaveMember[]) => void
  /**
   * Whether the next wave of a named lot must wait: its register holds an own wave
   * send, or cannot be read. A lot found waiting is watched from then on. Never rejects.
   */
  holds: (lotId: string) => Promise<boolean>
  tick: () => Promise<void>
}

/** What the watcher remembers of one lot's queue. */
interface LotBarrier {
  waiting: Set<string>
  // Until one read succeeds, sends from before a restart may be open.
  registerRead: boolean
  // A head no send accounts for (a dependency, no lead) is retried on every tick.
  pending: boolean
  tracked: number
  ticking: boolean
  blockers: string
  // The last read found the lot suspended by branches of other brokers; told once, not on every tick.
  suspended: boolean
  quarantined: boolean
  failures: ReturnType<typeof createFailureReporter>
}

/**
 * Advances a queue once the waves it waits on are settled in the broker's send
 * register, so the wait survives a restart. The default queue is always watched; a
 * named lot from its first send or held request in this process, and it advances
 * only while its execution runs and this window holds it. A broker that keeps no
 * register gets no automatic advance.
 */
export function createDispatchWatcher(deps: DispatchWatcherDeps): DispatchWatcher {
  const barriers = new Map<string, LotBarrier>()
  const timeoutMs = deps.readTimeoutMs ?? BARRIER_READ_TIMEOUT_MS
  let suspensionTraced = false

  const reportFailure = (lotId: string, error: unknown): void => {
    if (!isNamedRoadmapLot(lotId)) {
      deps.reportError('the auto-dispatch watcher failed', error)
      return
    }
    const what = `the auto-dispatch watcher failed for ${idTag(lotId)}`
    deps.traceError(what, error)
    deps.reportError(`${what}, detail in the Deck log file`, undefined)
  }

  const barrierOf = (lotId: string): LotBarrier => {
    const known = barriers.get(lotId)
    if (known) return known
    const barrier: LotBarrier = {
      waiting: new Set(),
      registerRead: false,
      pending: false,
      tracked: 0,
      ticking: false,
      blockers: '',
      suspended: false,
      quarantined: false,
      failures: createFailureReporter((e) => reportFailure(lotId, e))
    }
    barriers.set(lotId, barrier)
    return barrier
  }
  // Before any send: the default register may hold some from before a restart.
  barrierOf(DEFAULT_ROADMAP_LOT_ID)

  const waitOn = (barrier: LotBarrier, cardIds: string[]): void => {
    if (cardIds.length === 0) return
    barrier.tracked++
    for (const id of cardIds) barrier.waiting.add(id)
  }

  const readFresh = async (lotId: string): Promise<{ source: BarrierSource; answer: BarrierRead | null }> => {
    const source = deps.openRead()
    return { source, answer: await withinDeadline((signal) => readBarrier(source, lotId, signal), timeoutMs) }
  }

  /** Journals for one read: a named lot's lines carry its name and stay on one line. */
  const speaker = (lotId: string, source: BarrierSource): ((line: string) => Promise<void>) => {
    if (!isNamedRoadmapLot(lotId)) return async (line) => deps.journal(line)
    let tag: Promise<string> | undefined
    return async (line) => {
      tag ??= lotTag(lotId, (id) => withinDeadline((signal) => source.lotName(id, signal), timeoutMs), deps)
      const named = await tag
      deps.journal(oneLine(`${named}: ${line}`))
    }
  }

  const advance = async (
    lotId: string,
    barrier: LotBarrier,
    items: RoadmapItem[],
    completed: boolean,
    say: (line: string) => Promise<void>
  ): Promise<void> => {
    if (!completed && !(barrier.waiting.size === 0 && barrier.pending)) return
    const override = isNamedRoadmapLot(lotId) ? 'dispatch the lot by hand to override' : DEFAULT_QUEUE_OVERRIDE
    let dispatchSucceeded = false
    let attempted = false
    let dispatchReason: DispatchResult['reason'] | undefined
    const hold = autoDispatchHold(items, barrier.waiting)
    if (hold === null) {
      attempted = true
      const r = await deps.dispatch(lotId)
      dispatchSucceeded = dispatchTracked(r)
      dispatchReason = r.reason ?? (r.sent && !dispatchSucceeded ? 'every announced card closed meanwhile' : undefined)
      if (dispatchSucceeded) {
        if (isNamedRoadmapLot(lotId)) {
          const failed = (e: unknown): void => reportFailure(lotId, e)
          const answering = (): Promise<void> => deps.answerRequests(lotId, r, failed)
          await withinDeadline(answering, timeoutMs, "answering the lot's requests").catch(failed)
        }
        await say(
          r.count
            ? `auto-dispatched next queued wave: ${r.count} items (${(r.titles ?? []).join(', ')})`
            : `auto-dispatched next queued item: "${r.title}"`
        )
      }
    }
    const wasPending = barrier.pending
    barrier.pending = nextBarrierPending(wasPending, barrier.waiting.size, dispatchSucceeded, firstQueued(items) !== null)
    if (barrier.pending && !wasPending) {
      // A hold and a failed attempt are different diagnoses. The manual override
      // is no advice without a lead: it would fail the same way.
      const reason =
        attempted && !dispatchSucceeded
          ? dispatchReason === 'no-lead'
            ? 'no team-lead connected, waiting for a lead to connect'
            : dispatchReason === 'unconfirmed'
              ? 'last wave delivery unconfirmed, automatic advance suspended until the broker settles it or the operator dispatches by hand'
              : `dispatch failed (${dispatchReason ?? 'unknown'}), will retry (${override})`
          : hold?.kind === 'dependency'
            ? dependencyHoldReason(hold, override)
            : `next queued item has unmet dependencies, waiting (${override})`
      await say(`wave barrier: ${reason}`)
    } else if (!barrier.pending && wasPending && !dispatchSucceeded) {
      // A successful dispatch has already written its own line.
      await say('wave barrier: cleared, queue advancing')
    }
  }

  const read = async (lotId: string, barrier: LotBarrier): Promise<void> => {
    if (barrier.registerRead && barrier.waiting.size === 0 && !barrier.pending) return
    const trackedBefore = barrier.tracked
    const { source, answer } = await readFresh(lotId)
    if (!answer) {
      if (!suspensionTraced) {
        deps.warn('automatic dispatch suspended: this broker keeps no send register (use "send first to team-lead")')
      }
      suspensionTraced = true
      // Nothing tracked here can appear in a register the broker gains later.
      barrier.waiting.clear()
      barrier.pending = false
      barrier.registerRead = false
      return
    }
    suspensionTraced = false
    // A send tracked during this read may be missing from it.
    if (barrier.tracked !== trackedBefore) return
    const { openSends, execution, items, branches } = answer
    const byId = new Map(items.map((i) => [i.id, i]))
    const blocking = waitingSends(openSends, items)
    const blockingIds = new Set(blocking.map((s) => s.card_id))
    const released = [...barrier.waiting].filter((id) => !blockingIds.has(id))
    const lines = released.map((id) => {
      const card = byId.get(id)
      if (!card) return `dispatched item vanished from the roadmap: ${id.slice(0, 8)}`
      const closed = card.status === 'done' || card.status === 'archived'
      return `dispatched item ${closed ? card.status : 'released by the send register'}: "${card.title}"`
    })
    barrier.waiting.clear()
    for (const id of blockingIds) barrier.waiting.add(id)
    barrier.registerRead = true
    const blockers = [...blockingIds].sort().join(' ')
    if (blockers !== barrier.blockers && blocking.length > 0) {
      const named = blocking.map((s) => `${s.card_id.slice(0, 8)} "${byId.get(s.card_id)!.title}" (sent ${s.sent_at})`)
      lines.push(
        `wave barrier: waiting on ${blocking.length} sent item(s) before advancing the queue: ${named.join(', ')}; close a card or send it again if its order is lost`
      )
    }
    barrier.blockers = blockers
    const say = speaker(lotId, source)
    for (const line of lines) await say(line)
    const quarantined = isNamedRoadmapLot(lotId) && branches?.quarantined === true
    if (quarantined && !barrier.quarantined) await say(`wave barrier: advance stopped, ${QUARANTINED}`)
    barrier.quarantined = quarantined
    // A quarantined lot reads suspended too, and no confirmation lifts it.
    const suspended = !quarantined && isNamedRoadmapLot(lotId) && branches?.suspended === true
    if (suspended && !barrier.suspended) await say(`wave barrier: advance held, ${BRANCHES_UNCONFIRMED}`)
    barrier.suspended = suspended
    if (quarantined) {
      barrier.pending = false
    } else if (suspended) {
      // Read again on every tick, so that the confirmation lets the head go without a gesture of its own.
      barrier.pending = firstQueued(items) !== null
    } else if (isNamedRoadmapLot(lotId) && !(execution?.state === 'running' && execution.held_by_window === true)) {
      // Interrupted, closed or held by another window: the operator's to move.
      barrier.pending = false
    } else {
      await advance(lotId, barrier, items, released.length > 0, say)
    }
    barrier.failures.recovered()
  }

  const tickLot = async (lotId: string, barrier: LotBarrier): Promise<void> => {
    // Overlapping reads could apply an older answer over a newer one.
    if (barrier.ticking) return
    barrier.ticking = true
    try {
      await read(lotId, barrier)
    } catch (e) {
      barrier.failures.failed(e)
    } finally {
      barrier.ticking = false
    }
  }

  return {
    track: (lotId, members) => {
      if (members.length === 0) return
      waitOn(
        barrierOf(lotId),
        members.map((m) => m.id)
      )
    },
    holds: async (lotId) => {
      const barrier = barrierOf(lotId)
      const trackedBefore = barrier.tracked
      try {
        const { answer } = await readFresh(lotId)
        if (barrier.tracked !== trackedBefore) return true
        barrier.failures.recovered()
        // A broker with no register takes no lot send: the dispatch says so.
        if (!answer) return false
        const blocking = waitingSends(answer.openSends, answer.items).map((s) => s.card_id)
        // Only an id not yet waited on, so a repeated request never discards the tick's own reads.
        waitOn(
          barrier,
          blocking.filter((id) => !barrier.waiting.has(id))
        )
        return blocking.length > 0
      } catch (e) {
        barrier.failures.failed(e)
        return true
      }
    },
    // Side by side, so a lot whose read hangs does not hold the others back.
    tick: async () => {
      await Promise.all([...barriers].map(([lotId, barrier]) => tickLot(lotId, barrier)))
    }
  }
}

/**
 * The operator's STOP notice on an in_progress item (PLAN K3). Sent to the
 * supervisor (coordinate + report back) or broadcast to the whole group as a
 * fallback. Like the dispatch text, this is a CODE CONSTANT (C8 rule).
 */
export function composeStopText(item: RoadmapItem, viaSupervisor: boolean): string {
  const head = [
    `The operator asked to STOP all work on roadmap item "${item.title}" (id ${item.id.slice(0, 8)}).`,
    'The item has been unlocked and moved back to planned. Do not write to it anymore.'
  ]
  if (viaSupervisor) {
    head.push(
      'As supervisor: relay the stop to the peers working on this item (send_message), verify they acknowledged, then report the outcome to the operator (notify_operator).'
    )
  } else {
    head.push(
      'If you are working on this item: stop now, leave the code in a safe state, and do not set the item in_progress again unless the operator re-dispatches it.'
    )
  }
  return head.join('\n')
}

export interface AssignDeps {
  read: (id: string) => Promise<RoadmapItem | null>
  /** Number of peers the targeted announce reached. */
  announce: (item: RoadmapItem, target: string) => Promise<number>
  write: (item: RoadmapItem) => Promise<GuardedWriteResult>
  journal: (line: string) => void
  warn: (line: string) => void
  reportError: (message: string, error: unknown) => void
  /** The log file alone, for a lot error: it may quote the broker, and a paired phone reads the journal. */
  traceError: (message: string, error: unknown) => void
  /** Set when the broker serves the atomic route; announce and write are then not used. */
  atomic?: AtomicPort | null
  /** Settles an assignment left unknown before another one of the same card may start. */
  gate?: AssignGate
  /** Read for a card of a named lot alone. */
  lotState?: DispatchRun['state']
  /** Read for a card of a named lot alone: its journal lines carry the lot's name. */
  lotName?: DispatchRun['lotName']
  /** True for the operator at the machine alone, who may send a card of a named lot; absent reads as remote. */
  local?: boolean
}

export interface AssignGate {
  remember: (cardId: string, pending: PendingDispatch) => void
  /**
   * The result to return instead of a new assignment of this card to `target` while an earlier one is unconfirmed, or null.
   * `local` as in AssignDeps: without it an unconfirmed send of a named lot is not settled.
   */
  beforeAssign: (cardId: string, port: AtomicPort | null, target: string, local?: boolean) => Promise<AssignResult | null>
}

/** A broker value must not start a journal line of its own, nor drive a terminal that prints it. */
export const oneLine = (text: string): string => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')

// A line settling a lot send names a card and a peer, which must stay on that line.
const settledLine = (pending: PendingDispatch, text: string): string =>
  pending.label ? oneLine(pending.label + text) : text

const parkedAssignment = (title: string): string =>
  `unconfirmed assignment of "${title}" parked: the broker answered a redirect, the next assignment of the card asks once more`

// Per card: an unknown order about one card says nothing about another.
export function createAssignGate(journal: AssignDeps['journal']): AssignGate {
  const pending = new Map<string, PendingDispatch>()
  return {
    remember: (cardId, next) => {
      pending.set(cardId, next)
    },
    beforeAssign: async (cardId, port, target, local) => {
      const current = pending.get(cardId)
      if (!current) return null
      const title = current.members[0]?.title ?? cardId
      // Judged on the send itself: the card may have left the lot it was sent under.
      if (local !== true && isNamedRoadmapLot(current.intent.lot?.lot_id)) {
        journal(settledLine(current, `item "${title}" not assigned: a card of a lot is assigned at the machine only`))
        return { sent: false, delivery: 'not-sent', reason: 'lot_remote' }
      }
      // A new assignment is the operator's own gesture, so it may give up like a manual dispatch.
      const settled = await settleOrPark(current, port, true, () => journal(settledLine(current, parkedAssignment(title))))
      if (settled.state === 'unknown') return { sent: false, delivery: 'unknown', reason: 'unconfirmed' }
      pending.delete(cardId)
      if (settled.state === 'sent') {
        const earlierTo = current.intent.to_peer_id
        journal(settledLine(current, `unconfirmed assignment of "${title}" to "${earlierTo}" settled: it was sent`))
        if (earlierTo === target) return { sent: true, delivery: 'sent' }
        return { sent: false, delivery: 'not-sent', reason: 'earlier-assignment-sent', earlierTo }
      }
      const outcome =
        settled.state === 'abandoned'
          ? `unconfirmed assignment of "${title}" given up by the operator: it may have reached the peer`
          : `unconfirmed assignment of "${title}" settled: it was not sent`
      journal(settledLine(current, outcome))
      return null
    }
  }
}

async function assignAtomic(
  item: RoadmapItem,
  target: string,
  port: AtomicPort,
  deps: AssignDeps,
  lot?: AtomicDispatchLot,
  label?: string
): Promise<AssignResult> {
  let current = item
  for (let attempt = 0; ; attempt++) {
    const { delivery, intent, redirected } = await attemptAtomic(port, 'assign', 'assignee', target, [current], lot)
    if (delivery.delivery === 'sent') {
      deps.journal(`item "${current.title}" assigned to "${target}"`)
      return { sent: true, delivery: 'sent' }
    }
    if (delivery.delivery === 'unknown') {
      deps.warn(`assignment of "${current.title}" to "${target}" is unconfirmed after resolve (${delivery.reason}): not resent`)
      if (redirected) deps.journal(parkedAssignment(current.title))
      const marks = { ...(label ? { label } : {}), ...(redirected ? { redirected } : {}) }
      deps.gate?.remember(current.id, { intent, members: [toMember(current)], ...marks })
      return { sent: false, delivery: 'unknown', reason: 'unconfirmed' }
    }
    if (attempt === 0 && delivery.reason === 'card-changed') {
      const fresh = await deps.read(current.id)
      if (fresh) {
        current = fresh
        continue
      }
    }
    return { sent: false, delivery: 'not-sent', reason: delivery.reason }
  }
}

/** An assignment never starts a lot: it needs the lot support, this window's run and an open execution. */
async function openLotSend(lotId: string, deps: AssignDeps): Promise<AtomicDispatchLot | null> {
  const port = deps.atomic
  if (port?.capability.lots !== 1 || port.runRef === null || !deps.lotState) return null
  const { execution } = await deps.lotState(lotId)
  return execution ? { lot_id: lotId, epoch: execution.epoch } : null
}

const idTag = (lotId: string): string => `lot "${oneLine(lotId)}"`

/**
 * How the journal names a lot: its name and id prefix, since two lots may share
 * a name; the id alone when the name cannot be read.
 */
async function lotTag(
  lotId: string,
  readName: DispatchRun['lotName'] | undefined,
  sinks: Pick<DispatcherDeps, 'reportError' | 'traceError'>
): Promise<string> {
  try {
    const name = (await readName?.(lotId)) ?? null
    if (name !== null) return `lot "${oneLine(name)}" (${oneLine(lotId.slice(0, 8))})`
  } catch (e) {
    const what = `the name of ${idTag(lotId)} could not be read`
    sinks.traceError(what, e)
    sinks.reportError(`${what}, detail in the Deck log file`, undefined)
  }
  return idTag(lotId)
}

async function refuseRemoteLotCard(item: RoadmapItem, lotId: string, deps: AssignDeps): Promise<AssignResult> {
  const tag = await lotTag(lotId, deps.lotName, deps)
  deps.journal(oneLine(`${tag}: item "${item.title}" not assigned: a card of a lot is assigned at the machine only`))
  return { sent: false, delivery: 'not-sent', reason: 'lot_remote' }
}

/**
 * Without the atomic route the peer hears the order before the card moves, so a
 * skipped write leaves a peer holding an order for a changed card: sent stays
 * true, writeSkipped says so.
 */
export async function runAssign(id: string, peerId: string, deps: AssignDeps): Promise<AssignResult> {
  const target = peerId.trim()
  if (!target) return { sent: false }
  try {
    // Before the gate: settling an unconfirmed send of a lot card is a gesture on its lot too.
    if (deps.local !== true) {
      const card = await deps.read(id)
      if (card?.lot_id && isNamedRoadmapLot(card.lot_id)) return await refuseRemoteLotCard(card, card.lot_id, deps)
    }
    if (deps.gate) {
      const early = await deps.gate.beforeAssign(id, deps.atomic ?? null, target, deps.local)
      if (early) return early
    }
    const item = await deps.read(id)
    if (!item) return { sent: false }
    let lot: AtomicDispatchLot | undefined
    let said = deps
    let label: string | undefined
    if (item.lot_id && isNamedRoadmapLot(item.lot_id)) {
      if (deps.local !== true) return await refuseRemoteLotCard(item, item.lot_id, deps)
      const tag = await lotTag(item.lot_id, deps.lotName, deps)
      label = `${tag}: `
      said = {
        ...deps,
        journal: (line) => deps.journal(oneLine(`${tag}: ${line}`)),
        warn: (line) => deps.warn(oneLine(`${tag}: ${line}`))
      }
      const open = await openLotSend(item.lot_id, deps)
      if (!open) {
        said.journal(`item "${item.title}" not assigned: this window has no open execution of its lot to send it under`)
        return { sent: false, delivery: 'not-sent', reason: 'lot_execution_not_started' }
      }
      lot = open
    }
    if (deps.atomic) return await assignAtomic(item, target, deps.atomic, said, lot, label)
    if ((await deps.announce(item, target)) === 0) return { sent: false }
    if (!(await deps.write(item)).written) {
      deps.warn(
        `item "${item.title}" was assigned to "${target}" but its card closed before it moved to in_progress: the peer holds an order for a closed card`
      )
      return { sent: true, writeSkipped: true }
    }
    deps.journal(`item "${item.title}" assigned to "${target}"`)
    return { sent: true }
  } catch (e) {
    deps.traceError('assign failed', e)
    deps.reportError('assign failed, detail in the Deck log file', undefined)
    return { sent: false }
  }
}

export interface StopDeps {
  read: (id: string) => Promise<RoadmapItem | null>
  write: (item: RoadmapItem) => Promise<GuardedWriteResult>
  /** Delivers the stop notice and says how it went out. */
  notify: (item: RoadmapItem) => Promise<StopResult['via']>
  journal: (line: string) => void
  reportError: (message: string, error: unknown) => void
}

/**
 * The write comes first because the notice states the card is unlocked and back
 * to planned.
 */
export async function runStop(id: string, deps: StopDeps): Promise<StopResult> {
  const item = await deps.read(id)
  if (!item) return { stopped: false, via: 'none', reason: 'not-found' }
  let written: GuardedWriteResult
  try {
    written = await deps.write(item)
  } catch (e) {
    deps.reportError(`stop of "${item.title}" could not be written`, e)
    throw e
  }
  if (!written.written) return { stopped: false, via: 'none', reason: 'card-changed' }
  let via: StopResult['via'] = 'none'
  try {
    via = await deps.notify(written.item)
  } catch (e) {
    deps.reportError(`stop notice for "${written.item.title}" failed after the card was released`, e)
  }
  deps.journal(`stop requested on "${written.item.title}" (via ${via})`)
  return { stopped: true, via }
}

/**
 * One report per distinct failure of a polled call: a repeat of the last
 * message stays silent until a fully successful run calls recovered().
 */
export function createFailureReporter(report: (error: unknown) => void): {
  failed: (error: unknown) => void
  recovered: () => void
} {
  let last: string | null = null
  return {
    failed: (error) => {
      const message = error instanceof Error ? error.message : String(error)
      if (message === last) return
      last = message
      report(error)
    },
    recovered: () => {
      last = null
    }
  }
}

function headNormalMembers(items: RoadmapItem[]): RoadmapItem[] {
  const byId = new Map(items.map((i) => [i.id, i]))
  const ids = wavesOf(queuedItems(items))[0] ?? []
  return splitWave(ids.map((id) => byId.get(id)).filter((i): i is RoadmapItem => i !== undefined)).normal
}

/** What one dispatch run uses: all derived from a single endpoint and project key, resolved once. */
export interface DispatchRun {
  /** The broker's atomic capability as a port; null on a broker that certainly has none. */
  port: AtomicPort | null
  list: () => Promise<RoadmapItem[]>
  /** Read for a named lot alone. */
  state: (lotId: string) => Promise<RoadmapLotExecutionStateResponse>
  /** Read for a named lot alone; null when the project has no such lot. */
  lotName: (lotId: string) => Promise<string | null>
  directives: DirectiveWaveDeps
  legacy: DispatchWaveDeps
}

export interface DispatcherDeps {
  /** Called once per run; rejects when the capability cannot be read. */
  openRun: () => Promise<DispatchRun>
  target: AtomicWaveDeps['target']
  /** Registers members of a lot the broker confirmed sent, so the auto-dispatch barrier waits on them. */
  track: (lotId: string, members: DispatchedWaveMember[]) => void
  journal: (line: string) => void
  warn: (line: string) => void
  trace: (line: string) => void
  reportError: (message: string, error: unknown) => void
  /** The log file alone, for a lot error: it may quote the broker, and a paired phone reads the journal. */
  traceError: (message: string, error: unknown) => void
}

export interface Dispatcher {
  /**
   * `manual` is the operator's own button: the only caller that may give up on an
   * unconfirmed delivery, and the only one that starts a named lot. A manual call
   * made during an automatic run takes its result, or runs once after it when
   * that run ended with nothing sent, executed or in doubt.
   */
  dispatch: (manual: boolean, lotId?: string) => Promise<DispatchResult>
  inFlight: (lotId?: string) => boolean
}

/**
 * The whole sequence of one dispatch with only its effects injected: capability
 * first, the unconfirmed delivery before any read or send, directives, then the
 * wave. Calls for one lot never run side by side, since two runs could
 * double-inject a directive. Each lot has its own run and unconfirmed delivery.
 */
export function createDispatcher(deps: DispatcherDeps): Dispatcher {
  const gates = new Map<string, UnconfirmedGate>()
  const gateOf = (lotId: string): UnconfirmedGate => {
    const gate = gates.get(lotId) ?? createUnconfirmedGate(deps.journal)
    gates.set(lotId, gate)
    return gate
  }
  const running = new Map<string, { manual: boolean; result: Promise<DispatchResult> }>()

  const onceNamed = async (lotId: string, manual: boolean): Promise<DispatchResult> => {
    let tag = idTag(lotId)
    const refuse = (
      reason: AtomicDispatchRefusal | 'lot_directive',
      why: string,
      notSent?: DispatchedWaveMember[]
    ): DispatchResult => {
      deps.journal(oneLine(`${tag} not sent: ${why}`))
      return { sent: false, delivery: 'not-sent', reason, ...(notSent ? { notSent } : {}) }
    }
    try {
      const run = await deps.openRun()
      const port = run.port
      const gate = gateOf(lotId)
      const early = await gate.beforeDispatch(port, manual, (members) => deps.track(lotId, members))
      if (early) return early
      tag = await lotTag(lotId, run.lotName, deps)
      if (port?.capability.lots !== 1) return refuse('lot_execution_not_started', 'this broker takes no lot send')
      if (port.runRef === null) return refuse('lot_execution_unproven', 'this window has no live run for its group')
      const state = await run.state(lotId)
      if (state.branches?.quarantined) return refuse('lot_quarantined', QUARANTINED)
      if (!state.execution && !manual) return refuse('lot_execution_not_started', 'only the operator starts a lot')
      if (!manual && state.execution?.state !== 'running') {
        return refuse('lot_execution_interrupted', 'its execution is interrupted until the operator resumes it')
      }
      if (state.execution && state.branches?.suspended === true) return refuse('lot_execution_concurrent', BRANCHES_UNCONFIRMED)
      const lot: AtomicDispatchLot = state.execution
        ? { lot_id: lotId, epoch: state.execution.epoch }
        : { lot_id: lotId, epoch: null, closed_epoch: state.closed_epoch }
      const items = overlayLotQueue(await run.list(), state.queue)
      const byId = new Map(items.map((i) => [i.id, i]))
      const wave = (wavesOf(queuedItems(items))[0] ?? []).map((id) => byId.get(id)!)
      if (wave.length === 0) return { sent: false, reason: 'empty-queue' }
      const { directives, normal } = splitWave(wave)
      if (directives.length > 0) {
        const named = directives.map((d) => `"${d.title}"`).join(', ')
        return refuse(
          'lot_directive',
          `its head wave holds a directive card (${named}), which a lot send does not carry`,
          wave.map(toMember)
        )
      }
      const { result, dispatched, pending } = await dispatchWaveAtomic(normal, {
        port,
        lot,
        target: deps.target,
        reread: async () => headNormalMembers(overlayLotQueue(await run.list(), (await run.state(lotId)).queue)),
        journal: (line) => deps.journal(oneLine(`${tag}: ${line}`)),
        warn: (line) => deps.warn(oneLine(`${tag}: ${line}`))
      })
      gate.remember(pending && { ...pending, label: `${tag}: ` })
      deps.track(lotId, dispatched.map(toMember))
      return result
    } catch (e) {
      deps.traceError(`dispatch of ${tag} failed`, e)
      deps.reportError(`dispatch of ${tag} failed, detail in the Deck log file`, undefined)
      return { sent: false, reason: 'error' }
    }
  }

  const once = async (manual: boolean): Promise<DispatchResult> => {
    const executedDirectives: DirectiveDispatch[] = []
    const announcedMembers: DispatchedWaveMember[] = []
    // Attached to every exit; each half stays absent when empty, so a dispatch
    // that executed no directive or announced nothing keeps its plain shape.
    const withReports = (r: DispatchResult): DispatchResult => ({
      ...r,
      ...(executedDirectives.length > 0 ? { directives: executedDirectives } : {}),
      ...(announcedMembers.length > 0 ? { dispatched: announcedMembers } : {})
    })
    try {
      const run = await deps.openRun()
      const port = run.port
      const gate = gateOf(DEFAULT_ROADMAP_LOT_ID)
      const early = await gate.beforeDispatch(port, manual, (members) =>
        deps.track(DEFAULT_ROADMAP_LOT_ID, members)
      )
      if (early) return withReports(early)
      // Directive-only waves drain first; the guard bounds the loop should a done-write fail to advance it.
      for (let guard = 0; guard < 64; guard++) {
        const items = await run.list()
        const waveIds = wavesOf(queuedItems(items))[0]
        if (!waveIds || waveIds.length === 0) return withReports({ sent: false, reason: 'empty-queue' })
        const byId = new Map(items.map((i) => [i.id, i]))
        const wave = waveIds.map((id) => byId.get(id)).filter((i): i is RoadmapItem => i !== undefined)
        const { directives, normal } = splitWave(wave)
        executedDirectives.push(...(await runDirectiveWave(directives, run.directives)))
        if (normal.length === 0) continue
        const { result, dispatched, failed, pending } = await dispatchWave(normal, {
          atomic: port
            ? {
                port,
                target: deps.target,
                reread: async () => headNormalMembers(await run.list()),
                journal: deps.journal,
                warn: deps.warn
              }
            : null,
          legacy: run.legacy,
          trace: deps.trace
        })
        gate.remember(pending)
        // The same `dispatched` array feeds the barrier and the outcome reported to a
        // requesting agent, so the two can never name different cards.
        deps.track(DEFAULT_ROADMAP_LOT_ID, dispatched.map(toMember))
        announcedMembers.push(...dispatched.map(toMember))
        for (const { item, error } of failed) {
          deps.reportError(`wave member "${item.title}" failed to unqueue, not tracked`, error)
        }
        return withReports(result)
      }
      return withReports({ sent: false, reason: 'error' })
    } catch (e) {
      deps.reportError('dispatch failed', e)
      return withReports({ sent: false, reason: 'error' })
    }
  }

  const start = (manual: boolean, lotId: string): Promise<DispatchResult> =>
    isNamedRoadmapLot(lotId) ? onceNamed(lotId, manual) : once(manual)

  const hold = (lotId: string, manual: boolean, work: Promise<DispatchResult>): Promise<DispatchResult> => {
    const entry = {
      manual,
      result: work.finally(() => {
        if (running.get(lotId) === entry) running.delete(lotId)
      })
    }
    running.set(lotId, entry)
    return entry.result
  }

  // An 'error' may follow an announce that reached the lead, so it is never replayed.
  const didNothing = (r: DispatchResult): boolean =>
    !r.sent && r.delivery !== 'unknown' && r.reason !== 'error' && !r.directives?.length

  return {
    dispatch: (manual, lotId = DEFAULT_ROADMAP_LOT_ID) => {
      const current = running.get(lotId)
      if (!current) return hold(lotId, manual, start(manual, lotId))
      if (!manual || current.manual) return current.result
      return hold(lotId, true, current.result.then((r) => (didNothing(r) ? start(true, lotId) : r)))
    },
    inFlight: (lotId = DEFAULT_ROADMAP_LOT_ID) => running.has(lotId)
  }
}

/** What one assignment uses: all derived from a single endpoint and project key, resolved once. */
export interface AssignRun {
  port: AtomicPort | null
  read: AssignDeps['read']
  announce: AssignDeps['announce']
  write: AssignDeps['write']
  state: DispatchRun['state']
  lotName: DispatchRun['lotName']
}

export interface AssignerDeps {
  /** Called once per assignment; rejects when the capability cannot be read. */
  openRun: () => Promise<AssignRun>
  journal: AssignDeps['journal']
  warn: AssignDeps['warn']
  reportError: AssignDeps['reportError']
  traceError: AssignDeps['traceError']
  trace: (line: string) => void
}

/** `local`: the call came from the Deck window itself, not from a paired companion. */
export type Assigner = (id: string, peerId: string, local: boolean) => Promise<AssignResult>

export function registerAssignChannel(
  regHandle: (channel: string, fn: (event: unknown, id: string, peerId: string) => unknown) => void,
  isLocal: (event: unknown) => boolean,
  assign: Assigner
): void {
  regHandle('roadmap:assign', (event, id, peerId) => assign(id, peerId, isLocal(event)))
}

/** Capability first: a broker whose capability cannot be read gets no assignment in either order. */
export function createAssigner(deps: AssignerDeps): Assigner {
  const gate = createAssignGate(deps.journal)
  return async (id, peerId, local) => {
    let run: AssignRun
    try {
      run = await deps.openRun()
    } catch (e) {
      const what = 'assign: the broker capability could not be read, nothing was sent'
      deps.traceError(what, e)
      deps.reportError(`${what}, detail in the Deck log file`, undefined)
      return { sent: false, reason: 'error' }
    }
    if (!run.port) deps.trace('broker serves no atomic dispatch: the assignment is announced before its card is written (previous order)')
    return runAssign(id, peerId, {
      read: run.read,
      announce: run.announce,
      write: run.write,
      lotState: run.state,
      lotName: run.lotName,
      local,
      atomic: run.port,
      gate,
      journal: deps.journal,
      warn: deps.warn,
      reportError: deps.reportError,
      traceError: deps.traceError
    })
  }
}

/** A call made while a poll runs shares it: two polls could serve one request twice. */
export function createDispatchRequestPoller(deps: {
  run: () => Promise<void>
  reportFailure: (error: unknown) => void
}): () => Promise<void> {
  const failures = createFailureReporter(deps.reportFailure)
  let current: Promise<void> | null = null
  const poll = async (): Promise<void> => {
    try {
      await deps.run()
      failures.recovered()
    } catch (e) {
      failures.failed(e)
    }
  }
  return () => {
    current ??= poll().finally(() => {
      current = null
    })
    return current
  }
}
