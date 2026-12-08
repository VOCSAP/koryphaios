// Pure model of named lots processed on brokers that cannot reach each other:
// identities, frozen bases, how two branches compare and what a mutation written
// over those bases would change. No I/O, no authority.

import {
  DEFAULT_ROADMAP_LOT_ID,
  ROADMAP_ID_REGEX,
  ROADMAP_LOT_AUTHOR_REGEX,
  ROADMAP_LOT_COLOR_COUNT,
  ROADMAP_LOT_NAME_MAX,
  isNamedRoadmapLot,
  type RoadmapLot,
} from "./roadmap-lot.ts";
import {
  QUEUE_DELTA_MAX_IDS,
  QUEUE_DELTA_MAX_OPS,
  applyLotQueueDelta,
  canonicalLotQueueDelta,
  diffToDeltaOps,
  lotQueueDeltaCardIds,
  lotQueueDeltaLots,
  lotQueueDeltaMovedIds,
  parseLotQueueOps,
  wavesToRanks,
  type LotQueueDeltaOp,
  type QueueDeltaOp,
} from "./roadmap-queue-delta.ts";
import { projectKeyCaseRefusal, validateProjectKey } from "./project-key-rules.ts";
import { isValidQueueRank } from "./roadmap-queue.ts";
import type { LotExecutionState, LotInterruptionReason } from "./roadmap-execution.ts";
import type {
  RoadmapLotCardPlace,
  RoadmapLotConflictDetail,
  RoadmapLotConflictEffects,
  RoadmapLotConflictSummary,
  RoadmapLotDefaultQueue,
  RoadmapLotDefaultQueueOmission,
  RoadmapLotEffectExecution,
  RoadmapLotEffectSend,
  RoadmapLotEffectsOmission,
  RoadmapLotMutationResponse,
  RoadmapLotTombstone,
  RoadmapLotUpstreamRev,
  RoadmapSyncPullResponse,
  RoadmapSyncRow,
} from "./types.ts";

/** A broker's persistent identity. */
export const BROKER_ID_REGEX = /^[A-Za-z0-9-]{8,64}$/;

/** The id a sender gives one mutation or one resolution, repeated on each retry. */
export const QUEUE_MUTATION_ID_REGEX = /^[A-Za-z0-9-]{8,64}$/;

/** Two creations are two lots, whatever their names. */
export interface LotRef {
  project_key: string;
  lot_id: string;
}

/** `execution_ref` names one execution on every broker; `epoch` counts on its origin alone. */
export interface ExecutionIdentity extends LotRef {
  execution_ref: string;
  origin_broker_id: string;
  epoch: number;
}

/** One card sent twice under two keys is two effects. */
export interface SendKey {
  origin_broker_id: string;
  operator_id: string;
  operation_id: string;
  card_id: string;
}

/** A mutation over several lots has this one identity. */
export interface MutationKey {
  origin_broker_id: string;
  project_key: string;
  mutation_id: string;
}

/** What a start knew: having seen a fact is not recognising an execution as closed. */
export interface StartFrontier {
  seen_facts: readonly string[];
  /** Ids of the `close` facts this start takes as its predecessors. */
  accepted_closed_predecessors: readonly string[];
}

interface LotFactBase extends LotRef {
  fact_id: string;
  origin_broker_id: string;
  execution_ref: string;
  parents: readonly string[];
}

/** A fact is public: each kind carries the listed payload keys and no other. */
export type LotStartFact = LotFactBase & {
  kind: "start";
  frontier: StartFrontier;
  /** `started_at` is unattested; part of fact identity, but never used for branch ordering, branch digest or confirmation. */
  payload: { epoch: number; started_at?: string };
};

export type LotFact =
  | LotStartFact
  | (LotFactBase & { kind: "send"; payload: { operator_id: string; operation_id: string; card_id: string } })
  | (LotFactBase & { kind: "settle"; payload: { sends: readonly SendKey[] } })
  /** The send whose card was taken. */
  | (LotFactBase & { kind: "claim"; payload: SendKey })
  | (LotFactBase & { kind: "interrupt"; payload: { reason: LotInterruptionReason } })
  | (LotFactBase & { kind: "close"; payload: Record<string, never> });

const sortedSet = (ids: readonly string[]): string[] => [...new Set(ids)].sort();

const FACT_KEYS = [
  "fact_id",
  "origin_broker_id",
  "project_key",
  "lot_id",
  "execution_ref",
  "kind",
  "parents",
  "payload",
];
const SEND_KEYS = ["origin_broker_id", "operator_id", "operation_id", "card_id"];
const PAYLOAD_KEYS: Record<LotFact["kind"], readonly string[]> = {
  start: ["epoch", "started_at"],
  interrupt: ["reason"],
  close: [],
  send: ["operator_id", "operation_id", "card_id"],
  claim: SEND_KEYS,
  settle: ["sends"],
};
const INTERRUPTION_REASONS: Record<LotInterruptionReason, true> = {
  "run-ended": true,
  "controller-gone": true,
  "controller-silent": true,
};

/** An unlisted key is where a credential would travel, so it refuses the fact. */
function exactly(value: unknown, keys: readonly string[], where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${where} must be an object`);
  }
  const extra = Object.keys(value).find((key) => !keys.includes(key));
  if (extra !== undefined) throw new TypeError(`${where} takes no key '${extra.slice(0, 64)}'`);
  return value as Record<string, unknown>;
}

function text(value: unknown, where: string): string {
  if (typeof value !== "string") throw new TypeError(`${where} must be a string`);
  return value;
}

function list(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${where} must be an array`);
  return value;
}

function idSet(value: unknown, where: string): string[] {
  const ids = list(value, where);
  if (ids.length > LOT_FRONTIER_MAX) throw new TypeError(`${where} holds more than ${LOT_FRONTIER_MAX} ids`);
  return sortedSet(ids.map((id) => text(id, where)));
}

function canonicalPayload(kind: LotFact["kind"], raw: unknown): object {
  const payload = exactly(raw, PAYLOAD_KEYS[kind], `${kind} payload`);
  if (kind === "start") {
    // JSON writes NaN and Infinity as null, which would give two contents one text.
    if (!Number.isSafeInteger(payload.epoch)) throw new TypeError("epoch must be a finite integer");
    // A start stored without a date keeps its text, so that its fingerprint holds.
    if (payload.started_at === undefined) return { epoch: payload.epoch };
    return { epoch: payload.epoch, started_at: readDate(payload.started_at, "started_at") };
  }
  if (kind === "send") {
    return {
      operator_id: text(payload.operator_id, "operator_id"),
      operation_id: text(payload.operation_id, "operation_id"),
      card_id: text(payload.card_id, "card_id"),
    };
  }
  if (kind === "claim") return Object.fromEntries(SEND_KEYS.map((key) => [key, text(payload[key], key)]));
  if (kind === "interrupt") {
    const reason = text(payload.reason, "reason");
    if (!Object.hasOwn(INTERRUPTION_REASONS, reason)) throw new TypeError("an interruption takes a listed reason");
    return { reason };
  }
  if (kind !== "settle") return {};
  const sends = list(payload.sends, "sends").map((entry) => {
    const send = exactly(entry, SEND_KEYS, "settled send");
    return JSON.stringify(SEND_KEYS.map((key) => text(send[key], key)));
  });
  return { sends: sortedSet(sends) };
}

/**
 * The text a fact's fingerprint is taken over. Throws a TypeError on an unknown
 * kind, an unlisted key at any level, or a value of another type.
 */
export function canonicalLotFact(fact: LotFact): string {
  const { kind } = fact;
  if (!Object.hasOwn(PAYLOAD_KEYS, kind)) throw new TypeError(`unknown fact kind '${kind}'`);
  const raw = exactly(fact, kind === "start" ? [...FACT_KEYS, "frontier"] : FACT_KEYS, "fact");
  const frontier =
    fact.kind === "start"
      ? exactly(fact.frontier, ["seen_facts", "accepted_closed_predecessors"], "frontier")
      : null;
  return JSON.stringify({
    fact_id: text(raw.fact_id, "fact_id"),
    origin_broker_id: text(raw.origin_broker_id, "origin_broker_id"),
    project_key: text(raw.project_key, "project_key"),
    lot_id: text(raw.lot_id, "lot_id"),
    execution_ref: text(raw.execution_ref, "execution_ref"),
    kind,
    parents: idSet(raw.parents, "parents"),
    frontier: frontier && {
      seen_facts: idSet(frontier.seen_facts, "seen_facts"),
      accepted_closed_predecessors: idSet(frontier.accepted_closed_predecessors, "accepted_closed_predecessors"),
    },
    payload: canonicalPayload(kind, raw.payload),
  });
}

const LOT_FACT_TEXT_MAX = 65_536;

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).length;

function readProjectKey(value: unknown): string {
  const key = text(value, "project_key");
  const check = validateProjectKey(key);
  if (!check.ok) throw new TypeError(`project_key is invalid (${check.reason})`);
  const refusal = projectKeyCaseRefusal(key);
  if (refusal) throw new TypeError(refusal);
  return key;
}

/**
 * A fact as another broker sends it, judged on its shape, its size and its
 * identifiers, with the text its fingerprint is taken over. Throws TypeError.
 */
export function readWireLotFact(raw: unknown): { fact: LotFact; text: string } {
  const canonical = canonicalLotFact(raw as LotFact);
  // The canonical text deduplicates id lists, which are stored and served as sent.
  if ([canonical, JSON.stringify(raw)].some((form) => utf8Bytes(form) > LOT_FACT_TEXT_MAX)) {
    throw new TypeError("the fact is too large");
  }
  const fact = raw as LotFact;
  readProjectKey(fact.project_key);
  const ids = [
    fact.fact_id,
    fact.lot_id,
    fact.execution_ref,
    ...fact.parents,
    ...(fact.kind === "start" ? [...fact.frontier.seen_facts, ...fact.frontier.accepted_closed_predecessors] : []),
  ];
  if (!ids.every((id) => ROADMAP_ID_REGEX.test(id))) throw new TypeError("an identifier is malformed");
  if (!isNamedRoadmapLot(fact.lot_id)) throw new TypeError("lot_id must name a lot other than the default one");
  if (!BROKER_ID_REGEX.test(fact.origin_broker_id)) throw new TypeError("origin_broker_id is malformed");
  return { fact, text: canonical };
}

/** `diverged` keeps both copies: a held fact is never replaced. */
export function judgeFact(heldFingerprint: string | null, incoming: string): "new" | "replay" | "diverged" {
  if (heldFingerprint === null) return "new";
  return heldFingerprint === incoming ? "replay" : "diverged";
}

/** Throws on the default lot, whose id every broker shares. */
export function lotKey(ref: LotRef): string {
  if (!isNamedRoadmapLot(ref.lot_id)) throw new RangeError(`not a named lot: ${ref.lot_id}`);
  return JSON.stringify([ref.project_key, ref.lot_id]);
}

const sameCreation = (a: { created_by: string; created_at: string }, b: { created_by: string; created_at: string }) =>
  a.created_by === b.created_by && a.created_at === b.created_at;

/** Lots of both sides by identity. One id with two creations keeps `a`'s and is listed. */
export function unionLots(
  a: readonly RoadmapLot[],
  b: readonly RoadmapLot[]
): { lots: RoadmapLot[]; identity_conflicts: LotRef[] } {
  const lots = new Map<string, RoadmapLot>();
  const clashes = new Map<string, LotRef>();
  for (const lot of [...a, ...b]) {
    const ref = { project_key: lot.project_key, lot_id: lot.id };
    const key = lotKey(ref);
    const held = lots.get(key);
    if (!held) lots.set(key, lot);
    else if (!sameCreation(held, lot)) clashes.set(key, ref);
  }
  return { lots: [...lots.values()], identity_conflicts: [...clashes.values()] };
}

export interface LotSnapshot {
  name: string;
  color: number | null;
  closed_at: string | null;
  created_by: string;
  created_at: string;
  /** Every card of the lot, queued or not. */
  members: readonly string[];
  waves: readonly (readonly string[])[];
  /** Executions of the lot known when the snapshot was taken. */
  execution_refs: readonly string[];
}

export interface UpstreamLotSnapshot {
  upstream_rev: number;
  snapshot: LotSnapshot;
}

export type LotBase = { kind: "new" } | ({ kind: "known" } & UpstreamLotSnapshot);

export interface LotSyncState {
  ref: LotRef;
  /** What the first pending gesture saw. Null is an unknown base, never an empty lot. */
  base: LotBase | null;
  /** The pending local proposal; null while the lot is clean. */
  local: LotSnapshot | null;
  /** Upstream state set aside while the lot is not clean. */
  remote: UpstreamLotSnapshot | null;
  /** The upstream conflict holding the lot, null outside one. */
  conflict_id: string | null;
}

/** Records a local gesture: the first one freezes `seen`, the later ones keep that base. */
export function freezeBase(state: LotSyncState, seen: LotBase | null, proposal: LotSnapshot): LotSyncState {
  return state.local === null ? { ...state, base: seen, local: proposal } : { ...state, local: proposal };
}

/** A lot is clean with no pending proposal and no conflict; otherwise its base stays where it is. */
export function adoptPull(state: LotSyncState, remote: UpstreamLotSnapshot): LotSyncState {
  return state.local === null && state.conflict_id === null
    ? { ...state, base: { kind: "known", ...remote }, remote: null }
    : { ...state, remote };
}

/** `pending` is the proposal left by the gestures made after the acknowledged one, null when there is none. */
export function adoptAck(state: LotSyncState, accepted: UpstreamLotSnapshot, pending: LotSnapshot | null): LotSyncState {
  const acked: LotSyncState = { ...state, base: { kind: "known", ...accepted }, local: pending, remote: null };
  return state.remote && state.remote.upstream_rev > accepted.upstream_rev ? adoptPull(acked, state.remote) : acked;
}

/** Waves in order, members of a wave as a set; ranks play no part. */
export function normalizeWaves(waves: readonly (readonly string[])[]): string[][] {
  return waves.filter((wave) => wave.length > 0).map(sortedSet);
}

export function samePlan(a: readonly (readonly string[])[], b: readonly (readonly string[])[]): boolean {
  return JSON.stringify(normalizeWaves(a)) === JSON.stringify(normalizeWaves(b));
}

/** The plan of a lot as a confirmation signs it: its cards and its waves in order, no name, colour or execution. */
export function lotPlanText(plan: Pick<LotSnapshot, "members" | "waves">): string {
  return JSON.stringify({ members: sortedSet(plan.members), waves: normalizeWaves(plan.waves) });
}

/**
 * Whether a change of work decided over `seen`, a base of lot `seenLotId`, still stands on the card's lot `lotId`
 * as `current` holds it: the card's lot, the lot's closure, its members and its waves. The coordination revision
 * is not compared, since every fact of the lot moves it; name, color and executions steer no card's work.
 */
export function lotStructureHolds(
  seenLotId: string,
  seen: LotBase | null,
  lotId: string,
  current: LotSnapshot | null
): boolean {
  if (seen?.kind !== "known" || current === null || seenLotId !== lotId) return false;
  const was = seen.snapshot;
  return (
    was.closed_at === current.closed_at &&
    JSON.stringify(sortedSet(was.members)) === JSON.stringify(sortedSet(current.members)) &&
    samePlan(was.waves, current.waves)
  );
}

export type LotConflictReason =
  | "identity"
  | "unknown_base"
  | "remote_absent"
  | "closed_vs_work"
  | "name"
  | "color"
  | "closure"
  | "membership"
  | "waves"
  | "purged"
  | "open_execution"
  | "open_send"
  | "locked"
  | "card_state"
  | "source"
  | "default_queue";

/** `merged` takes changes from both sides, so neither side holds it yet. */
export type LotComparison =
  | { outcome: "same" | "local" | "remote" }
  | { outcome: "merged"; merged: LotSnapshot }
  | { outcome: "conflict"; reasons: LotConflictReason[] };

/** Membership and order are one block: a wave plan means nothing over another set of cards. */
const sameBlock = (a: LotSnapshot, b: LotSnapshot): boolean =>
  JSON.stringify(sortedSet(a.members)) === JSON.stringify(sortedSet(b.members)) && samePlan(a.waves, b.waves);

function differences(a: LotSnapshot, b: LotSnapshot): LotConflictReason[] {
  const found: LotConflictReason[] = [];
  if (a.name !== b.name) found.push("name");
  if (a.color !== b.color) found.push("color");
  if ((a.closed_at === null) !== (b.closed_at === null)) found.push("closure");
  if (JSON.stringify(sortedSet(a.members)) !== JSON.stringify(sortedSet(b.members))) found.push("membership");
  if (!samePlan(a.waves, b.waves)) found.push("waves");
  return found;
}

/** The side whose value stands against `seen`, null when the two sides changed it differently. */
function threeWay(
  seen: LotSnapshot,
  local: LotSnapshot,
  remote: LotSnapshot,
  same: (a: LotSnapshot, b: LotSnapshot) => boolean
): LotSnapshot | null {
  if (same(local, remote) || same(remote, seen)) return local;
  return same(local, seen) ? remote : null;
}

/** Names the side already holding `result` and every execution of both; else the result is a merge. */
function settle(result: LotSnapshot, local: LotSnapshot, remote: LotSnapshot): LotComparison {
  const execution_refs = sortedSet([...local.execution_refs, ...remote.execution_refs]);
  const holds = (side: LotSnapshot) =>
    differences(result, side).length === 0 && execution_refs.every((ref) => side.execution_refs.includes(ref));
  if (holds(local)) return { outcome: holds(remote) ? "same" : "local" };
  return holds(remote) ? { outcome: "remote" } : { outcome: "merged", merged: { ...result, execution_refs } };
}

/**
 * Three-way: name and colour merge field by field, members and waves as one
 * block, executions accumulate, and a closure facing any change of the other
 * side conflicts. A reference the closed side lists is no new work, yet may name
 * a run it only observed: the caller still judges the causality of starts, and
 * checks open executions and sends before applying a closure.
 */
export function compareLot(base: LotBase | null, local: LotSnapshot, remote: LotSnapshot | null): LotComparison {
  const conflict = (...reasons: LotConflictReason[]): LotComparison => ({ outcome: "conflict", reasons });
  if (remote === null) {
    return base?.kind === "new" ? { outcome: "local" } : conflict(base ? "remote_absent" : "unknown_base");
  }
  if (!sameCreation(local, remote)) return conflict("identity");
  const apart = differences(local, remote);
  if (base?.kind !== "known") {
    if (apart.length === 0) return settle(remote, local, remote);
    return conflict(base ? "identity" : "unknown_base", ...apart);
  }
  const seen = base.snapshot;
  const localClosed = local.closed_at !== null;
  const remoteClosed = remote.closed_at !== null;
  if (seen.closed_at !== null && !(localClosed && remoteClosed)) return conflict("closure");
  if (localClosed !== remoteClosed) {
    const [shut, open] = localClosed ? [local, remote] : [remote, local];
    const worked = open.execution_refs.some(
      (ref) => !seen.execution_refs.includes(ref) && !shut.execution_refs.includes(ref)
    );
    if (!worked && differences(seen, open).length === 0) return settle(shut, local, remote);
    return worked ? conflict("closed_vs_work", ...apart) : conflict(...apart);
  }
  const named = threeWay(seen, local, remote, (a, b) => a.name === b.name);
  const coloured = threeWay(seen, local, remote, (a, b) => a.color === b.color);
  const planned = threeWay(seen, local, remote, sameBlock);
  if (!named || !coloured || !planned) {
    const diverged = (reason: LotConflictReason) =>
      reason === "name" ? !named : reason === "color" ? !coloured : !planned;
    return conflict(...apart.filter(diverged));
  }
  const result = { ...remote, name: named.name, color: coloured.color, members: planned.members, waves: planned.waves };
  return settle(result, local, remote);
}

export interface LotConflict {
  conflict_id: string;
  project_key: string;
  revision: number;
  /** One arbitration covers every lot a mutation ties together. */
  lot_ids: string[];
  card_ids: string[];
}

/** The seed lots and every lot tied to them through the mutations of one project, sorted. */
export function linkedLots(
  mutations: readonly { lot_ids: readonly string[] }[],
  seed: readonly string[]
): string[] {
  const linked = new Set(seed);
  let size = -1;
  while (size !== linked.size) {
    size = linked.size;
    for (const { lot_ids } of mutations) {
      if (lot_ids.some((id) => linked.has(id))) for (const id of lot_ids) linked.add(id);
    }
  }
  return [...linked].sort();
}

type Lineage = { executions: Set<string>; complete: boolean };

/**
 * The executions a start follows through recognised closures, and whether every fact it rests on is held.
 * `walked` keeps the finished lineage of each start, which a later walk reaching it takes whole.
 */
function predecessorsOf(
  start: LotStartFact,
  facts: ReadonlyMap<string, LotFact>,
  startsOf: StartsByExecution,
  walked: Map<string, Lineage> = new Map()
): Lineage {
  const executions = new Set<string>();
  let complete = true;
  const held = (ids: readonly string[]) => ids.every((id) => facts.has(id));
  const pending = [start];
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (!held(next.parents) || !held(next.frontier.seen_facts)) complete = false;
    for (const id of next.frontier.accepted_closed_predecessors) {
      const closure = facts.get(id);
      if (!closure || !held(closure.parents)) complete = false;
      if (closure?.kind !== "close" || executions.has(closure.execution_ref)) continue;
      executions.add(closure.execution_ref);
      const earlier = startsOf.get(closure.execution_ref) ?? [];
      if (earlier.length === 0) complete = false;
      for (const before of earlier) {
        const known = walked.get(before.fact_id);
        if (known === undefined) {
          pending.push(before);
          continue;
        }
        for (const ref of known.executions) executions.add(ref);
        if (!known.complete) complete = false;
      }
    }
  }
  const lineage = { executions, complete };
  walked.set(start.fact_id, lineage);
  return lineage;
}

export type StartRelation = "same" | "a_after_b" | "b_after_a" | "concurrent" | "awaiting_parents";

/** Causality between two starts of one lot, from their frontiers; epochs and dates play no part. */
export function relateStarts(a: LotStartFact, b: LotStartFact, facts: ReadonlyMap<string, LotFact>): StartRelation {
  if (a.execution_ref === b.execution_ref) return "same";
  const startsOf = startsByExecution(facts);
  const beforeA = predecessorsOf(a, facts, startsOf);
  const beforeB = predecessorsOf(b, facts, startsOf);
  if (!beforeA.complete || !beforeB.complete) return "awaiting_parents";
  if (beforeA.executions.has(b.execution_ref)) return "a_after_b";
  return beforeB.executions.has(a.execution_ref) ? "b_after_a" : "concurrent";
}

const isStart = (fact: LotFact): fact is LotStartFact => fact.kind === "start";

type StartsByExecution = ReadonlyMap<string, readonly LotStartFact[]>;

function startsByExecution(facts: ReadonlyMap<string, LotFact>): StartsByExecution {
  const index = new Map<string, LotStartFact[]>();
  for (const fact of facts.values()) {
    if (!isStart(fact)) continue;
    const starts = index.get(fact.execution_ref);
    if (starts) starts.push(fact);
    else index.set(fact.execution_ref, [fact]);
  }
  return index;
}

export interface LotBranches {
  /** The executions that neither follow nor precede some other one, sorted. */
  executions: string[];
  /** Those resting on a fact not held, of which nothing is concluded, sorted. */
  awaiting: string[];
  /** The text a digest of the concurrent executions is taken over. */
  digest_text: string;
}

/** The concurrent executions of one lot, from the facts held of it. */
export function concurrentLotBranches(facts: ReadonlyMap<string, LotFact>): LotBranches {
  const startsOf = startsByExecution(facts);
  const walked = new Map<string, Lineage>();
  const lineages = [...facts.values()]
    .filter(isStart)
    .map((start) => ({ ref: start.execution_ref, ...predecessorsOf(start, facts, startsOf, walked) }));
  const whole = lineages.filter((lineage) => lineage.complete);
  const apart = whole.filter((a) =>
    whole.some((b) => a.ref !== b.ref && !a.executions.has(b.ref) && !b.executions.has(a.ref))
  );
  const executions = sortedSet(apart.map((lineage) => lineage.ref));
  const awaiting = sortedSet(lineages.filter((lineage) => !lineage.complete).map((lineage) => lineage.ref));
  return { executions, awaiting, digest_text: JSON.stringify(executions) };
}

// --- Writing facts: what a new one cites, and the ones made from stored rows ---

/** The most facts one list of a new fact cites: a start this wide in all three lists stays under a fact's text. */
export const LOT_FRONTIER_MAX = 256;

export type LotCitation = { ok: true; ids: string[] } | { ok: false; code: "frontier_too_wide"; count: number };

/** A list past the bound is refused whole: cut, it would say less than its writer saw. */
const citation = (ids: readonly string[]): LotCitation =>
  ids.length > LOT_FRONTIER_MAX
    ? { ok: false, code: "frontier_too_wide", count: ids.length }
    : { ok: true, ids: sortedSet(ids) };

const citedBy = (fact: LotFact): readonly string[] =>
  isStart(fact)
    ? [...fact.parents, ...fact.frontier.seen_facts, ...fact.frontier.accepted_closed_predecessors]
    : fact.parents;

/** The facts of these that none of the others cites: what a fact written over them cites in turn. */
export function lotFactHeads(facts: readonly LotFact[]): LotCitation {
  const cited = new Set(facts.flatMap(citedBy));
  return citation(facts.map((fact) => fact.fact_id).filter((id) => !cited.has(id)));
}

/**
 * What a new start cites over the facts held of its lot. `accepted` names the closures it takes as
 * predecessors, which having seen them does not do; one an other accepted closure already follows is left
 * out. Throws TypeError on a name that is no held closure.
 */
export function lotStartFrontier(
  facts: ReadonlyMap<string, LotFact>,
  accepted: readonly string[]
): { ok: true; parents: string[]; frontier: StartFrontier } | Extract<LotCitation, { ok: false }> {
  const heads = lotFactHeads([...facts.values()]);
  if (!heads.ok) return heads;
  const closures = sortedSet(accepted).map((id) => {
    const closure = facts.get(id);
    if (closure?.kind !== "close") throw new TypeError(`'${id}' is no held closure`);
    return closure;
  });
  const closed = new Set(closures.map((closure) => closure.execution_ref));
  const startsOf = startsByExecution(facts);
  const walked = new Map<string, Lineage>();
  const followed = new Set(
    [...facts.values()]
      .filter(isStart)
      .filter((start) => closed.has(start.execution_ref))
      .flatMap((start) => [...predecessorsOf(start, facts, startsOf, walked).executions])
  );
  const latest = citation(closures.filter((c) => !followed.has(c.execution_ref)).map((c) => c.fact_id));
  if (!latest.ok) return latest;
  return {
    ok: true,
    parents: heads.ids,
    frontier: { seen_facts: heads.ids, accepted_closed_predecessors: latest.ids },
  };
}

/** One settlement waiting to become a fact, joined to the execution of its send. */
export interface PendingLotSettlement extends LotRef {
  execution_ref: string;
  operator_id: string;
  operation_id: string;
  card_id: string;
}

/** `writer` is the broker that settled the send, which is also the one that made it. */
export function settleFactFromRow(
  row: PendingLotSettlement,
  writer: { fact_id: string; origin_broker_id: string; parents: readonly string[] }
): LotFact {
  const { project_key, lot_id, execution_ref, operator_id, operation_id, card_id } = row;
  const { fact_id, origin_broker_id, parents } = writer;
  return {
    fact_id,
    origin_broker_id,
    project_key,
    lot_id,
    execution_ref,
    kind: "settle",
    parents,
    payload: { sends: [{ origin_broker_id, operator_id, operation_id, card_id }] },
  };
}

// --- Autonomous mutation: version 3 of the queue delta, carrying the bases it was written over ---

export type LotDeltaMeta =
  | { op: "create"; lot_id: string; name: string; color: number | null; created_by: string; created_at: string }
  | { op: "rename"; lot_id: string; name: string }
  | { op: "close"; lot_id: string; closed_at: string };

export interface LotDeltaEntry {
  lot_id: string;
  base: LotBase | null;
  /** Executions the proposal knows beyond its base. */
  execution_refs: string[];
}

export interface AutonomousDelta {
  /** The named lots the mutation touches. */
  lots: LotDeltaEntry[];
  /** Null when the default queue is untouched; the revision is given when one of its ranks may change. */
  default_queue: { expected_queue_rev?: number } | null;
  meta: LotDeltaMeta[];
  ops: LotQueueDeltaOp[];
}

export interface AutonomousDeltaParseError {
  ok: false;
  code: "malformed" | "too_large";
  error: string;
  op_index?: number;
  meta_index?: number;
}

const META_KEYS: Record<LotDeltaMeta["op"], readonly string[]> = {
  create: ["op", "lot_id", "name", "color", "created_by", "created_at"],
  rename: ["op", "lot_id", "name"],
  close: ["op", "lot_id", "closed_at"],
};
const SNAPSHOT_KEYS = ["name", "color", "closed_at", "created_by", "created_at", "members", "waves", "execution_refs"];
const ISO_INSTANT_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/**
 * Executions one lot of an envelope lists, its base and its own together. An upstream takes no pushed start
 * past the same count, since a lot holding more would not fit an envelope.
 */
export const LOT_DELTA_EXECUTIONS_MAX = 500;
/** The start facts past which a broker starts and resumes no execution of a lot, whoever wrote them. */
export const LOT_EXECUTIONS_LOCAL_MAX = 200;

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function readId(value: unknown, where: string): string {
  const id = text(value, where);
  if (!ROADMAP_ID_REGEX.test(id)) throw new TypeError(`${where} is malformed`);
  return id;
}

function distinctIds(value: unknown, where: string): string[] {
  const ids = list(value, where).map((id) => readId(id, where));
  if (new Set(ids).size !== ids.length) throw new TypeError(`${where} names an id twice`);
  return ids;
}

function readName(value: unknown): string {
  const name = text(value, "name");
  if (!name || name !== name.trim() || name.length > ROADMAP_LOT_NAME_MAX) {
    throw new TypeError(`name must be 1 to ${ROADMAP_LOT_NAME_MAX} trimmed characters`);
  }
  return name;
}

function readColor(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= ROADMAP_LOT_COLOR_COUNT) {
    throw new TypeError("color is outside the palette");
  }
  return value;
}

/** True for the text `toISOString` writes alone, so that one instant has one text. */
export function isIsoInstant(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_INSTANT_REGEX.test(value)) return false;
  const instant = Date.parse(value);
  // A day its month lacks parses, then comes back as another date.
  return !Number.isNaN(instant) && new Date(instant).toISOString() === value;
}

function readDate(value: unknown, where: string): string {
  const date = text(value, where);
  if (!isIsoInstant(date)) throw new TypeError(`${where} must be an ISO date as toISOString writes it`);
  return date;
}

function readAuthor(value: unknown): string {
  const author = text(value, "created_by");
  if (!ROADMAP_LOT_AUTHOR_REGEX.test(author)) throw new TypeError("created_by is malformed");
  return author;
}

function readSnapshot(raw: unknown): LotSnapshot {
  const o = exactly(raw, SNAPSHOT_KEYS, "snapshot");
  const members = distinctIds(o.members, "members");
  const rawWaves = list(o.waves, "waves");
  if (rawWaves.length > members.length) throw new TypeError("a snapshot holds more waves than members");
  const waves = rawWaves.map((wave) => distinctIds(wave, "wave"));
  // The canonical text drops an empty wave, so it would travel unhashed.
  if (waves.some((wave) => wave.length === 0)) throw new TypeError("a wave holds a card");
  const unranked = new Set(members);
  // Deleting as it goes refuses both a stranger and a card ranked twice.
  if (!waves.flat().every((id) => unranked.delete(id))) throw new TypeError("waves name members, each once");
  return {
    name: readName(o.name),
    color: readColor(o.color),
    closed_at: o.closed_at === null ? null : readDate(o.closed_at, "closed_at"),
    created_by: readAuthor(o.created_by),
    created_at: readDate(o.created_at, "created_at"),
    members,
    waves,
    execution_refs: distinctIds(o.execution_refs, "execution_refs"),
  };
}

function readBase(raw: unknown): LotBase | null {
  if (raw === null) return null;
  if ((raw as { kind?: unknown } | undefined)?.kind === "new") {
    exactly(raw, ["kind"], "base");
    return { kind: "new" };
  }
  const o = exactly(raw, ["kind", "upstream_rev", "snapshot"], "base");
  if (o.kind !== "known" || !isCount(o.upstream_rev)) {
    throw new TypeError("base must be null, new, or known at an upstream revision");
  }
  return { kind: "known", upstream_rev: o.upstream_rev, snapshot: readSnapshot(o.snapshot) };
}

function readMeta(raw: unknown): LotDeltaMeta {
  const op = (raw as { op?: unknown } | null)?.op;
  if (op !== "create" && op !== "rename" && op !== "close") throw new TypeError("meta takes create, rename or close");
  const o = exactly(raw, META_KEYS[op], op);
  const lot_id = readId(o.lot_id, "lot_id");
  if (!isNamedRoadmapLot(lot_id)) throw new TypeError("the default queue has no metadata");
  if (op === "rename") return { op, lot_id, name: readName(o.name) };
  if (op === "close") return { op, lot_id, closed_at: readDate(o.closed_at, "closed_at") };
  return {
    op,
    lot_id,
    name: readName(o.name),
    color: readColor(o.color),
    created_by: readAuthor(o.created_by),
    created_at: readDate(o.created_at, "created_at"),
  };
}

/**
 * Wire shape of a version 3 envelope. `lots` lists exactly what the operations
 * and the metadata touch, the default queue included; nothing is repaired.
 */
export function parseAutonomousDelta(
  rawLots: unknown,
  rawMeta: unknown,
  rawOps: unknown
): { ok: true; delta: AutonomousDelta } | AutonomousDeltaParseError {
  const refuse = (
    error: string,
    code: AutonomousDeltaParseError["code"] = "malformed",
    meta_index?: number
  ): AutonomousDeltaParseError => ({ ok: false, code, error, ...(meta_index === undefined ? {} : { meta_index }) });
  if (!Array.isArray(rawLots) || !Array.isArray(rawMeta) || !Array.isArray(rawOps)) {
    return refuse("lots, meta and ops must be arrays");
  }
  const changes = rawMeta.length + rawOps.length;
  if (changes === 0) return refuse("a mutation carries at least one operation or change");
  // One change touches two lots at most.
  if (changes > QUEUE_DELTA_MAX_OPS || rawLots.length > 2 * QUEUE_DELTA_MAX_OPS) {
    return refuse(`the mutation exceeds ${QUEUE_DELTA_MAX_OPS} operations and changes`, "too_large");
  }
  const parsed = parseLotQueueOps(rawOps);
  if (!parsed.ok) return parsed;
  const { ops } = parsed;
  let metaIndex: number | undefined;
  try {
    if (!lotQueueDeltaCardIds(ops).every((id) => ROADMAP_ID_REGEX.test(id))) {
      throw new TypeError("a card id is malformed");
    }
    const meta = rawMeta.map((raw, index) => {
      metaIndex = index;
      return readMeta(raw);
    });
    metaIndex = undefined;
    const lots: LotDeltaEntry[] = [];
    let defaultQueue: AutonomousDelta["default_queue"] = null;
    let listed = 0;
    for (const raw of rawLots as unknown[]) {
      if ((raw as { lot_id?: unknown } | null)?.lot_id === DEFAULT_ROADMAP_LOT_ID) {
        if (defaultQueue) throw new TypeError("the default queue is listed twice");
        const rev = exactly(raw, ["lot_id", "expected_queue_rev"], "default queue").expected_queue_rev;
        if (rev !== undefined && !isCount(rev)) throw new TypeError("expected_queue_rev must be a non-negative integer");
        defaultQueue = rev === undefined ? {} : { expected_queue_rev: rev };
        continue;
      }
      const o = exactly(raw, ["lot_id", "base", "execution_refs"], "lot");
      const lot_id = readId(o.lot_id, "lot_id");
      if (lots.some((lot) => lot.lot_id === lot_id)) throw new TypeError(`lot '${lot_id}' is listed twice`);
      const entry = { lot_id, base: readBase(o.base), execution_refs: distinctIds(o.execution_refs, "execution_refs") };
      const seen = entry.base?.kind === "known" ? entry.base.snapshot : null;
      if (sortedSet([...entry.execution_refs, ...(seen?.execution_refs ?? [])]).length > LOT_DELTA_EXECUTIONS_MAX) {
        return refuse(`lot '${lot_id}' lists more than ${LOT_DELTA_EXECUTIONS_MAX} executions`, "too_large");
      }
      listed += entry.execution_refs.length + (seen ? seen.members.length + seen.execution_refs.length : 0);
      lots.push(entry);
    }
    if (listed > QUEUE_DELTA_MAX_IDS) {
      return refuse(`the lots list more than ${QUEUE_DELTA_MAX_IDS} cards and executions`, "too_large");
    }
    const touched = sortedSet([...lotQueueDeltaLots(ops), ...meta.map((change) => change.lot_id)]);
    const named = [...lots.map((lot) => lot.lot_id), ...(defaultQueue ? [DEFAULT_ROADMAP_LOT_ID] : [])].sort();
    if (JSON.stringify(named) !== JSON.stringify(touched)) {
      throw new TypeError(`lots must list exactly the lots the mutation touches: ${touched.join(", ")}`);
    }
    for (const { lot_id, base } of lots) {
      const own = meta.filter((change) => change.lot_id === lot_id).map((change) => change.op);
      const creations = own.filter((op) => op === "create").length;
      if (creations !== (base?.kind === "new" ? 1 : 0) || (creations === 1 && own[0] !== "create")) {
        throw new TypeError(`lot '${lot_id}': a new base goes with one creation, written first`);
      }
      const closure = own.indexOf("close");
      if (closure !== -1 && closure !== own.length - 1) throw new TypeError(`lot '${lot_id}': nothing follows a closure`);
    }
    const reordersDefault = ops.some((op) => op.op !== "move_members" && op.lot_id === DEFAULT_ROADMAP_LOT_ID);
    if (reordersDefault && defaultQueue?.expected_queue_rev === undefined) {
      throw new TypeError("an operation on the default queue needs its expected_queue_rev");
    }
    return { ok: true, delta: { lots, default_queue: defaultQueue, meta, ops } };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return refuse(error.message, "malformed", metaIndex);
  }
}

const canonicalSnapshot = (snapshot: LotSnapshot): LotSnapshot => ({
  name: snapshot.name,
  color: snapshot.color,
  closed_at: snapshot.closed_at,
  created_by: snapshot.created_by,
  created_at: snapshot.created_at,
  members: sortedSet(snapshot.members),
  waves: normalizeWaves(snapshot.waves),
  execution_refs: sortedSet(snapshot.execution_refs),
});

function canonicalBase(base: LotBase | null): LotBase | null {
  if (base?.kind !== "known") return base && { kind: base.kind };
  return { kind: "known", upstream_rev: base.upstream_rev, snapshot: canonicalSnapshot(base.snapshot) };
}

/** A base judged again by the grammar it came in through, then rebuilt from the listed keys. Throws TypeError. */
export function canonicalLotBase(raw: unknown): LotBase | null {
  return canonicalBase(readBase(raw));
}

const canonicalMeta = (change: LotDeltaMeta) =>
  Object.fromEntries(META_KEYS[change.op].map((key) => [key, (change as unknown as Record<string, unknown>)[key]]));

/** The text a version 3 envelope is hashed over: bases and executions included, the order of sets ignored. */
export function canonicalAutonomousDelta(projectKey: string, delta: AutonomousDelta): string {
  const { ops } = JSON.parse(canonicalLotQueueDelta(projectKey, [], delta.ops)) as { ops: unknown[] };
  return JSON.stringify({
    v: 3,
    project_key: projectKey,
    lots: [...delta.lots]
      .sort((a, b) => (a.lot_id < b.lot_id ? -1 : 1))
      .map((lot) => ({
        lot_id: lot.lot_id,
        base: canonicalBase(lot.base),
        execution_refs: sortedSet(lot.execution_refs),
      })),
    default_queue: delta.default_queue && { expected_queue_rev: delta.default_queue.expected_queue_rev ?? null },
    meta: delta.meta.map(canonicalMeta),
    ops,
  });
}

// --- Writing a version 3 mutation on the broker where its gesture happens ---

/** The lots of an envelope as it lists them: the default queue beside the named ones. */
export const wireDeltaLots = (delta: Pick<AutonomousDelta, "lots" | "default_queue">): object[] => [
  ...delta.lots,
  ...(delta.default_queue ? [{ lot_id: DEFAULT_ROADMAP_LOT_ID, ...delta.default_queue }] : []),
];

/** One lot a gesture wrote, as it stood before and after. `before` is null for a lot the gesture made. */
export interface LotGestureLot {
  lot_id: string;
  before: LotSnapshot | null;
  after: LotSnapshot;
}

/**
 * The metadata changes and operations that turn each lot from `before` into
 * `after`, written so that they replay over `before`. `elsewhere` places the
 * cards no snapshot holds on one side: where each was, and where it is now.
 */
export function lotGestureDelta(
  lots: readonly LotGestureLot[],
  elsewhere: ReadonlyMap<string, { from: string | null; to: string | null }>
): { meta: LotDeltaMeta[]; ops: LotQueueDeltaOp[] } {
  const holders = (side: "before" | "after") =>
    new Map(lots.flatMap((lot) => (lot[side]?.members ?? []).map((id) => [id, lot.lot_id] as const)));
  const was = holders("before");
  const is = holders("after");
  const moves = new Map<string, { from: string | null; to: string | null; ids: string[] }>();
  for (const id of sortedSet([...was.keys(), ...is.keys(), ...elsewhere.keys()])) {
    // A named lot answers from its snapshot: a card it did not show comes from no lot.
    const outside = elsewhere.get(id)?.from ?? null;
    const from = was.get(id) ?? (isNamedRoadmapLot(outside) ? null : outside);
    const to = is.get(id) ?? elsewhere.get(id)?.to ?? null;
    if (from === to) continue;
    const key = JSON.stringify([from, to]);
    const move = moves.get(key);
    if (move) move.ids.push(id);
    else moves.set(key, { from, to, ids: [id] });
  }
  const meta: LotDeltaMeta[] = [];
  const ops: LotQueueDeltaOp[] = [...moves.values()].map(({ from, to, ids }) => ({ op: "move_members", ids, from, to }));
  for (const { lot_id, before, after } of lots) {
    if (before === null) {
      const { name, color, created_by, created_at } = after;
      meta.push({ op: "create", lot_id, name, color, created_by, created_at });
    } else if (before.name !== after.name) {
      meta.push({ op: "rename", lot_id, name: after.name });
    }
    if ((before?.closed_at ?? null) === null && after.closed_at !== null) {
      meta.push({ op: "close", lot_id, closed_at: after.closed_at });
    }
    // A card that enters or leaves has no rank left once moved.
    const staying = (before?.waves ?? []).map((wave) => wave.filter((id) => is.get(id) === lot_id));
    for (const op of diffToDeltaOps(normalizeWaves(staying), after.waves)) ops.push({ ...op, lot_id });
  }
  return { meta, ops };
}

/**
 * A pending mutation of the default queue as a mutation across lots, so that a
 * later one may be joined to it. A card it ranks that the upstream may hold
 * outside every lot (`unqueued`) enters the default queue first: the version 3
 * door ranks no card from outside, and the move changes nothing for a card
 * already in it.
 */
export function defaultQueueDelta(
  ops: readonly QueueDeltaOp[],
  unqueued: ReadonlySet<string>,
  expectedRev: number | null
): AutonomousDelta {
  const ranked = ops.flatMap((op) => (op.op === "place" || op.op === "join" ? op.ids : []));
  const entering = sortedSet(ranked.filter((id) => unqueued.has(id)));
  return {
    lots: [],
    default_queue: expectedRev === null ? {} : { expected_queue_rev: expectedRev },
    meta: [],
    ops: [
      ...(entering.length > 0
        ? [{ op: "move_members" as const, ids: entering, from: null, to: DEFAULT_ROADMAP_LOT_ID }]
        : []),
      ...ops.map((op) => ({ ...op, lot_id: DEFAULT_ROADMAP_LOT_ID })),
    ],
  };
}

/**
 * Mutations written one on top of the other, oldest first, joined into one: each
 * lot keeps the base of the first that names it. Null when the join passes the
 * grammar of an envelope, its bounds included.
 */
export function mergeLotDeltas(deltas: readonly AutonomousDelta[]): AutonomousDelta | null {
  const lots = new Map<string, LotDeltaEntry>();
  for (const entry of deltas.flatMap((delta) => delta.lots)) {
    const first = lots.get(entry.lot_id);
    lots.set(
      entry.lot_id,
      first ? { ...first, execution_refs: sortedSet([...first.execution_refs, ...entry.execution_refs]) } : entry
    );
  }
  const queued = deltas.flatMap((delta) => (delta.default_queue ? [delta.default_queue] : []));
  const rev = queued.find((queue) => queue.expected_queue_rev !== undefined)?.expected_queue_rev;
  const merged: AutonomousDelta = {
    lots: [...lots.values()],
    default_queue: queued.length === 0 ? null : rev === undefined ? {} : { expected_queue_rev: rev },
    meta: deltas.flatMap((delta) => delta.meta),
    ops: deltas.flatMap((delta) => delta.ops),
  };
  return parseAutonomousDelta(wireDeltaLots(merged), merged.meta, merged.ops).ok ? merged : null;
}

export type LotProposal =
  | {
      ok: true;
      /** What each named lot would be if the mutation alone had written it. */
      lots: Map<string, LotSnapshot>;
      membership: Map<string, string | null>;
      /** Where each moved card was before its first move. */
      origins: Map<string, string | null>;
      /** Null when the current default queue was not given. */
      default_waves: string[][] | null;
    }
  | { ok: false; code: "unknown_base"; lot_ids: string[] }
  | { ok: false; code: "invalid"; error: string; lot_id?: string; item_id?: string; op_index?: number };

/**
 * Replays a mutation over its own bases. The default queue has none: give its
 * current waves only when the expected revision still holds, else null, which
 * leaves its queue operations out.
 */
export function proposeLots(delta: AutonomousDelta, defaultQueue: readonly (readonly string[])[] | null): LotProposal {
  const unknown = delta.lots.filter((lot) => lot.base === null).map((lot) => lot.lot_id);
  if (unknown.length > 0) return { ok: false, code: "unknown_base", lot_ids: unknown.sort() };
  const invalid = (error: string, named: { lot_id?: string; item_id?: string; op_index?: number } = {}): LotProposal => ({
    ok: false,
    code: "invalid",
    error,
    ...named,
  });
  const seen = new Map<string, LotSnapshot>();
  for (const { lot_id, base } of delta.lots) {
    if (base!.kind === "known") {
      seen.set(lot_id, base!.snapshot);
      continue;
    }
    const made = delta.meta.find(
      (change): change is Extract<LotDeltaMeta, { op: "create" }> => change.lot_id === lot_id && change.op === "create"
    )!;
    const { name, color, created_by, created_at } = made;
    seen.set(lot_id, { name, color, closed_at: null, created_by, created_at, members: [], waves: [], execution_refs: [] });
  }
  const shut = (lot: string | null): boolean => lot !== null && (seen.get(lot)?.closed_at ?? null) !== null;
  const late = delta.meta.find((change) => shut(change.lot_id));
  if (late) return invalid(`lot '${late.lot_id}' was seen closed and takes no change`, { lot_id: late.lot_id });

  const membership = new Map<string, string | null>();
  for (const [lot_id, snapshot] of seen) {
    for (const id of snapshot.members) {
      if (membership.has(id)) return invalid(`card '${id}' is held by two bases`, { item_id: id });
      membership.set(id, lot_id);
    }
  }
  const origins = new Map<string, string | null>();
  const replayed: { op: LotQueueDeltaOp; op_index: number }[] = [];
  for (const [op_index, op] of delta.ops.entries()) {
    const destination = op.op === "move_members" ? op.to : op.op === "place" || op.op === "join" ? op.lot_id : null;
    if (destination !== null && shut(destination)) {
      return invalid(`lot '${destination}' was seen closed and takes no card`, { lot_id: destination, op_index });
    }
    if (op.op === "move_members") {
      for (const id of op.ids) {
        if (!origins.has(id)) origins.set(id, op.from);
        // A named source answers from its base alone.
        if (!membership.has(id) && !isNamedRoadmapLot(op.from)) membership.set(id, op.from);
      }
    } else if (op.lot_id === DEFAULT_ROADMAP_LOT_ID) {
      if (defaultQueue === null) continue;
      if (op.op !== "clear") {
        for (const id of op.ids) if (!membership.has(id)) membership.set(id, DEFAULT_ROADMAP_LOT_ID);
      }
    }
    replayed.push({ op, op_index });
  }
  const waves = new Map<string, readonly (readonly string[])[]>([...seen].map(([id, snapshot]) => [id, snapshot.waves]));
  if (defaultQueue) waves.set(DEFAULT_ROADMAP_LOT_ID, defaultQueue);
  const applied = applyLotQueueDelta({ membership, waves }, replayed.map((step) => step.op));
  if (!applied.ok) {
    return invalid(applied.error, { op_index: replayed[applied.op_index]!.op_index, item_id: applied.item_id });
  }
  const lots = new Map<string, LotSnapshot>();
  for (const { lot_id, execution_refs } of delta.lots) {
    const base = seen.get(lot_id)!;
    let snapshot: LotSnapshot = {
      ...base,
      members: sortedSet([...applied.membership].filter(([, lot]) => lot === lot_id).map(([id]) => id)),
      waves: applied.waves.get(lot_id) ?? [],
      execution_refs: sortedSet([...base.execution_refs, ...execution_refs]),
    };
    for (const change of delta.meta) {
      if (change.lot_id !== lot_id) continue;
      if (change.op === "rename") snapshot = { ...snapshot, name: change.name };
      if (change.op === "close") snapshot = { ...snapshot, closed_at: change.closed_at, color: null };
    }
    lots.set(lot_id, snapshot);
  }
  return {
    ok: true,
    lots,
    membership: applied.membership,
    origins,
    default_waves: defaultQueue ? applied.waves.get(DEFAULT_ROADMAP_LOT_ID) ?? [] : null,
  };
}

// --- Settling a version 3 mutation on the broker that wrote it ---

/** What the writer of a version 3 mutation takes from its receipt. */
export interface LotMutationReceipt {
  outcome: RoadmapLotMutationResponse["outcome"];
  /** Set for a conflict alone. */
  conflict_id: string | null;
  /** The named lots of the mutation as the upstream holds them; empty for a conflict, which wrote nothing. */
  accepted: Map<string, UpstreamLotSnapshot>;
  default_queue_rev: number | null;
  items: RoadmapSyncRow[];
}

/**
 * Reads the receipt of the mutation `mutationId`, which wrote the named lots `lotIds` and, with
 * `writesDefault`, the default queue, or says why it cannot be acted on. The cards it lists are left to
 * the caller, which judges every upstream card alike.
 */
export function readLotMutationReceipt(
  raw: unknown,
  mutationId: string,
  lotIds: readonly string[],
  writesDefault: boolean
): { ok: true; receipt: LotMutationReceipt } | { ok: false; error: string } {
  try {
    const o = Object(raw) as Record<string, unknown>;
    if (o.mutation_id !== mutationId) throw new TypeError("it answers another mutation");
    const outcome = o.outcome;
    if (outcome !== "applied" && outcome !== "merged" && outcome !== "conflict") {
      throw new TypeError("its outcome is unknown");
    }
    const rev = o.default_queue_rev;
    if (writesDefault ? !isCount(rev) : rev !== undefined) {
      throw new TypeError("default_queue_rev, a non-negative integer, comes with the default queue alone");
    }
    const accepted = new Map<string, UpstreamLotSnapshot>();
    if (outcome !== "conflict") {
      for (const entry of list(o.lots, "lots")) {
        const lot = Object(entry) as Record<string, unknown>;
        const lot_id = readId(lot.lot_id, "lot_id");
        if (!lotIds.includes(lot_id) || accepted.has(lot_id)) throw new TypeError("it lists a lot once per lot written");
        if (!isCount(lot.upstream_rev)) throw new TypeError("upstream_rev must be a non-negative integer");
        accepted.set(lot_id, { upstream_rev: lot.upstream_rev, snapshot: readSnapshot(lot.snapshot) });
      }
      if (accepted.size !== lotIds.length) throw new TypeError("it leaves out a lot the mutation wrote");
    }
    return {
      ok: true,
      receipt: {
        outcome,
        conflict_id: outcome === "conflict" ? readConflictId(o.conflict_id, "conflict_id") : null,
        accepted,
        default_queue_rev: isCount(rev) ? rev : null,
        items: list(o.items, "items") as RoadmapSyncRow[],
      },
    };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return { ok: false, error: error.message };
  }
}

const LOT_SEND_DELAY_MAX_PASSES = 64;

/** Passes a mutation waits before it is sent again, after `refusals` answers in a row that say nothing usable. */
export const lotSendDelayPasses = (refusals: number): number =>
  Math.min(2 ** (refusals - 1), LOT_SEND_DELAY_MAX_PASSES);

/**
 * Rewrites the mutations written on top of an acknowledged one, oldest first, over what the upstream
 * accepted: each takes as base the lot the one before it leaves, and `defaultRev` as the revision of the
 * default queue. One that is blocked or does not replay, and each later one sharing a lot with such a one,
 * is left as written: null in `rebased`, its lots in `stuck`. `failed` indexes those that did not replay,
 * and `proposals` holds each lot as the rewritten ones leave it.
 */
export function rebaseLotDeltas(
  accepted: ReadonlyMap<string, UpstreamLotSnapshot>,
  later: readonly { delta: AutonomousDelta; blocked: boolean }[],
  defaultRev: number | null
): {
  rebased: (AutonomousDelta | null)[];
  failed: number[];
  stuck: Set<string>;
  proposals: Map<string, LotSnapshot>;
} {
  const seen = new Map(accepted);
  const failed: number[] = [];
  const stuck = new Set<string>();
  const proposals = new Map<string, LotSnapshot>();
  const rebased = later.map(({ delta, blocked }, index): AutonomousDelta | null => {
    const touched = [...delta.lots.map((lot) => lot.lot_id), ...(delta.default_queue ? [DEFAULT_ROADMAP_LOT_ID] : [])];
    const leave = (): null => {
      for (const lot of touched) stuck.add(lot);
      return null;
    };
    if (blocked || touched.some((lot) => stuck.has(lot))) return leave();
    const next: AutonomousDelta = {
      ...delta,
      lots: delta.lots.map((entry) => {
        const held = seen.get(entry.lot_id);
        return held ? { ...entry, base: { kind: "known", ...held } } : entry;
      }),
      default_queue:
        delta.default_queue && defaultRev !== null ? { expected_queue_rev: defaultRev } : delta.default_queue,
    };
    const proposal = proposeLots(next, null);
    if (!proposal.ok) {
      failed.push(index);
      return leave();
    }
    for (const { lot_id, base } of next.lots) {
      const snapshot = proposal.lots.get(lot_id)!;
      seen.set(lot_id, { upstream_rev: base?.kind === "known" ? base.upstream_rev : 0, snapshot });
      proposals.set(lot_id, snapshot);
    }
    return next;
  });
  return { rebased, failed, stuck, proposals };
}

/** One card as the receiver stores it. */
export interface LotPlanCard {
  lot_id: string | null;
  queue: number | null;
  terminal: boolean;
  inactive: boolean;
  directive: boolean;
}

export type LotApplyPlan =
  | { ok: true; moves: { id: string; lot_id: string | null; queue: number | null }[] }
  | { ok: false; code: "conflict"; reasons: LotConflictReason[]; lot_ids: string[] }
  | { ok: false; code: "invalid"; reason: "unknown_card" | "lot_directive" | "directive_wave"; item_id: string };

/**
 * The card writes that leave every card where the proposal puts it, or none.
 * `writes` holds the result of each lot to write. `cards` holds every card of
 * those lots, every card the operations name and, when a default revision is
 * expected, every ranked card of the default queue.
 */
export function planApply(
  delta: AutonomousDelta,
  proposal: Extract<LotProposal, { ok: true }>,
  writes: ReadonlyMap<string, LotSnapshot>,
  cards: ReadonlyMap<string, LotPlanCard>,
  defaultRev: number
): LotApplyPlan {
  const invalid = (reason: Extract<LotApplyPlan, { code: "invalid" }>["reason"], item_id: string): LotApplyPlan => ({
    ok: false,
    code: "invalid",
    reason,
    item_id,
  });
  const missing = [
    ...lotQueueDeltaCardIds(delta.ops),
    ...[...writes.values()].flatMap((lot) => lot.members),
    ...(proposal.default_waves ?? []).flat(),
  ].find((id) => !cards.has(id));
  if (missing !== undefined) return invalid("unknown_card", missing);
  for (const op of delta.ops) {
    if (op.op !== "move_members" && op.op !== "place" && op.op !== "join") continue;
    if (!isNamedRoadmapLot(op.op === "move_members" ? op.to : op.lot_id)) continue;
    const directive = op.ids.find((id) => cards.get(id)!.directive);
    if (directive !== undefined) return invalid("lot_directive", directive);
  }

  const reasons = new Set<LotConflictReason>();
  const linked = new Set(delta.lots.map((lot) => lot.lot_id));
  const conflict = (reason: LotConflictReason, lot?: string | null): void => {
    reasons.add(reason);
    if (lot != null && isNamedRoadmapLot(lot)) linked.add(lot);
  };
  const next = new Map([...cards].map(([id, card]) => [id, { lot_id: card.lot_id, queue: card.queue }]));
  for (const [lotId, result] of writes) {
    const members = new Set(result.members);
    for (const [id, card] of cards) {
      if (card.lot_id !== lotId || members.has(id)) continue;
      const destination = proposal.membership.get(id);
      if (destination === undefined) conflict("source", lotId);
      else next.set(id, { lot_id: destination, queue: null });
    }
  }
  for (const [id, origin] of proposal.origins) {
    const target = proposal.membership.get(id)!;
    const current = cards.get(id)!.lot_id;
    if (current === target) continue;
    if (current !== origin) conflict("source", current);
    if (!isNamedRoadmapLot(target)) next.set(id, { lot_id: target, queue: null });
  }
  for (const [lotId, result] of writes) {
    const ranks = wavesToRanks(result.waves);
    for (const id of result.members) {
      const card = cards.get(id)!;
      if (card.lot_id !== lotId && !proposal.origins.has(id)) conflict("source", card.lot_id);
      const kept = card.terminal && card.lot_id === lotId;
      next.set(id, { lot_id: lotId, queue: kept ? card.queue : ranks.get(id) ?? null });
    }
  }
  const expected = delta.default_queue?.expected_queue_rev;
  if (expected !== undefined && expected !== defaultRev) conflict("default_queue");
  else if (proposal.default_waves) {
    const ranks = wavesToRanks(proposal.default_waves);
    for (const [id, place] of next) {
      if (place.lot_id === DEFAULT_ROADMAP_LOT_ID && !cards.get(id)!.terminal) place.queue = ranks.get(id) ?? null;
    }
  }

  // A lot a card leaves or enters is written with it, or the transfer would be halved.
  for (const [id, place] of next) {
    const card = cards.get(id)!;
    if (proposal.origins.has(id) && place.lot_id !== proposal.membership.get(id)) conflict("source", card.lot_id);
    if (place.lot_id !== card.lot_id) {
      for (const lot of [card.lot_id, place.lot_id]) {
        if (lot !== null && isNamedRoadmapLot(lot) && !writes.has(lot)) conflict("source", lot);
      }
    }
    const rankChanged = place.lot_id !== card.lot_id || place.queue !== card.queue;
    const defaultRank = [card, place].some((at) => at.lot_id === DEFAULT_ROADMAP_LOT_ID && at.queue !== null);
    if (expected === undefined && rankChanged && defaultRank) conflict("default_queue");
  }
  // The default queue has no base to show which cards it holds.
  for (const op of delta.ops) {
    if (op.op === "move_members" || op.op === "clear" || op.lot_id !== DEFAULT_ROADMAP_LOT_ID) continue;
    for (const id of op.ids) {
      const current = cards.get(id)!.lot_id;
      if (!proposal.origins.has(id) && current !== DEFAULT_ROADMAP_LOT_ID) conflict("source", current);
    }
  }
  for (const op of delta.ops) {
    if (op.op !== "place" && op.op !== "join") continue;
    const refused = op.ids.some((id) => cards.get(id)!.terminal || cards.get(id)!.inactive);
    if (refused) conflict("card_state", op.lot_id);
  }
  for (const change of delta.meta) {
    if (change.op !== "close") continue;
    const open = writes.get(change.lot_id)?.members.some((id) => !cards.get(id)!.terminal);
    if (open) conflict("card_state", change.lot_id);
  }
  const moved = new Set(lotQueueDeltaMovedIds(delta.ops));
  const queues = [...(proposal.default_waves ?? []), ...[...writes.values()].flatMap((lot) => lot.waves)];
  for (const wave of queues) {
    const directive = wave.find((id) => cards.get(id)?.directive);
    if (directive !== undefined && wave.length > 1 && wave.some((id) => moved.has(id))) {
      return invalid("directive_wave", directive);
    }
  }

  if (reasons.size > 0) return { ok: false, code: "conflict", reasons: [...reasons].sort(), lot_ids: [...linked].sort() };
  return {
    ok: true,
    moves: [...next]
      .filter(([id, place]) => place.lot_id !== cards.get(id)!.lot_id || place.queue !== cards.get(id)!.queue)
      .map(([id, place]) => ({ id, ...place })),
  };
}

/**
 * A tombstoned lot conflicts with any mutation, a plain closure included: only
 * an arbitrated restoration that brought it back closed lets it through.
 */
export function judgeTombstone(tombstoned: boolean, restored: UpstreamLotSnapshot | null): "purged" | null {
  return tombstoned && !restored?.snapshot.closed_at ? "purged" : null;
}

// --- Resolution of a lot conflict: the operator's decision, written over the receiver's current state ---

/** One lot as the receiver holds it; a null snapshot is a lot it has no row of. */
export interface LotResolutionHeld {
  upstream_rev: number;
  snapshot: LotSnapshot | null;
  tombstone: { closed_at: string } | null;
}

export interface LotResolutionState {
  conflict: {
    conflict_id: string;
    lot_ids: readonly string[];
    card_ids: readonly string[];
    bases: readonly { lot_id: string; base: LotBase | null }[];
  };
  lot: (lot_id: string) => LotResolutionHeld;
  default_queue: { rev: number; waves: readonly (readonly string[])[] };
  /** Every card of those lots, every ranked card of the default queue and every card of `named`, which the resolution names. */
  cards: (named: readonly string[]) => ReadonlyMap<string, LotPlanCard>;
}

export type LotResolutionOutcome =
  | {
      ok: true;
      delta: AutonomousDelta;
      writes: Map<string, LotSnapshot>;
      moves: Extract<LotApplyPlan, { ok: true }>["moves"];
      /** The purged lots among the writes. */
      restored: string[];
    }
  | {
      ok: false;
      code: "invalid" | "too_large" | "stale" | "directive" | "blocked";
      error: string;
      lot_id?: string;
      item_id?: string;
      reasons?: LotConflictReason[];
    };

function readResolution(raw: unknown) {
  const o = exactly(raw, ["lots", "restore", "meta", "ops"], "resolution");
  const lots = list(o.lots, "lots").map((entry) => {
    const { lot_id, expected_upstream_rev } = exactly(entry, ["lot_id", "expected_upstream_rev"], "lot");
    if (!isCount(expected_upstream_rev)) throw new TypeError("expected_upstream_rev must be a non-negative integer");
    return { lot_id: readId(lot_id, "lot_id"), expected_upstream_rev };
  });
  const restore = (o.restore === undefined ? [] : list(o.restore, "restore")).map((entry) => {
    const { lot_id, members } = exactly(entry, ["lot_id", "members"], "restore");
    return { lot_id: readId(lot_id, "lot_id"), members: distinctIds(members, "members") };
  });
  for (const named of [lots, restore]) {
    if (new Set(named.map((entry) => entry.lot_id)).size !== named.length) throw new TypeError("a lot is listed twice");
  }
  return { lots, restore, meta: list(o.meta, "meta").map(readMeta), ops: list(o.ops, "ops") };
}

/**
 * The text a resolution is digested from: what it decides, on which revision of
 * which conflict. Who signs it and when play no part, nor does the order of the
 * listed lots, of the restorations and of the cards they put back. Throws
 * TypeError on a resolution outside its wire shape.
 */
export function canonicalLotResolution(request: {
  project_key: string;
  conflict_id: string;
  revision: number;
  resolution: unknown;
}): string {
  const { project_key, conflict_id, revision } = request;
  const { lots, restore, meta, ops } = readResolution(request.resolution);
  const parsed = parseLotQueueOps(ops);
  if (!parsed.ok) throw new TypeError(parsed.error);
  const byLot = <T extends { lot_id: string }>(entries: T[]): T[] => [...entries].sort((a, b) => (a.lot_id < b.lot_id ? -1 : 1));
  return JSON.stringify({
    v: 1,
    project_key,
    conflict_id,
    revision,
    lots: byLot(lots),
    restore: byLot(restore).map(({ lot_id, members }) => ({ lot_id, members: sortedSet(members) })),
    meta: meta.map(canonicalMeta),
    ops: (JSON.parse(canonicalLotQueueDelta(project_key, [], parsed.ops)) as { ops: unknown[] }).ops,
  });
}

/** Why a resolution holds too many changes to be judged, or null. */
export function lotResolutionSizeRefusal(changes: {
  meta: readonly unknown[];
  ops: readonly unknown[];
  restore: readonly unknown[];
}): string | null {
  return changes.meta.length + changes.ops.length + changes.restore.length > QUEUE_DELTA_MAX_OPS
    ? `the resolution exceeds ${QUEUE_DELTA_MAX_OPS} operations, changes and restorations`
    : null;
}

/**
 * Judges a resolution as it comes off the wire: `{ lots, restore?, meta, ops }`,
 * where `lots` names every lot of the conflict at the revision the operator read,
 * plus the default queue when a card passes through it. It may write a lot of the
 * conflict, a lot never heard of that it creates and leaves holding a card, and
 * the default queue as one end of a move or ranked by place and join; the
 * current state is the base of each.
 * A purged lot comes back through `restore: [{ lot_id, members }]` alone: closed
 * at its tombstone date, named by the conflict base, holding chosen cards that
 * are terminal and in no lot. Without any change the resolution keeps what the
 * receiver holds.
 */
export function validateResolution(raw: unknown, state: LotResolutionState): LotResolutionOutcome {
  const refuse = (
    code: Extract<LotResolutionOutcome, { ok: false }>["code"],
    error: string,
    named: { lot_id?: string; item_id?: string; reasons?: LotConflictReason[] } = {}
  ): LotResolutionOutcome => ({ ok: false, code, error, ...named });
  let resolution: ReturnType<typeof readResolution>;
  try {
    resolution = readResolution(raw);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return refuse("invalid", error.message);
  }
  const { meta, restore } = resolution;
  // Refused here, before any work that grows with the number of changes.
  const oversize = lotResolutionSizeRefusal(resolution);
  if (oversize) return refuse("too_large", oversize);
  const parsedOps = parseLotQueueOps(resolution.ops);
  if (!parsedOps.ok) return refuse(parsedOps.code === "too_large" ? "too_large" : "invalid", parsedOps.error);
  const { ops } = parsedOps;

  const { conflict } = state;
  const inConflict = new Set(conflict.lot_ids);
  const listed = new Map(resolution.lots.map((entry) => [entry.lot_id, entry.expected_upstream_rev]));
  const left = conflict.lot_ids.find((id) => !listed.has(id));
  if (left !== undefined) return refuse("invalid", `lot '${left}' of the conflict is not listed`, { lot_id: left });
  const added = [...listed.keys()].find((id) => id !== DEFAULT_ROADMAP_LOT_ID && !inConflict.has(id));
  if (added !== undefined) return refuse("invalid", `lot '${added}' is listed outside the conflict`, { lot_id: added });
  const changes = meta.length + ops.length + restore.length;
  // The stored facts are observations: settling their divergence writes none of them.
  if (changes > 0 && conflict.conflict_id.startsWith("fact:")) {
    return refuse("invalid", "a provenance conflict is resolved without a change");
  }
  for (const [lot_id, expected] of listed) {
    const rev = lot_id === DEFAULT_ROADMAP_LOT_ID ? state.default_queue.rev : state.lot(lot_id).upstream_rev;
    if (rev !== expected) return refuse("stale", `lot '${lot_id}' is at revision ${rev}`, { lot_id });
  }

  const restoredMeta: LotDeltaMeta[] = [];
  const restoredOps: LotQueueDeltaOp[] = [];
  for (const { lot_id, members } of restore) {
    if (!inConflict.has(lot_id)) return refuse("invalid", `lot '${lot_id}' is not of the conflict`, { lot_id });
    const { tombstone } = state.lot(lot_id);
    if (!tombstone) return refuse("invalid", `lot '${lot_id}' is not a purged one`, { lot_id });
    const base = conflict.bases.find((entry) => entry.lot_id === lot_id)?.base;
    if (base?.kind !== "known") {
      return refuse("invalid", `no base of the conflict names lot '${lot_id}' and its creator`, { lot_id });
    }
    const { name, created_by, created_at } = base.snapshot;
    restoredMeta.push(
      { op: "create", lot_id, name, color: null, created_by, created_at },
      { op: "close", lot_id, closed_at: tombstone.closed_at }
    );
    if (members.length > 0) restoredOps.push({ op: "move_members", ids: members, from: null, to: lot_id });
  }

  if (ops.some((op) => (op.op === "clear" || op.op === "remove") && op.lot_id === DEFAULT_ROADMAP_LOT_ID)) {
    return refuse("invalid", "a resolution ranks the default queue by place and join alone", { lot_id: DEFAULT_ROADMAP_LOT_ID });
  }
  const changed = new Map<string, LotDeltaMeta[]>();
  for (const change of meta) {
    const own = changed.get(change.lot_id);
    if (own) own.push(change);
    else changed.set(change.lot_id, [change]);
  }
  const made: string[] = [];
  for (const lot_id of sortedSet([...lotQueueDeltaLots(ops), ...changed.keys()])) {
    if (lot_id === DEFAULT_ROADMAP_LOT_ID) continue;
    const { tombstone, snapshot, upstream_rev } = state.lot(lot_id);
    if (tombstone) return refuse("invalid", `purged lot '${lot_id}' takes no change`, { lot_id });
    if (inConflict.has(lot_id)) continue;
    if (snapshot !== null || upstream_rev !== 0) {
      return refuse("invalid", `lot '${lot_id}' is outside the conflict`, { lot_id });
    }
    const own = changed.get(lot_id) ?? [];
    if (own.length !== 1 || own[0]!.op !== "create") {
      return refuse("invalid", `lot '${lot_id}' is outside the conflict: it takes its creation and no other change`, {
        lot_id,
      });
    }
    made.push(lot_id);
  }
  const operated = new Set(lotQueueDeltaCardIds(ops));
  const returned = restore.flatMap((entry) => entry.members);
  const concerned = new Set([
    ...conflict.card_ids,
    ...conflict.bases.flatMap((entry) => (entry.base?.kind === "known" ? entry.base.snapshot.members : [])),
    ...conflict.lot_ids.flatMap((id) => state.lot(id).snapshot?.members ?? []),
  ]);
  const foreign = [...operated, ...returned].find((id) => !concerned.has(id));
  if (foreign !== undefined) return refuse("invalid", `card '${foreign}' is outside the conflict`, { item_id: foreign });
  // Moved out of a lot first, a card would pass for one in no lot.
  const rerouted = returned.find((id) => operated.has(id));
  if (rerouted !== undefined) {
    return refuse("invalid", `card '${rerouted}' goes back to a purged lot and nowhere else`, { item_id: rerouted });
  }

  const allMeta = [...meta, ...restoredMeta];
  const allOps = [...ops, ...restoredOps];
  const touched = sortedSet([...lotQueueDeltaLots(allOps), ...allMeta.map((change) => change.lot_id)]);
  if (listed.has(DEFAULT_ROADMAP_LOT_ID) !== touched.includes(DEFAULT_ROADMAP_LOT_ID)) {
    return refuse("invalid", "the default queue is listed exactly when a card passes through it", {
      lot_id: DEFAULT_ROADMAP_LOT_ID,
    });
  }
  if (changes === 0) {
    const delta: AutonomousDelta = { lots: [], default_queue: null, meta: [], ops: [] };
    return { ok: true, delta, writes: new Map(), moves: [], restored: [] };
  }

  const parsed = parseAutonomousDelta(
    touched.map((lot_id) => {
      if (lot_id === DEFAULT_ROADMAP_LOT_ID) return { lot_id, expected_queue_rev: state.default_queue.rev };
      const { upstream_rev, snapshot } = state.lot(lot_id);
      const base: LotBase = snapshot ? { kind: "known", upstream_rev, snapshot } : { kind: "new" };
      return { lot_id, base, execution_refs: [] };
    }),
    allMeta,
    allOps
  );
  if (!parsed.ok) return refuse(parsed.code === "too_large" ? "too_large" : "invalid", parsed.error);
  const { delta } = parsed;
  const proposal = proposeLots(delta, delta.default_queue ? state.default_queue.waves : null);
  if (!proposal.ok) return refuse("invalid", proposal.code === "invalid" ? proposal.error : proposal.code);
  // A new lot exists to take offline work, so the cards of the conflict bound how many there are.
  const hollow = made.find((id) => proposal.lots.get(id)!.members.length === 0);
  if (hollow !== undefined) return refuse("invalid", `new lot '${hollow}' holds no card`, { lot_id: hollow });
  const cards = state.cards(sortedSet([...operated, ...returned]));
  const plan = planApply(delta, proposal, proposal.lots, cards, state.default_queue.rev);
  if (!plan.ok) {
    if (plan.code === "conflict") {
      const { reasons } = plan;
      return refuse("blocked", `the current state refuses the resolution: ${reasons.join(", ")}`, { reasons });
    }
    const code = plan.reason === "lot_directive" ? "directive" : "invalid";
    return refuse(code, `${plan.reason}: card '${plan.item_id}'`, { item_id: plan.item_id });
  }
  return { ok: true, delta, writes: proposal.lots, moves: plan.moves, restored: restore.map((entry) => entry.lot_id) };
}

// --- What an upstream's pull page says of lots processed offline, as a replica takes it ---

/** The most entries one pull page holds in each list: an upstream writes no more, a replica takes no more. */
export const LOT_STATE_PAGE = 500;
export const LOT_FACT_PAGE = 500;
export const LOT_CONFLICT_PAGE = 64;
export const LOT_TOMBSTONE_PAGE = 500;
export const LOT_LIST_PAGE = 500;
export const LOT_REVS_PAGE = 500;
/** The most entries of the four lists one reading takes: twice the lot states one pull pass can page through. */
export const LOT_READING_ITEMS_MAX = 100_000;
/** The pages one pull pass reads at most, and a reading does not outlive its pass. */
export const LOT_READING_PAGES_MAX = 100;
/**
 * The lots one reading takes: those half of the pages of a pass can list, the rest being left to the cards
 * and the other lists. More would never reach a complete snapshot, so the page that passes it is refused.
 */
export const LOT_READING_LOTS_MAX = LOT_LIST_PAGE * (LOT_READING_PAGES_MAX / 2);
/** The queue revisions one reading takes, bounded as its lots are. */
export const LOT_READING_REVS_MAX = LOT_REVS_PAGE * (LOT_READING_PAGES_MAX / 2);

// A summary can list megabytes of card ids, so a page of them is bounded in bytes as well as in rows.
export const LOT_CONFLICT_PAGE_BYTES = 4_194_304;
// A resolution lists every lot of its conflict and a detail shows each: as many as one envelope lists at most.
export const LOT_CONFLICT_LOTS_MAX = 1000;
/** The most lots a sync status counts unshared entries for, as many as the Deck shows of its other lists. */
export const LOT_UNSHARED_MAX = 256;
/** The most mutations one conflict about the shape of lots holds. */
export const LOT_CONFLICT_BRANCH_MAX = 16;
/** Each mutation of a conflict names the cards of its operations, and one anchor per operation at most. */
export const LOT_CONFLICT_CARDS_MAX = LOT_CONFLICT_BRANCH_MAX * (QUEUE_DELTA_MAX_IDS + QUEUE_DELTA_MAX_OPS);
/** The most cards a conflict cites: those of its operations, and the base members its mutations list. */
export const LOT_CONFLICT_CARD_PLACES_MAX = LOT_CONFLICT_CARDS_MAX + LOT_CONFLICT_BRANCH_MAX * QUEUE_DELTA_MAX_IDS;

/** The cursors a pull asks from. The lot state ones are absent on the first page of a reading. */
export interface LotPullCursors {
  facts_since: number;
  conflicts_since: number;
  tombstones_since: number;
  lot_states_since?: number;
  lot_states_high_water?: number;
  lots_after?: [string, string];
  lot_revs_after?: [string, string];
  lot_revs_high_water?: number;
}

/** How a reading took the queue revisions: not yet, as one list per page, or as the slices of one list. */
export type LotRevsMode = "unknown" | "whole" | "paged";

/**
 * One reading of the upstream's lot pages, over the pages of one pass. A pass
 * that ends before the reading is complete drops it, and the next starts over.
 */
export interface LotReading {
  next: Pick<
    LotPullCursors,
    "lot_states_since" | "lot_states_high_water" | "lots_after" | "lot_revs_after" | "lot_revs_high_water"
  >;
  /** Fixed by the first page that carries queue revisions, and never changed within the reading. */
  revsMode: LotRevsMode;
  /** The lot states read so far. */
  states: RoadmapLotUpstreamRev[];
  /** The lots read so far, as the upstream wrote them: null until a page lists some. */
  lots: unknown[] | null;
  /** The queue revision lists read so far, as the upstream wrote them: the slices of one list, or its whole. */
  revs: unknown[];
  /** The queue revisions the slices of `revs` list together. */
  revCount: number;
  /** Entries taken so far, the lists together. */
  items: number;
}

/** The entries of a queue revision list, by project then lot. */
const queueRevEntries = (revs: unknown): number =>
  Object.values(Object(revs) as Record<string, unknown>).reduce<number>(
    (count, lots) => count + Object.keys(Object(lots) as Record<string, unknown>).length,
    0
  );

export function takeLotPage(reading: LotReading, page: LotPullPage): void {
  const paged = page.lots !== null && page.lots_next !== null;
  const pagedRevs = page.lot_queue_revs_kind === "paged";
  const revEntries = pagedRevs ? queueRevEntries(page.lot_queue_revs) : 0;
  reading.items +=
    page.lot_states.length + page.facts.length + page.lot_conflicts.length + page.tombstones.length +
    (paged ? page.lots!.length : 0) + revEntries;
  reading.states.push(...page.lot_states);
  if (page.lots !== null) {
    if (paged) (reading.lots ??= []).push(...page.lots);
    else reading.lots = page.lots;
  }
  if (page.lot_queue_revs_kind !== "none") {
    reading.revsMode = page.lot_queue_revs_kind;
    if (pagedRevs) {
      reading.revs.push(page.lot_queue_revs);
      reading.revCount += revEntries;
    } else {
      reading.revs = [page.lot_queue_revs];
      reading.revCount = 0;
    }
  }
  const lotsAfter = page.lots_next ?? reading.next.lots_after;
  const revsAfter = page.lot_queue_revs_next ?? reading.next.lot_revs_after;
  const revsMark = page.lot_queue_revs_high_water ?? reading.next.lot_revs_high_water;
  reading.next = {
    lot_states_since: page.lot_states_next,
    lot_states_high_water: page.lot_states_high_water,
    ...(lotsAfter ? { lots_after: lotsAfter } : {}),
    ...(revsAfter ? { lot_revs_after: revsAfter } : {}),
    ...(revsMark !== undefined ? { lot_revs_high_water: revsMark } : {}),
  };
}

/**
 * The queue revisions a reading took, as one list: undefined when none came, the list as written when it came
 * whole or in one slice, else the slices joined. A fault is named in the string returned.
 */
export function mergeLotQueueRevs(slices: readonly unknown[]): Record<string, Record<string, unknown>> | string | undefined {
  if (slices.length === 0) return undefined;
  if (slices.length === 1) return slices[0] as Record<string, Record<string, unknown>>;
  const merged: Record<string, Record<string, unknown>> = Object.create(null);
  for (const slice of slices) {
    for (const [project, lots] of Object.entries(Object(slice) as Record<string, unknown>)) {
      const into = (merged[project] ??= Object.create(null) as Record<string, unknown>);
      for (const [lotId, rev] of Object.entries(Object(lots) as Record<string, unknown>)) {
        if (lotId in into) return `a lot is listed twice in the queue revisions: ${JSON.stringify(lotId).slice(0, 200)}`;
        into[lotId] = rev;
      }
    }
  }
  return merged;
}

export interface LotPullPage {
  broker_id: string;
  lot_states: RoadmapLotUpstreamRev[];
  lot_states_next: number;
  lot_states_high_water: number;
  facts: { fact: LotFact; text: string }[];
  facts_next: number;
  lot_conflicts: RoadmapLotConflictSummary[];
  conflicts_next: number;
  tombstones: RoadmapLotTombstone[];
  tombstones_next: number;
  snapshot_complete: boolean;
  /** Null on a page that does not complete its snapshot and names none. */
  lot_states_latest: number | null;
  /** Null on a page whose cards are not the last; with `lots_next` null, the whole list of lots. */
  lots: unknown[] | null;
  lots_next: [string, string] | null;
  /** As the upstream wrote it, undefined when the page lists none. */
  lot_queue_revs: unknown;
  lot_queue_revs_next: [string, string] | null;
  /** Whole beside `queue_revs`, which an upstream that does not page the revisions always sends; else a slice. */
  lot_queue_revs_kind: "none" | "whole" | "paged";
  lot_queue_revs_high_water: number | null;
}

/** The keys of a wire shape: one the type gains does not compile until it is listed. */
const keysOf = <T>(keys: Record<keyof T, true>): string[] => Object.keys(keys);

const PULL_PAGE_KEYS = keysOf<RoadmapSyncPullResponse>({
  items: true,
  next_rev: true,
  queue_revs: true,
  lot_protocol: true,
  lot_queue_revs: true,
  lot_queue_revs_next: true,
  lot_queue_revs_high_water: true,
  lots: true,
  lots_next: true,
  lot_offline_protocol: true,
  broker_id: true,
  lot_states: true,
  lot_states_next: true,
  lot_states_high_water: true,
  facts: true,
  facts_next: true,
  lot_conflicts: true,
  conflicts_next: true,
  tombstones: true,
  tombstones_next: true,
  snapshot_complete: true,
  lot_states_latest: true,
});
const LOT_STATE_KEYS = keysOf<RoadmapLotUpstreamRev>({ project_key: true, lot_id: true, upstream_rev: true });
const TOMBSTONE_KEYS = keysOf<RoadmapLotTombstone>({
  project_key: true,
  lot_id: true,
  closed_at: true,
  final_queue_rev: true,
});
const CONFLICT_SUMMARY_KEYS = keysOf<RoadmapLotConflictSummary>({
  conflict_id: true,
  project_key: true,
  revision: true,
  lot_ids: true,
  card_ids: true,
  reasons: true,
  state: true,
  merged_into: true,
  resolution_id: true,
});
const LOT_REASON_REGEX = /^[a-z_]{1,64}$/;
const LOT_REASONS_MAX = 32;

function boundedList(value: unknown, max: number, where: string): unknown[] {
  const entries = list(value, where);
  if (entries.length > max) throw new TypeError(`${where} holds ${entries.length} entries, ${max} at most`);
  return entries;
}

/** Throws when two entries of one list name the same thing. */
function distinct<T>(entries: T[], name: (entry: T) => string, where: string): T[] {
  if (new Set(entries.map(name)).size !== entries.length) throw new TypeError(`${where} names an entry twice`);
  return entries;
}

function readReason(value: unknown): string {
  const reason = text(value, "reasons");
  if (!LOT_REASON_REGEX.test(reason)) throw new TypeError("a reason is malformed");
  return reason;
}

function readResolutionId(value: unknown): string {
  const id = text(value, "resolution_id");
  if (!QUEUE_MUTATION_ID_REGEX.test(id)) throw new TypeError("resolution_id is malformed");
  return id;
}

function readCursor(value: unknown, since: number, where: string): number {
  if (!isCount(value) || value < since) throw new TypeError(`${where} must be an integer of ${since} at least`);
  return value;
}

function readNamedLotId(value: unknown): string {
  const lotId = readId(value, "lot_id");
  if (!isNamedRoadmapLot(lotId)) throw new TypeError("lot_id must name a lot other than the default one");
  return lotId;
}

/** A conflict is named by an id, prefixed `fact:` when two copies of one fact opened it. */
function readConflictId(value: unknown, where: string): string {
  const id = text(value, where);
  readId(id.startsWith("fact:") ? id.slice("fact:".length) : id, where);
  return id;
}

function readConflictSummary(raw: unknown): RoadmapLotConflictSummary {
  const o = exactly(raw, CONFLICT_SUMMARY_KEYS, "lot conflict");
  const { state, merged_into, resolution_id } = o;
  if (state !== "open" && state !== "merged" && state !== "resolved") {
    throw new TypeError("a lot conflict is open, merged or resolved");
  }
  const revision = readCursor(o.revision, 1, "revision");
  return {
    conflict_id: readConflictId(o.conflict_id, "conflict_id"),
    project_key: readProjectKey(o.project_key),
    revision,
    lot_ids: distinctIds(boundedList(o.lot_ids, LOT_CONFLICT_LOTS_MAX, "lot_ids"), "lot_ids"),
    card_ids: distinctIds(boundedList(o.card_ids, LOT_CONFLICT_CARDS_MAX, "card_ids"), "card_ids"),
    reasons: distinct(boundedList(o.reasons, LOT_REASONS_MAX, "reasons").map(readReason), String, "reasons"),
    state,
    merged_into: merged_into === null ? null : readConflictId(merged_into, "merged_into"),
    resolution_id: resolution_id === null ? null : readResolutionId(resolution_id),
  };
}

/** The summary fields of a conflict served among others, the rest left behind. Throws TypeError. */
export function pickLotConflictSummary(raw: unknown): RoadmapLotConflictSummary {
  const o = Object(raw) as Record<string, unknown>;
  return readConflictSummary(Object.fromEntries(CONFLICT_SUMMARY_KEYS.map((key) => [key, o[key]])));
}

/** The bytes of one summary's lists, counted as the upstream counts them to cut its page. */
function conflictListBytes(raw: unknown): number {
  const o = exactly(raw, CONFLICT_SUMMARY_KEYS, "lot conflict");
  return (["lot_ids", "card_ids", "reasons"] as const).reduce(
    (bytes, key) => bytes + utf8Bytes(JSON.stringify(list(o[key], key))),
    0
  );
}

/** The `[project_key, id]` of a lot, where a page of lots stopped. */
function readLotsCursor(value: unknown, where = "lots_next"): [string, string] {
  const entries = list(value, where);
  if (entries.length !== 2) throw new TypeError(`${where} must name a project and a lot`);
  return [readProjectKey(entries[0]), readId(entries[1], where)];
}

/** Whether `a` comes before `b` in the order the lots are listed by: project, then id. */
const lotsBefore = (a: readonly [string, string], b: readonly [string, string]): boolean =>
  a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);

/** A paged list is not empty, runs strictly after the cursor asked and ends on the lot `next` names. */
function checkLotsRun(lots: unknown[] | null, next: readonly [string, string], after: readonly [string, string] | undefined): void {
  if (lots === null || lots.length === 0) throw new TypeError("lots_next comes without lots");
  let last = after;
  for (const raw of lots) {
    const o = Object(raw) as Record<string, unknown>;
    const key: [string, string] = [readProjectKey(o.project_key), readId(o.id, "lot id")];
    if (last !== undefined && !lotsBefore(last, key)) throw new TypeError("lots are not listed in order after lots_after");
    last = key;
  }
  if (last![0] !== next[0] || last![1] !== next[1]) throw new TypeError("lots_next is not the last lot listed");
}

const revsObject = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("lot_queue_revs must be an object by project then lot");
  }
  return value as Record<string, unknown>;
};

/**
 * A paged list of queue revisions is not empty, holds LOT_REVS_PAGE entries at most, all after the cursor asked,
 * and its greatest entry is the one `next` names. The entries come in an object, which keeps no order of its own.
 * Returns the entries counted.
 */
function readQueueRevSlice(raw: unknown, next: readonly [string, string], after: readonly [string, string] | undefined): number {
  let count = 0;
  let last: [string, string] | undefined;
  for (const [project, lots] of Object.entries(revsObject(raw))) {
    readProjectKey(project);
    for (const lotId of Object.keys(revsObject(lots))) {
      readId(lotId, "lot_queue_revs");
      const key: [string, string] = [project, lotId];
      if (after !== undefined && !lotsBefore(after, key)) {
        throw new TypeError("lot_queue_revs lists an entry that is not after lot_revs_after");
      }
      if (last === undefined || lotsBefore(last, key)) last = key;
      count += 1;
      if (count > LOT_REVS_PAGE) throw new TypeError(`lot_queue_revs holds more than ${LOT_REVS_PAGE} entries`);
    }
  }
  if (last === undefined) throw new TypeError("lot_queue_revs_next comes without entries");
  if (last[0] !== next[0] || last[1] !== next[1]) throw new TypeError("lot_queue_revs_next is not the last entry listed");
  return count;
}

/**
 * The queue revisions of a page, refused whole on the first fault. They are a whole list beside `queue_revs`,
 * which an upstream that does not page them always sends and one that does never does, else a slice; a reading
 * keeps the way it first took them. The first slice of an upstream with none lists none and names no cursor.
 * `paged` is the entries of a slice.
 */
function readQueueRevsPart(
  o: Record<string, unknown>,
  asked: LotPullCursors,
  mode: LotRevsMode,
  heldRevs: number,
  revsMax: number
): { kind: LotPullPage["lot_queue_revs_kind"]; next: [string, string] | null; mark: number | null; paged: number } {
  const next = o.lot_queue_revs_next === undefined ? null : readLotsCursor(o.lot_queue_revs_next, "lot_queue_revs_next");
  const mark =
    o.lot_queue_revs_high_water === undefined ? null : readCursor(o.lot_queue_revs_high_water, 0, "lot_queue_revs_high_water");
  if (asked.lot_revs_high_water !== undefined && mark !== null && mark !== asked.lot_revs_high_water) {
    throw new TypeError(`lot_queue_revs_high_water moved from ${asked.lot_revs_high_water} within a reading`);
  }
  const kind = o.lot_queue_revs === undefined ? "none" : o.queue_revs !== undefined ? "whole" : "paged";
  if (kind === "none" && next !== null) throw new TypeError("lot_queue_revs_next comes without entries");
  if (kind === "whole" && next !== null) throw new TypeError("lot_queue_revs_next comes beside a whole list");
  if (kind !== "none" && mode !== "unknown" && mode !== kind) {
    throw new TypeError(`the queue revisions came ${kind} in a reading that took them ${mode}`);
  }
  let paged = 0;
  if (kind === "paged" && next !== null) paged = readQueueRevSlice(o.lot_queue_revs, next, asked.lot_revs_after);
  else if (kind === "paged" && (asked.lot_revs_after !== undefined || Object.keys(revsObject(o.lot_queue_revs)).length > 0)) {
    throw new TypeError("lot_queue_revs lists entries but names no lot_queue_revs_next");
  }
  // A whole list replaces the one before it, so it is bounded alone. Negated so that a count that is no number is refused too.
  const would = kind === "whole" ? queueRevEntries(o.lot_queue_revs) : heldRevs + paged;
  if (!(would <= revsMax)) throw new TypeError(`the reading would list ${would} queue revisions, ${revsMax} at most`);
  return { kind, next, mark, paged };
}

function readUpstreamLotRev(raw: unknown): RoadmapLotUpstreamRev {
  const o = exactly(raw, LOT_STATE_KEYS, "lot state");
  return {
    project_key: readProjectKey(o.project_key),
    lot_id: readNamedLotId(o.lot_id),
    upstream_rev: readCursor(o.upstream_rev, 0, "upstream_rev"),
  };
}

function readTombstone(raw: unknown): RoadmapLotTombstone {
  const o = exactly(raw, TOMBSTONE_KEYS, "tombstone");
  return {
    project_key: readProjectKey(o.project_key),
    lot_id: readNamedLotId(o.lot_id),
    closed_at: readDate(o.closed_at, "closed_at"),
    final_queue_rev: readCursor(o.final_queue_rev, 0, "final_queue_rev"),
  };
}

/**
 * The lot fields of one page, rebuilt from the listed keys and refused whole on
 * the first fault: a part taken would leave its cursor past what was dropped.
 * `held` is the number of entries the reading has already taken, `heldLots` the lots among them.
 */
export function readLotPullPage(
  raw: unknown,
  asked: LotPullCursors,
  held: number,
  heldLots = 0,
  lotsMax = LOT_READING_LOTS_MAX,
  heldRevs = 0,
  revsMax = LOT_READING_REVS_MAX,
  revsMode: LotRevsMode = "unknown"
): { ok: true; page: LotPullPage } | { ok: false; error: string } {
  try {
    const o = exactly(raw, PULL_PAGE_KEYS, "page");
    const broker_id = text(o.broker_id, "broker_id");
    if (!BROKER_ID_REGEX.test(broker_id)) throw new TypeError("broker_id is malformed");
    if (typeof o.snapshot_complete !== "boolean") throw new TypeError("snapshot_complete must be a boolean");
    const highWater = readCursor(o.lot_states_high_water, 0, "lot_states_high_water");
    if (asked.lot_states_high_water !== undefined && highWater !== asked.lot_states_high_water) {
      throw new TypeError(`lot_states_high_water moved from ${asked.lot_states_high_water} within a reading`);
    }
    const statesNext = readCursor(o.lot_states_next, asked.lot_states_since ?? 0, "lot_states_next");
    if (statesNext > highWater) throw new TypeError("lot_states_next is past the high-water mark");
    const latest =
      o.lot_states_latest === undefined && !o.snapshot_complete
        ? null
        : readCursor(o.lot_states_latest, highWater, "lot_states_latest");
    const states = boundedList(o.lot_states, LOT_STATE_PAGE, "lot_states");
    const facts = boundedList(o.facts, LOT_FACT_PAGE, "facts");
    const conflicts = boundedList(o.lot_conflicts, LOT_CONFLICT_PAGE, "lot_conflicts");
    const tombstones = boundedList(o.tombstones, LOT_TOMBSTONE_PAGE, "tombstones");
    const lotsNext = o.lots_next === undefined ? null : readLotsCursor(o.lots_next);
    // Whole beside no cursor: the one list an upstream that does not page them writes.
    const lots =
      o.lots === undefined ? null : boundedList(o.lots, lotsNext === null ? LOT_READING_ITEMS_MAX : LOT_LIST_PAGE, "lots");
    if (lotsNext !== null) checkLotsRun(lots, lotsNext, asked.lots_after);
    const pagedLots = lotsNext === null ? 0 : lots!.length;
    // Negated so that a count that is no number is refused too.
    if (!(heldLots + pagedLots <= lotsMax)) {
      throw new TypeError(`the reading would list ${heldLots + pagedLots} lots, ${lotsMax} at most`);
    }
    const revs = readQueueRevsPart(o, asked, revsMode, heldRevs, revsMax);
    const pagedRevs = revs.paged;
    if (
      !(
        held + states.length + facts.length + conflicts.length + tombstones.length + pagedLots + pagedRevs <=
        LOT_READING_ITEMS_MAX
      )
    ) {
      throw new TypeError(`the reading would take more than ${LOT_READING_ITEMS_MAX} entries`);
    }
    // One summary is served whatever its size, so that no conflict can stall the pages.
    if (conflicts.length > 1 && conflicts.reduce<number>((n, c) => n + conflictListBytes(c), 0) > LOT_CONFLICT_PAGE_BYTES) {
      throw new TypeError(`the lists of the lot conflicts pass ${LOT_CONFLICT_PAGE_BYTES} bytes`);
    }
    return {
      ok: true,
      page: {
        broker_id,
        lot_states: distinct(states.map(readUpstreamLotRev), lotKey, "lot_states"),
        lot_states_next: statesNext,
        lot_states_high_water: highWater,
        facts: distinct(facts.map(readWireLotFact), ({ fact }) => fact.fact_id, "facts"),
        facts_next: readCursor(o.facts_next, asked.facts_since, "facts_next"),
        lot_conflicts: distinct(conflicts.map(readConflictSummary), (c) => c.conflict_id, "lot_conflicts"),
        conflicts_next: readCursor(o.conflicts_next, asked.conflicts_since, "conflicts_next"),
        tombstones: distinct(tombstones.map(readTombstone), lotKey, "tombstones"),
        tombstones_next: readCursor(o.tombstones_next, asked.tombstones_since, "tombstones_next"),
        snapshot_complete: o.snapshot_complete,
        lot_states_latest: latest,
        lots,
        lots_next: lotsNext,
        lot_queue_revs: o.lot_queue_revs,
        lot_queue_revs_next: revs.next,
        lot_queue_revs_kind: revs.kind,
        lot_queue_revs_high_water: revs.mark,
      },
    };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return { ok: false, error: `unreadable lot page: ${error.message}` };
  }
}

// --- What the facts held of some lots tell of their executions ---

export const LOT_EFFECT_EXECUTIONS_MAX = 32;
export const LOT_EFFECT_SENDS_MAX = 32;
/** The most sends the entries of one answer list together. */
export const LOT_EFFECT_SENDS_TOTAL_MAX = 256;
/** Past either bound on the fact rows held of the lots of one conflict, none of their effects is served. */
export const LOT_EFFECT_FACTS_MAX = 10_000;
export const LOT_EFFECT_FACT_BYTES_MAX = 8 * 1024 * 1024;
const LOT_EFFECT_OPERATION_REGEX = /^[A-Za-z0-9:_-]{1,128}$/;

/** One stored fact with what its database alone knows of it; `fact` is null for one it cannot serve. */
export interface HeldLotFact {
  seq: number;
  fact: LotFact | null;
  written_here: boolean;
  relayed_by: string | null;
  received_at: string | null;
}

/** The sends a fact speaks of. */
function sendsNamed(fact: LotFact): readonly SendKey[] {
  if (fact.kind === "send") return [{ origin_broker_id: fact.origin_broker_id, ...fact.payload }];
  if (fact.kind === "claim") return [fact.payload];
  return fact.kind === "settle" ? fact.payload.sends : [];
}

type HeldExecution = Omit<RoadmapLotEffectExecution, "controller" | "state" | "sends" | "sends_total"> & {
  own: boolean;
  closed: boolean;
  sends: Map<string, RoadmapLotEffectSend>;
};

/**
 * The executions told by the facts held of some lots, given in the order they were stored. Two origins naming
 * one execution make two entries, and an entry takes the sends of its own origin alone. `controllers` names
 * the controlling peer of the executions run on the serving broker, `waiting` the rows of these lots not yet
 * facts. Open executions come first, then the latest heard of; unsettled sends first, then the oldest.
 */
export function foldLotEffects(
  held: readonly HeldLotFact[],
  controllers: ReadonlyMap<string, string>,
  waiting: number
): RoadmapLotConflictEffects {
  let facts_seq = 0;
  let unreadable = waiting;
  const entries = new Map<string, HeldExecution>();
  for (const { seq, fact, written_here, relayed_by, received_at } of held) {
    facts_seq = Math.max(facts_seq, seq);
    if (fact === null) {
      unreadable += 1;
      continue;
    }
    const { lot_id, execution_ref, origin_broker_id } = fact;
    const last_fact = { kind: fact.kind, seq, received_at };
    const name = JSON.stringify([lot_id, execution_ref, origin_broker_id]);
    let entry = entries.get(name);
    if (!entry) {
      const named = { lot_id, execution_ref, origin_broker_id, relayed_by };
      entry = { ...named, interrupt_reason: null, last_fact, own: false, closed: false, sends: new Map() };
      entries.set(name, entry);
    }
    entry.last_fact = last_fact;
    entry.own ||= written_here;
    if (fact.kind === "close") entry.closed = true;
    if (fact.kind === "interrupt") entry.interrupt_reason ??= fact.payload.reason;
    let leftOut = false;
    for (const key of sendsNamed(fact)) {
      const { card_id, operation_id } = key;
      const grammatical = ROADMAP_ID_REGEX.test(card_id) && LOT_EFFECT_OPERATION_REGEX.test(operation_id);
      if (key.origin_broker_id !== origin_broker_id || !grammatical) {
        leftOut = true;
        continue;
      }
      const sendName = JSON.stringify([key.operator_id, operation_id, card_id]);
      let send = entry.sends.get(sendName);
      if (!send) entry.sends.set(sendName, (send = { card_id, operation_id, claimed: false, settled: false }));
      if (fact.kind === "claim") send.claimed = true;
      if (fact.kind === "settle") send.settled = true;
    }
    if (leftOut) unreadable += 1;
  }
  const ordered = [...entries.values()].sort((a, b) => Number(a.closed) - Number(b.closed) || b.last_fact.seq - a.last_fact.seq);
  let room = LOT_EFFECT_SENDS_TOTAL_MAX;
  const executions = ordered.slice(0, LOT_EFFECT_EXECUTIONS_MAX).map((entry): RoadmapLotEffectExecution => {
    const { own, closed, sends, interrupt_reason, last_fact, ...named } = entry;
    const all = [...sends.values()].sort((a, b) => Number(a.settled) - Number(b.settled));
    const listed = all.slice(0, Math.min(LOT_EFFECT_SENDS_MAX, room));
    room -= listed.length;
    return {
      ...named,
      controller: own ? controllers.get(named.execution_ref) ?? null : null,
      state: closed ? "closed" : interrupt_reason === null ? "running" : "interrupted",
      interrupt_reason,
      sends_total: all.length,
      sends: listed,
      last_fact,
    };
  });
  return { facts_seq, unreadable, executions_total: ordered.length, executions };
}

const EXECUTION_STATES: Record<LotExecutionState, true> = { running: true, interrupted: true, closed: true };
const EFFECTS_KEYS = keysOf<RoadmapLotConflictEffects>({
  facts_seq: true,
  unreadable: true,
  executions_total: true,
  executions: true,
});
const EFFECT_EXECUTION_KEYS = keysOf<RoadmapLotEffectExecution>({
  lot_id: true,
  execution_ref: true,
  origin_broker_id: true,
  relayed_by: true,
  controller: true,
  state: true,
  interrupt_reason: true,
  sends_total: true,
  sends: true,
  last_fact: true,
});
const EFFECT_SEND_KEYS = keysOf<RoadmapLotEffectSend>({ card_id: true, operation_id: true, claimed: true, settled: true });
const LAST_FACT_KEYS = keysOf<RoadmapLotEffectExecution["last_fact"]>({ kind: true, seq: true, received_at: true });

function readListed<T extends string>(value: unknown, table: Record<T, unknown>, where: string): T {
  const name = text(value, where);
  if (!Object.hasOwn(table, name)) throw new TypeError(`${where} is not a listed one`);
  return name as T;
}

/** A peer id or a replica id, or null. */
function readHolder(value: unknown, where: string): string | null {
  if (value === null) return null;
  const holder = text(value, where);
  if (!ROADMAP_LOT_AUTHOR_REGEX.test(holder)) throw new TypeError(`${where} is malformed`);
  return holder;
}

function readFlag(value: unknown, where: string): boolean {
  if (typeof value !== "boolean") throw new TypeError(`${where} must be a boolean`);
  return value;
}

function readEffectSend(raw: unknown): RoadmapLotEffectSend {
  const o = exactly(raw, EFFECT_SEND_KEYS, "send");
  const operation_id = text(o.operation_id, "operation_id");
  if (!LOT_EFFECT_OPERATION_REGEX.test(operation_id)) throw new TypeError("operation_id is malformed");
  return {
    card_id: readId(o.card_id, "card_id"),
    operation_id,
    claimed: readFlag(o.claimed, "claimed"),
    settled: readFlag(o.settled, "settled"),
  };
}

function readEffectExecution(raw: unknown): RoadmapLotEffectExecution {
  const o = exactly(raw, EFFECT_EXECUTION_KEYS, "execution");
  const origin_broker_id = text(o.origin_broker_id, "origin_broker_id");
  if (!BROKER_ID_REGEX.test(origin_broker_id)) throw new TypeError("origin_broker_id is malformed");
  const sends_total = readCursor(o.sends_total, 0, "sends_total");
  const sends = boundedList(o.sends, LOT_EFFECT_SENDS_MAX, "sends").map(readEffectSend);
  const last = exactly(o.last_fact, LAST_FACT_KEYS, "last_fact");
  return {
    lot_id: readNamedLotId(o.lot_id),
    execution_ref: readId(o.execution_ref, "execution_ref"),
    origin_broker_id,
    relayed_by: readHolder(o.relayed_by, "relayed_by"),
    controller: readHolder(o.controller, "controller"),
    state: readListed(o.state, EXECUTION_STATES, "state"),
    interrupt_reason:
      o.interrupt_reason === null ? null : readListed(o.interrupt_reason, INTERRUPTION_REASONS, "interrupt_reason"),
    sends_total,
    sends,
    last_fact: {
      kind: readListed<LotFact["kind"]>(last.kind, PAYLOAD_KEYS, "last_fact kind"),
      seq: readCursor(last.seq, 1, "last_fact seq"),
      received_at: last.received_at === null ? null : readDate(last.received_at, "received_at"),
    },
  };
}

/** The effects of a conflict as another broker serves them, rebuilt and refused whole on the first fault. Throws TypeError. */
export function readLotEffects(raw: unknown): RoadmapLotConflictEffects {
  const o = exactly(raw, EFFECTS_KEYS, "effects");
  const executions_total = readCursor(o.executions_total, 0, "executions_total");
  const executions = boundedList(o.executions, LOT_EFFECT_EXECUTIONS_MAX, "executions").map(readEffectExecution);
  if (executions.length !== Math.min(executions_total, LOT_EFFECT_EXECUTIONS_MAX)) {
    throw new TypeError("executions does not list what executions_total counts");
  }
  // In the order served, each execution lists all it can: a shorter list would pass for the whole.
  let room = LOT_EFFECT_SENDS_TOTAL_MAX;
  for (const { sends, sends_total } of executions) {
    if (sends.length !== Math.min(sends_total, LOT_EFFECT_SENDS_MAX, room)) {
      throw new TypeError("sends does not list what sends_total and the room left count");
    }
    room -= sends.length;
  }
  return {
    facts_seq: readCursor(o.facts_seq, 0, "facts_seq"),
    unreadable: readCursor(o.unreadable, 0, "unreadable"),
    executions_total,
    executions: distinct(executions, (e) => JSON.stringify([e.lot_id, e.execution_ref, e.origin_broker_id]), "executions"),
  };
}

const EFFECTS_OMISSIONS: Record<RoadmapLotEffectsOmission, true> = { facts_over_limit: true, facts_over_bytes: true };

/**
 * What a conflict detail served by another broker says of its executions: the effects, why they are omitted,
 * or neither from a broker that serves neither. Throws TypeError, on both too.
 */
export function readLotEffectsPart(raw: {
  effects?: unknown;
  effects_omitted?: unknown;
}): Pick<RoadmapLotConflictDetail, "effects" | "effects_omitted"> {
  const { effects, effects_omitted } = raw;
  if (effects_omitted === undefined) return effects === undefined ? {} : { effects: readLotEffects(effects) };
  if (effects !== undefined) throw new TypeError("effects are either served or omitted");
  return { effects_omitted: readListed(effects_omitted, EFFECTS_OMISSIONS, "effects_omitted") };
}

const CARD_PLACE_KEYS = keysOf<RoadmapLotCardPlace>({ card_id: true, lot_id: true, queue: true, terminal: true });

function readCardPlace(raw: unknown): RoadmapLotCardPlace {
  const o = exactly(raw, CARD_PLACE_KEYS, "card place");
  const { queue } = o;
  if (queue !== null && !isValidQueueRank(queue)) throw new TypeError("queue must be a positive integer or null");
  return {
    card_id: readId(o.card_id, "card_id"),
    lot_id: o.lot_id === null ? null : readId(o.lot_id, "lot_id"),
    queue,
    terminal: readFlag(o.terminal, "terminal"),
  };
}

/** The card places of a conflict detail served by another broker, or nothing from one that serves none. Throws TypeError. */
export function readLotCardPlacesPart(raw: { card_places?: unknown }): Pick<RoadmapLotConflictDetail, "card_places"> {
  if (raw.card_places === undefined) return {};
  const places = boundedList(raw.card_places, LOT_CONFLICT_CARD_PLACES_MAX, "card_places").map(readCardPlace);
  return { card_places: distinct(places, (place) => place.card_id, "card_places") };
}

const DEFAULT_QUEUE_KEYS = keysOf<RoadmapLotDefaultQueue>({ rev: true, waves: true });
const DEFAULT_QUEUE_OMISSIONS: Record<RoadmapLotDefaultQueueOmission, true> = { queue_over_limit: true };

/**
 * What a conflict detail served by another broker says of the default queue: its waves, read at the revision
 * the detail names, why they are omitted, or neither from a broker that serves neither. Throws TypeError.
 */
export function readLotDefaultQueuePart(raw: {
  default_queue?: unknown;
  default_queue_omitted?: unknown;
  default_queue_rev?: unknown;
}): Pick<RoadmapLotConflictDetail, "default_queue" | "default_queue_omitted"> {
  const { default_queue, default_queue_omitted } = raw;
  if (default_queue_omitted !== undefined) {
    if (default_queue !== undefined) throw new TypeError("the default queue is either served or omitted");
    return { default_queue_omitted: readListed(default_queue_omitted, DEFAULT_QUEUE_OMISSIONS, "default_queue_omitted") };
  }
  if (default_queue === undefined) return {};
  const queue = exactly(default_queue, DEFAULT_QUEUE_KEYS, "default_queue");
  const rev = readCursor(queue.rev, 0, "default_queue rev");
  if (rev !== raw.default_queue_rev) throw new TypeError("default_queue is read at another revision than default_queue_rev");
  const seen = new Set<string>();
  const waves = boundedList(queue.waves, QUEUE_DELTA_MAX_IDS, "default_queue waves").map((wave) => {
    const ids = boundedList(wave, QUEUE_DELTA_MAX_IDS - seen.size, "a wave of the default queue").map((id) =>
      readId(id, "a card id of the default queue")
    );
    if (ids.length === 0) throw new TypeError("a wave of the default queue is empty");
    for (const id of ids) {
      if (seen.has(id)) throw new TypeError("the default queue names a card twice");
      seen.add(id);
    }
    return ids;
  });
  return { default_queue: { rev, waves } };
}
