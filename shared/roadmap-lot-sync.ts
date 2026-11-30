// Pure model of named lots processed on brokers that cannot reach each other:
// identities, frozen bases and how two branches compare. No I/O, no authority.

import { isNamedRoadmapLot, type RoadmapLot } from "./roadmap-lot.ts";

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
  payload: { epoch: number };
};

export type LotFact =
  | LotStartFact
  | (LotFactBase & { kind: "send"; payload: { operator_id: string; operation_id: string; card_id: string } })
  | (LotFactBase & { kind: "settle"; payload: { sends: readonly SendKey[] } })
  | (LotFactBase & { kind: "interrupt" | "close" | "claim"; payload: Record<string, never> });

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
const PAYLOAD_KEYS: Record<LotFact["kind"], readonly string[]> = {
  start: ["epoch"],
  interrupt: [],
  close: [],
  send: ["operator_id", "operation_id", "card_id"],
  claim: [],
  settle: ["sends"],
};
const SEND_KEYS = ["origin_broker_id", "operator_id", "operation_id", "card_id"];

/** An unlisted key is where a credential would travel, so it refuses the fact. */
function exactly(value: unknown, keys: readonly string[], where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${where} must be an object`);
  }
  const extra = Object.keys(value).find((key) => !keys.includes(key));
  if (extra !== undefined) throw new TypeError(`${where} takes no key '${extra}'`);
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

const idSet = (value: unknown, where: string): string[] => sortedSet(list(value, where).map((id) => text(id, where)));

function canonicalPayload(kind: LotFact["kind"], raw: unknown): object {
  const payload = exactly(raw, PAYLOAD_KEYS[kind], `${kind} payload`);
  if (kind === "start") {
    // JSON writes NaN and Infinity as null, which would give two contents one text.
    if (!Number.isSafeInteger(payload.epoch)) throw new TypeError("epoch must be a finite integer");
    return { epoch: payload.epoch };
  }
  if (kind === "send") {
    return {
      operator_id: text(payload.operator_id, "operator_id"),
      operation_id: text(payload.operation_id, "operation_id"),
      card_id: text(payload.card_id, "card_id"),
    };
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
}

/** Records a local gesture: the first one freezes `seen`, the later ones keep that base. */
export function freezeBase(state: LotSyncState, seen: LotBase | null, proposal: LotSnapshot): LotSyncState {
  return state.local === null ? { ...state, base: seen, local: proposal } : { ...state, local: proposal };
}

export function adoptPull(state: LotSyncState, remote: UpstreamLotSnapshot): LotSyncState {
  return state.local === null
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

export type LotConflictReason =
  | "identity"
  | "unknown_base"
  | "remote_absent"
  | "closed_vs_work"
  | "name"
  | "color"
  | "closure"
  | "membership"
  | "waves";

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
 * side conflicts. The caller still checks open executions and sends before
 * applying a closure.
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
    const open = localClosed ? remote : local;
    const worked = open.execution_refs.some((ref) => !seen.execution_refs.includes(ref));
    if (!worked && differences(seen, open).length === 0) return settle(localClosed ? local : remote, local, remote);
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

/** The executions a start follows through recognised closures, and whether every fact it rests on is held. */
function predecessorsOf(
  start: LotStartFact,
  facts: ReadonlyMap<string, LotFact>
): { executions: Set<string>; complete: boolean } {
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
      const earlier = [...facts.values()].filter(
        (fact): fact is LotStartFact => fact.kind === "start" && fact.execution_ref === closure.execution_ref
      );
      if (earlier.length === 0) complete = false;
      pending.push(...earlier);
    }
  }
  return { executions, complete };
}

export type StartRelation = "same" | "a_after_b" | "b_after_a" | "concurrent" | "awaiting_parents";

/** Causality between two starts of one lot, from their frontiers; epochs and dates play no part. */
export function relateStarts(a: LotStartFact, b: LotStartFact, facts: ReadonlyMap<string, LotFact>): StartRelation {
  if (a.execution_ref === b.execution_ref) return "same";
  const beforeA = predecessorsOf(a, facts);
  const beforeB = predecessorsOf(b, facts);
  if (!beforeA.complete || !beforeB.complete) return "awaiting_parents";
  if (beforeA.executions.has(b.execution_ref)) return "a_after_b";
  return beforeB.executions.has(a.execution_ref) ? "b_after_a" : "concurrent";
}
