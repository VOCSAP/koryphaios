// Offline replica, Deck side. Two units, both reachable without electron:
//   * the response sanitizers of desktop/src/main/roadmap-service.ts, fed the
//     hostile shapes a broker (or anything answering on its port) can produce;
//   * desktop/src/shared/roadmap-sync.ts, the pure diff the resolution dialog
//     renders.
// A replica serves rows it received from a machine this Deck has no
// relationship with, so "the broker already sanitizes it" is not an argument
// here -- these guards are the last line before the operator arbitrates.

import { test, expect } from "bun:test";
import {
  fetchRoadmapSyncStatus,
  RoadmapRequestError,
  sanitizeSyncConflicts,
  sanitizeSyncStatus,
  fetchLotConflictDetail,
  fetchLotConflicts,
  LOT_CONFLICT_LIST_MAX,
  LOT_STATUS_LIST_MAX,
  configureRoadmapSigner,
  postAtomicDispatch,
  resetRoadmapSigner,
  setRoadmapAnswerBound,
  setRoadmapRequestTimeout,
} from "../desktop/src/main/roadmap-service.ts";
import { initDeckLog, onDeckError } from "../desktop/src/main/log.ts";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reachedWithin } from "./_bounded-await.ts";
import {
  ROADMAP_SYNC_RESOLUTIONS,
  ROADMAP_SYNC_TRANSITION_FIELDS,
  conflictFieldDiffs,
  formatSyncValue,
  nextQueueReplacedSeen,
  pendingQueueReplaced,
  queueReplacedDelta,
  sameSyncValue,
} from "../desktop/src/shared/roadmap-sync.ts";
import {
  ROADMAP_SYNC_CONTENT_FIELDS,
  type RoadmapItem,
  type RoadmapSyncConflict,
} from "../desktop/src/shared/types.ts";
import type { AtomicDispatchIntent } from "../shared/types.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function wellFormedItem(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "11111111-2222-3333-4444-555555555555",
    project_key: "github.com/vocsap/x",
    kind: "feature",
    title: "t",
    description: "d",
    rationale: "r",
    context: "c",
    priority: "could",
    value: "medium",
    effort: "medium",
    status: "planned",
    tags: [],
    depends_on: [],
    created_by: "p",
    updated_by: "p",
    created_at: "2026-09-04T00:00:00.000Z",
    updated_at: "2026-09-04T00:00:00.000Z",
    deleted_at: null,
    queue: null,
    locked: false,
    locked_by: null,
    locked_at: null,
    locked_group: null,
    directive: null,
    target_peer_ids: [],
    inactive: false,
    sync_state: "clean",
    lock_scope: null,
    lock_contested_by: [],
    ...patch,
  };
}

// ---------------------------------------------------------------------------
// 1. /roadmap/sync/status
// ---------------------------------------------------------------------------

test("a well-formed replica status survives field for field", () => {
  const status = sanitizeSyncStatus({
    mode: "replica",
    online: false,
    since: "2026-09-05T10:00:00.000Z",
    last_error: "fetch failed",
    last_sync_at: "2026-09-05T09:58:00.000Z",
    cursor: 42,
    conflicts: 3,
    pending_push: 7,
    queue_replaced: 5,
    locks: { local: 1, global: 2, contested: 0, remote: 4 },
  });
  expect(status).toEqual({
    mode: "replica",
    online: false,
    since: "2026-09-05T10:00:00.000Z",
    // Absent from the raw input above: sanitizeSyncStatus's enum pick-list
    // defaults an absent/invalid offline_reason to null, distinct from
    // undefined, so it must be named here rather than left out (card 7974fb83).
    offline_reason: null,
    last_error: "fetch failed",
    last_sync_at: "2026-09-05T09:58:00.000Z",
    cursor: 42,
    conflicts: 3,
    pending_push: 7,
    queue_replaced: 5,
    locks: { local: 1, global: 2, contested: 0, remote: 4 },
  });
});

test.each(["local", "upstream", "replica"])("the lot fact counts of a %s broker survive", (mode) => {
  const status = sanitizeSyncStatus({ mode, lot_blocked_facts: 1, lot_unreadable_facts: 12 });
  expect([status.lot_blocked_facts, status.lot_unreadable_facts]).toEqual([1, 12]);
});

test.each<[string, unknown]>([
  ["zero", 0],
  ["negative", -1],
  ["fractional", 1.5],
  ["textual", "3"],
  ["not a number", Number.NaN],
  ["past the safe integers", 2 ** 53],
])("a lot fact count that is %s is dropped", (_name, count) => {
  const status = sanitizeSyncStatus({ mode: "local", lot_blocked_facts: count, lot_unreadable_facts: count });
  expect([status.lot_blocked_facts, status.lot_unreadable_facts]).toEqual([undefined, undefined]);
});

const LOT_PROJECT = "github.com/vocsap/x";
const LOT_COUNTS = { open_shape: 2, open_fact: 0, refused: 1 };
const BLOCKED = { project_key: LOT_PROJECT, mutation_id: "mutation-1", lot_ids: ["default", "lot-a"], code: "replay_failed" };
const HELD = { project_key: LOT_PROJECT, lot_id: "lot-a", conflict_id: "fact:fact-1" };
const WAITING = { project_key: LOT_PROJECT, conflict_id: "conflict-1", resolution_id: "resolution-1", state: "pending", code: null };
const TURNED_DOWN = { ...WAITING, resolution_id: "resolution-2", state: "refused", code: "lot_resolution_stale" };
const LOT_OFFLINE = { sharing: "supported", blocked: [BLOCKED], conflicts: [HELD], resolutions: [WAITING, TURNED_DOWN] };

test("the lot conflict counts and the offline lot status of a broker survive, each list beside its total", () => {
  const status = sanitizeSyncStatus({
    mode: "replica",
    lot_conflicts: { ...LOT_COUNTS, extra: 1 },
    lot_offline: { ...LOT_OFFLINE, blocked: [{ ...BLOCKED, extra: 1 }] },
  });
  expect(status.lot_conflicts).toEqual(LOT_COUNTS);
  expect(status.lot_offline).toStrictEqual({ ...LOT_OFFLINE, blocked_total: 1, conflicts_total: 1, resolutions_total: 2 } as never);
});

test("a broker that serves no lot conflict field gets none", () => {
  const status = sanitizeSyncStatus({ mode: "replica" });
  expect([status.lot_conflicts, status.lot_offline, status.lot_quarantine]).toEqual([undefined, undefined, undefined]);
});

const QUARANTINED = { project_key: LOT_PROJECT, lot_id: "lot-a", source: "pull" };

test.each(["local", "upstream", "replica"])("the quarantine of a %s broker survives, every source of it", (mode) => {
  const lots = ["startup", "pull", "push-refused"].map((source, i) => ({ ...QUARANTINED, lot_id: `lot-${i}`, source }));
  const status = sanitizeSyncStatus({ mode, lot_quarantine: { total: 3, lots: [{ ...lots[0], extra: 1 }, ...lots.slice(1)], extra: 1 } });
  expect(status.lot_quarantine).toStrictEqual({ total: 3, lots } as never);
});

test.each([LOT_STATUS_LIST_MAX, LOT_STATUS_LIST_MAX + 1])("a quarantine list of %i lots is cut at the bound beside its total", (count) => {
  const lots = Array.from({ length: count }, (_, i) => ({ ...QUARANTINED, lot_id: `lot-${i}` }));
  const status = sanitizeSyncStatus({ mode: "local", lot_quarantine: { total: count, lots } });
  expect(status.lot_quarantine).toEqual({ total: count, lots: lots.slice(0, LOT_STATUS_LIST_MAX) } as never);
});

const quarantineWith = (over: Record<string, unknown>) => ({ total: 2, lots: [QUARANTINED, { ...QUARANTINED, ...over }] });

test.each<[string, unknown]>([
  ["null", null],
  ["lots that are no list", { total: 1, lots: {} }],
  ["an unknown source", quarantineWith({ source: "guessed" })],
  ["a source naming a prototype member", quarantineWith({ source: "toString" })],
  ["a lot id outside the grammar", quarantineWith({ lot_id: "lot a" })],
  ["a project key in capitals", quarantineWith({ project_key: "github.com/VOCSAP/x" })],
  ["a total of zero", { total: 0, lots: [] }],
  ["a total under its list", { total: 1, lots: [QUARANTINED, QUARANTINED] }],
  ["a textual total", { total: "1", lots: [QUARANTINED] }],
  [
    "a bad entry past the bound",
    { total: LOT_STATUS_LIST_MAX + 1, lots: [...Array.from({ length: LOT_STATUS_LIST_MAX }, () => QUARANTINED), {}] },
  ],
])("a quarantine holding %s is said unreadable, never absent", (_name, lot_quarantine) => {
  const status = sanitizeSyncStatus({ mode: "local", pending_push: 4, lot_quarantine });
  expect([status.lot_quarantine, status.pending_push]).toEqual(["unreadable", 4]);
});

const OFFLINE_LISTS = {
  blocked: (i: number) => ({ ...BLOCKED, mutation_id: `mutation-${i}` }),
  conflicts: (i: number) => ({ ...HELD, lot_id: `lot-${i}` }),
  resolutions: (i: number) => ({ ...WAITING, conflict_id: `conflict-${i}`, resolution_id: `resolution-${i}` }),
};

test.each(
  (["blocked", "conflicts", "resolutions"] as const).flatMap((list) =>
    [LOT_STATUS_LIST_MAX, LOT_STATUS_LIST_MAX + 1].map((count) => [list, count] as const),
  ),
)("the offline %s list holding %i entries is cut at the bound beside its total", (list, count) => {
  const entries = Array.from({ length: count }, (_, i) => OFFLINE_LISTS[list](i));
  const view = sanitizeSyncStatus({ mode: "replica", lot_offline: { ...LOT_OFFLINE, [list]: entries } }).lot_offline;
  expect(view).toMatchObject({ [list]: entries.slice(0, LOT_STATUS_LIST_MAX), [`${list}_total`]: count });
});

const UNSHARED = { project_key: LOT_PROJECT, lot_id: "default", waiting: 2, blocked: 0 };
const countedWith = (over: Record<string, unknown>, line: Record<string, unknown> = {}) => ({
  ...LOT_OFFLINE,
  unshared: [{ ...UNSHARED, ...line }],
  unshared_total: 1,
  ...over,
});

test("the journal counts by lot are read with what bounds them, and none of them stands without the list", () => {
  const counts = {
    unshared: [UNSHARED, { ...UNSHARED, lot_id: "lot-a", waiting: 0, blocked: 1 }],
    unshared_total: 300,
    unshared_truncated: true,
    unshared_unreadable: 1,
  };
  const served = { ...counts, unshared: counts.unshared.map((line) => ({ ...line, extra: 1 })) };
  expect(sanitizeSyncStatus({ mode: "replica", lot_offline: { ...LOT_OFFLINE, ...served } }).lot_offline).toMatchObject(counts as never);
  const { unshared: _list, ...alone } = counts;
  const bare = sanitizeSyncStatus({ mode: "replica", lot_offline: { ...LOT_OFFLINE, ...alone } }).lot_offline as object;
  expect(Object.keys(bare).filter((key) => key.startsWith("unshared"))).toEqual([]);
});

test.each<[string, unknown]>([
  ["a count list that is none", countedWith({ unshared: {} })],
  ["a counted lot id outside the grammar", countedWith({}, { lot_id: "lot a" })],
  ["a counted project in capitals", countedWith({}, { project_key: "github.com/VOCSAP/x" })],
  ["a negative waiting count", countedWith({}, { waiting: -1 })],
  ["a fractional blocked count", countedWith({}, { blocked: 1.5 })],
  ["counted lots with no total", countedWith({ unshared_total: undefined })],
  ["a total under the counted lots", countedWith({ unshared_total: 0 })],
  ["a truncation that is not true", countedWith({ unshared_truncated: false })],
  ["unreadable entries counted as zero", countedWith({ unshared_unreadable: 0 })],
  ["a total over the counted lots with no truncation", countedWith({ unshared_total: 2 })],
  ["a truncation of a whole list", countedWith({ unshared_truncated: true })],
  [
    "more counted lots than the bound",
    countedWith({ unshared: Array.from({ length: LOT_STATUS_LIST_MAX + 1 }, () => UNSHARED), unshared_total: LOT_STATUS_LIST_MAX + 1 }),
  ],
])("journal counts holding %s make the offline lot status unreadable", (_name, lot_offline) => {
  expect(sanitizeSyncStatus({ mode: "replica", lot_offline }).lot_offline).toBe("unreadable");
});

test("the status request names the project whose journal counts are asked, and no project otherwise", async () => {
  const bodies: unknown[] = [];
  const stub = Bun.serve({
    port: 0,
    fetch: async (req) => {
      bodies.push(await req.json());
      return Response.json({ mode: "local" });
    },
  });
  try {
    const endpoint = { url: `http://127.0.0.1:${stub.port}`, token: null };
    await fetchRoadmapSyncStatus(endpoint);
    await fetchRoadmapSyncStatus(endpoint, undefined, LOT_PROJECT);
  } finally {
    stub.stop(true);
  }
  expect(bodies).toEqual([{}, { project_key: LOT_PROJECT }]);
});

const heldWith = (over: Record<string, unknown>) => ({ ...LOT_OFFLINE, conflicts: [HELD, { ...HELD, ...over }] });
const blockedWith = (over: Record<string, unknown>) => ({ ...LOT_OFFLINE, blocked: [{ ...BLOCKED, ...over }] });
const resolutionWith = (over: Record<string, unknown>) => ({ ...LOT_OFFLINE, resolutions: [{ ...TURNED_DOWN, ...over }] });

test.each<[string, unknown]>([
  ["null", null],
  ["a list", []],
  ["an unknown sharing", { ...LOT_OFFLINE, sharing: "maybe" }],
  ["blocked entries that are no list", { ...LOT_OFFLINE, blocked: {} }],
  ["an unknown block code", blockedWith({ code: "lot_conflict_full" })],
  ["a block code naming a prototype member", blockedWith({ code: "toString" })],
  ["a short mutation id", blockedWith({ mutation_id: "m1" })],
  ["lot ids that are a text", blockedWith({ lot_ids: "lot-a" })],
  ["a blocked lot id outside the grammar", blockedWith({ lot_ids: ["lot a"] })],
  ["more blocked lots than a mutation lists", blockedWith({ lot_ids: Array.from({ length: 1001 }, (_, i) => `l${i}`) })],
  ["a project key in capitals", heldWith({ project_key: "github.com/VOCSAP/x" })],
  ["a held lot id of 65 characters", heldWith({ lot_id: "l".repeat(65) })],
  ["a conflict id that is a prefix alone", heldWith({ conflict_id: "fact:" })],
  ["a pending resolution holding a code", resolutionWith({ state: "pending" })],
  ["a refused resolution with no code", resolutionWith({ code: null })],
  ["an unknown refusal code", resolutionWith({ code: "nope" })],
  ["an unknown resolution state", resolutionWith({ state: "done" })],
  ["a short resolution id", resolutionWith({ resolution_id: "r" })],
  ["a bad entry past the bound", { ...LOT_OFFLINE, conflicts: [...Array.from({ length: LOT_STATUS_LIST_MAX + 1 }, () => HELD), {}] }],
])("an offline lot status holding %s is said unreadable, and the rest of the status stands", (_name, lot_offline) => {
  const status = sanitizeSyncStatus({ mode: "replica", pending_push: 4, lot_offline });
  expect([status.lot_offline, status.pending_push, status.mode]).toEqual(["unreadable", 4, "replica"]);
});

test.each<[string, unknown]>([
  ["null", null],
  ["a number", 3],
  ["a negative count", { ...LOT_COUNTS, open_shape: -1 }],
  ["a fractional count", { ...LOT_COUNTS, open_fact: 1.5 }],
  ["a textual count", { ...LOT_COUNTS, refused: "1" }],
  ["a missing count", { open_shape: 1, open_fact: 1 }],
])("lot conflict counts that are %s are said unreadable, never absent", (_name, lot_conflicts) => {
  expect(sanitizeSyncStatus({ mode: "local", lot_conflicts }).lot_conflicts).toBe("unreadable");
});

test("an unreadable lot status field is traced once until it reads again, each field on its own", () => {
  const traces: string[] = [];
  const read = (fields: Record<string, unknown>): number => {
    sanitizeSyncStatus({ mode: "replica", ...fields });
    return traces.length;
  };
  read({});
  onDeckError((scope, text) => {
    if (scope === "roadmap") traces.push(text);
  });
  try {
    expect(read({ lot_offline: 1 })).toBe(1);
    expect(read({ lot_offline: 1 })).toBe(1);
    expect(read({ lot_offline: 1, lot_conflicts: 1 })).toBe(2);
    expect(read({ lot_offline: LOT_OFFLINE, lot_conflicts: 1 })).toBe(2);
    expect(read({ lot_offline: 1, lot_conflicts: 1 })).toBe(3);
    expect(read({})).toBe(3);
    expect(read({ lot_conflicts: 1 })).toBe(4);
    expect(traces[0]).toContain("/roadmap/sync/status: lot_offline");
  } finally {
    onDeckError(() => {});
  }
});

const head = (conflict_id: unknown, revision: unknown = 1) => ({ conflict_id, revision });

const headList = (lot_conflict_heads: unknown, complete: unknown = true) => ({
  status: 200,
  body: { items: [], broker_id: "broker-b", lot_conflict_heads, complete } as unknown,
});

type BrokerMode = Parameters<typeof fetchLotConflicts>[2];

async function lotConflictsFrom(answers: (nth: number) => { status: number; body: unknown }, ...given: [mode?: BrokerMode]) {
  // A default parameter would replace a mode given as undefined.
  const mode = (given.length === 0 ? "local" : given[0]) as BrokerMode;
  const asked: unknown[] = [];
  const stub = Bun.serve({
    port: 0,
    fetch: async (req) => {
      asked.push([new URL(req.url).pathname, await req.json()]);
      const answer = answers(asked.length);
      return Response.json(answer.body, { status: answer.status });
    },
  });
  try {
    const outcome = await reachedWithin(
      fetchLotConflicts({ url: `http://127.0.0.1:${stub.port}`, token: null }, LOT_PROJECT, mode).catch((e: unknown) => e),
      "the lot conflict list",
    );
    return { outcome, asked };
  } finally {
    stub.stop(true);
  }
}

const HEADS_ASKED = ["/roadmap/sync/conflicts", { project_key: LOT_PROJECT, lot_offline_protocol: 1, lot_conflict_heads: true }];

test("the open lot conflicts are asked by their heads in one request, each head picked", async () => {
  const served = [{ ...head("c-1"), lot_ids: ["lot-a"] }, head("fact:fact-1", 4)];
  const { outcome, asked } = await lotConflictsFrom(() => headList(served));
  expect(outcome).toStrictEqual({ supported: true, conflicts: [head("c-1"), head("fact:fact-1", 4)], complete: true });
  expect(asked).toEqual([HEADS_ASKED]);
});

test.each<[string, () => unknown]>([
  ["no broker mode", () => undefined],
  ["a signal in the place of the broker mode", () => AbortSignal.timeout(60_000)],
])("a reading given %s is refused before any request", async (_name, given) => {
  const { outcome, asked } = await lotConflictsFrom(() => headList([]), given() as never);
  expect(outcome).toBeInstanceOf(Error);
  expect(asked).toEqual([]);
});

test("a list the broker says it cut is read in one request and said not whole", async () => {
  // A client asking again is answered a whole list, so that it fails here instead of looping.
  const { outcome, asked } = await lotConflictsFrom((nth) => headList([head(`c-${nth}`)], nth > 1));
  expect(outcome).toEqual({ supported: true, conflicts: [head("c-1")], complete: false });
  expect(asked).toEqual([HEADS_ASKED]);
});

test("heads are listed by conflict id, in whatever order they are served", async () => {
  const { outcome } = await lotConflictsFrom(() => headList([head("fact:fact-1"), head("c-2"), head("c-1")]));
  expect(outcome).toEqual({ supported: true, conflicts: [head("c-1"), head("c-2"), head("fact:fact-1")], complete: true });
});

const ENVELOPE = { items: [], broker_id: "broker-b" };
const noHeads = (envelope: Record<string, unknown>) => ({
  status: 200,
  body: { lot_conflict_heads: [], complete: true, ...envelope } as unknown,
});

test.each<[string, BrokerMode, Record<string, unknown>]>([
  ["without items", "local", { broker_id: "broker-b" }],
  ["with items that are no list", "local", { ...ENVELOPE, items: {} }],
  ["holding an item", "local", { ...ENVELOPE, items: [{}] }],
  ["without a broker id", "local", { items: [] }],
  ["with an empty broker id", "local", { ...ENVELOPE, broker_id: "" }],
  ["with a broker id that is no text", "local", { ...ENVELOPE, broker_id: 1 }],
  ["naming no source, from a replica", "replica", ENVELOPE],
  ["naming another source than its pulls, from a replica", "replica", { ...ENVELOPE, lot_conflicts_source: "upstream" }],
])("an empty whole list %s is not read as one", async (_name, mode, envelope) => {
  expect((await lotConflictsFrom(() => noHeads(envelope), mode)).outcome).toBeInstanceOf(Error);
});

test.each<[BrokerMode, Record<string, unknown>]>([
  ["local", ENVELOPE],
  ["upstream", ENVELOPE],
  ["replica", { ...ENVELOPE, lot_conflicts_source: "pulled" }],
])("the empty whole list of a %s broker in its full envelope is read", async (mode, envelope) => {
  expect((await lotConflictsFrom(() => noHeads(envelope), mode)).outcome).toEqual({ supported: true, conflicts: [], complete: true });
});

async function lotDetailFrom(answer: { status: number; body?: unknown; raw?: string }) {
  const asked: unknown[] = [];
  const stub = Bun.serve({
    port: 0,
    fetch: async (req) => {
      asked.push([new URL(req.url).pathname, await req.json()]);
      return answer.raw === undefined
        ? Response.json(answer.body, { status: answer.status })
        : new Response(answer.raw, { status: answer.status, headers: { "content-type": "application/json" } });
    },
  });
  try {
    const outcome = await reachedWithin(
      fetchLotConflictDetail({ url: `http://127.0.0.1:${stub.port}`, token: null }, LOT_PROJECT, "c-1").catch((e: unknown) => e),
      "the lot conflict detail",
    );
    return { outcome, asked };
  } finally {
    stub.stop(true);
  }
}

test.each<[string, { status: number; body: unknown }, unknown]>([
  ["an unknown conflict", { status: 404, body: { error: "unknown lot conflict" } }, { kind: "unknown" }],
  ["a conflict too wide", { status: 409, body: { error: "wide", code: "lot_conflict_too_wide" } }, { kind: "too_wide" }],
])("the detail of %s is an answer", async (_name, answer, expected) => {
  const { outcome, asked } = await lotDetailFrom(answer);
  expect(outcome).toEqual(expected as never);
  expect(asked).toEqual([["/roadmap/sync/conflicts", { project_key: LOT_PROJECT, lot_offline_protocol: 1, conflict_id: "c-1" }]]);
});

test.each<[string, { status: number; body: unknown }]>([
  ["another refusal", { status: 409, body: { error: "exists on a replica broker only" } }],
  ["a server failure", { status: 500, body: { error: "boom" } }],
  ["no detail", { status: 200, body: { items: [] } }],
])("a detail answered with %s throws", async (_name, answer) => {
  expect((await lotDetailFrom(answer)).outcome).toBeInstanceOf(Error);
});

test.each<[string, { status: number; body?: unknown; raw?: string }]>([
  ["a server failure", { status: 500, body: { error: "SECRET-MARKER" } }],
  ["a refusal", { status: 409, body: { error: "SECRET-MARKER", code: "SECRET-MARKER" } }],
  ["a body that is no JSON", { status: 200, raw: "SECRET-MARKER" }],
])("the error thrown for %s on a detail carries the status and no word of the broker", async (_name, answer) => {
  const outcome = (await lotDetailFrom(answer)).outcome as Error;
  expect(outcome.message).toBe(`reading lot conflict c-1 failed (HTTP ${answer.status})`);
  expect(JSON.stringify({ ...outcome, message: outcome.message })).not.toContain("SECRET");
});

test("what a broker said of a refused detail is kept in main.log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lot-detail-log-"));
  initDeckLog(dir);
  try {
    await lotDetailFrom({ status: 500, body: { error: "SECRET-MARKER" } });
    expect(readFileSync(join(dir, "main.log"), "utf-8")).toContain("SECRET-MARKER");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each<[string, { status: number; body: unknown }]>([
  ["no such route", { status: 404, body: { error: "unknown route" } }],
  ["card conflicts alone", { status: 200, body: { items: [] } }],
  ["an empty summary list and no heads", { status: 200, body: { items: [], lot_conflicts: [], complete: true } }],
  ["summaries and no heads", { status: 200, body: { items: [], lot_conflicts: [head("c-1")], complete: true } }],
])("a broker answering %s is said not to support lot conflicts", async (_name, answer) => {
  expect((await lotConflictsFrom(() => answer)).outcome).toEqual({ supported: false });
});

test.each<[string, { status: number; body: unknown }]>([
  ["a server failure", { status: 500, body: { error: "boom" } }],
  ["a refusal", { status: 409, body: { error: "exists on a replica broker only" } }],
  ["null", { status: 200, body: null }],
  ["heads that are no list", headList({})],
  ["null heads", headList(null)],
  ["no completeness", { status: 200, body: { items: [], broker_id: "broker-b", lot_conflict_heads: [] } }],
  ["a textual completeness", headList([], "true")],
  ["a head that is no object", headList(["c-1"])],
  ["a head without a conflict id", headList([{ revision: 1 }])],
  ["a conflict id outside the grammar", headList([head("c 1")])],
  ["a fact conflict id outside the grammar", headList([head("fact:<img>")])],
  ["a head without a revision", headList([{ conflict_id: "c-1" }])],
  ["a null revision", headList([head("c-1", null)])],
  ["a textual revision", headList([head("c-1", "2")])],
  ["a revision of zero", headList([head("c-1", 0)])],
  ["a negative revision", headList([head("c-1", -1)])],
  ["a fractional revision", headList([head("c-1", 1.5)])],
  ["a revision past the safe integers", headList([head("c-1", 2 ** 60)])],
  ["one bad head among good ones", headList([head("c-1"), head("c-2", 0)])],
  ["one conflict named twice", headList([head("c-1"), head("c-2"), head("c-1", 2)])],
])("a lot conflict list answered with %s fails, and is never an empty list", async (_name, answer) => {
  expect((await lotConflictsFrom(() => answer)).outcome).toBeInstanceOf(Error);
});

test.each([LOT_CONFLICT_LIST_MAX, LOT_CONFLICT_LIST_MAX + 1])("a list of %i heads is read whole up to the entry bound and refused past it", async (count) => {
  const all = Array.from({ length: count }, (_, i) => head(`c-${String(i).padStart(3, "0")}`));
  const { outcome } = await lotConflictsFrom(() => headList(all));
  if (count > LOT_CONFLICT_LIST_MAX) expect(outcome).toBeInstanceOf(Error);
  else expect(outcome).toEqual({ supported: true, conflicts: all, complete: true });
});

test("a status read given its own signal ends with it and journals nothing", async () => {
  const stub = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
  const journal: string[] = [];
  onDeckError((_scope, text) => journal.push(text));
  try {
    const endpoint = { url: `http://127.0.0.1:${stub.port}`, token: null };
    const read = fetchRoadmapSyncStatus(endpoint, AbortSignal.timeout(20)).then(
      () => "answered",
      () => "rejected"
    );
    expect(await reachedWithin(read, "the status read ending with its signal", 2000)).toBe("rejected");
    expect(journal).toEqual([]);
  } finally {
    onDeckError(() => {});
    stub.stop(true);
  }
});

test("offline_reason survives a genuine value and is dropped to null for a garbage one", () => {
  expect(sanitizeSyncStatus({ mode: "replica", offline_reason: "refused" }).offline_reason).toBe(
    "refused"
  );
  expect(
    sanitizeSyncStatus({ mode: "replica", offline_reason: "some_future_value_this_client_predates" })
      .offline_reason
  ).toBeNull();
});

test("the upstream broker's ADDRESS is dropped, not merely unused: it never enters the payload", () => {
  // 'roadmap:sync' is an EVENT a paired companion receives, so anything the
  // sanitizer maps travels to the phone. The upstream's URL is host
  // configuration -- the same thing peersConfig:get and peersConfig:summary
  // are refused for. A field left in "because nothing renders it" is one
  // `title=` away from being on screen again, so the guarantee is the ABSENCE
  // of the key, not the absence of a consumer.
  const status = sanitizeSyncStatus({
    mode: "replica",
    upstream_url: "https://broker.internal.example:7899",
    online: true,
  }) as Record<string, unknown>;
  expect(
    Object.keys(status).includes("upstream_url"),
    "no companion-reachable payload may carry the upstream broker URL"
  ).toBe(false);
  // The whole payload serialized: a URL smuggled under another key, or nested
  // in one, fails here too.
  expect(JSON.stringify(status)).not.toContain("broker.internal.example");
  // And the rest of the status still came through, so this is a targeted drop
  // and not a sanitizer that stopped reading its input.
  expect(status.mode).toBe("replica");
  expect(status.online).toBe(true);
});

test("neither is the bearer-token marker nor the local broker URL: the replica status carries no configuration at all", () => {
  // The three field names Settings > Broker owns, and which the companion
  // floor exists to keep on the host. None may reappear on this event by way
  // of a broker that simply answers with them.
  const status = sanitizeSyncStatus({
    mode: "replica",
    upstream_url: "https://u",
    brokerUrl: "https://b",
    hasToken: true,
    broker_token: "s3cr3t",
  }) as Record<string, unknown>;
  for (const field of ["upstream_url", "brokerUrl", "hasToken", "broker_token"]) {
    expect(
      Object.keys(status).includes(field),
      `the replica status must not carry ${field}: it is host configuration, and this event reaches paired companions`
    ).toBe(false);
  }
  expect(JSON.stringify(status)).not.toContain("s3cr3t");
});

test("a non-replica broker's bare { mode } answer stays bare", () => {
  const status = sanitizeSyncStatus({ mode: "upstream" });
  expect(status.mode).toBe("upstream");
  // Guarantee: an absent counter stays ABSENT, never becomes 0 -- the banner
  // and the badge must not display a count nobody reported.
  expect(status.conflicts).toBeUndefined();
  expect(status.pending_push).toBeUndefined();
  expect(status.online).toBeUndefined();
  expect(status.locks).toBeUndefined();
  // queue_replaced drives a TOAST, so a fabricated 0 would silently become the
  // baseline the first real reading is compared against.
  expect(status.queue_replaced).toBeUndefined();
});

test("an unreadable mode falls back to 'local', the INERT value", () => {
  // Guarantee: only a broker that positively says 'replica' turns on the
  // conflicts poll and can raise the offline banner. Every other answer --
  // wrong case, unknown word, wrong type, missing key -- must read as a plain
  // non-replica broker.
  expect(sanitizeSyncStatus({ mode: "REPLICA" }).mode).toBe("local");
  expect(sanitizeSyncStatus({ mode: "mirror" }).mode).toBe("local");
  expect(sanitizeSyncStatus({ mode: 1 }).mode).toBe("local");
  expect(sanitizeSyncStatus({}).mode).toBe("local");
  expect(sanitizeSyncStatus(null).mode).toBe("local");
  expect(sanitizeSyncStatus("replica").mode).toBe("local");
  expect(sanitizeSyncStatus(["replica"]).mode).toBe("local");
});

test("counters take only finite integers; every other JSON shape drops the field", () => {
  // Measured: JSON.parse('{"conflicts":NaN}') throws, so over the wire the
  // reachable shapes are a string, a float and null. The NaN case guards the
  // direct-call path only.
  expect(sanitizeSyncStatus({ mode: "replica", conflicts: "3" }).conflicts).toBeUndefined();
  expect(sanitizeSyncStatus({ mode: "replica", conflicts: 1.5 }).conflicts).toBeUndefined();
  expect(sanitizeSyncStatus({ mode: "replica", conflicts: null }).conflicts).toBeUndefined();
  expect(sanitizeSyncStatus({ mode: "replica", conflicts: NaN }).conflicts).toBeUndefined();
  expect(sanitizeSyncStatus({ mode: "replica", pending_push: 0 }).pending_push).toBe(0);
  // Same pick-list for the counter the toast reads: a float or a numeric
  // string would otherwise produce a delta nobody can interpret.
  expect(sanitizeSyncStatus({ mode: "replica", queue_replaced: "3" }).queue_replaced).toBeUndefined();
  expect(sanitizeSyncStatus({ mode: "replica", queue_replaced: 1.5 }).queue_replaced).toBeUndefined();
  expect(sanitizeSyncStatus({ mode: "replica", queue_replaced: NaN }).queue_replaced).toBeUndefined();
  expect(sanitizeSyncStatus({ mode: "replica", queue_replaced: 0 }).queue_replaced).toBe(0);
  // Number("") is 0, so a sanitizer coercing through Number() would turn an
  // empty string into "nothing pending" instead of "nobody said".
  expect(Number("")).toBe(0);
});

const OUTBOX_REFUSAL = {
  project_key: "github.com/acme/app",
  mutation_id: "m-1",
  reason: "queue_rev" as const,
  status: 409,
  message: "queue moved",
  at: "2026-11-20T10:00:00.000Z",
};

test("queue_outbox crosses the sanitizer field for field, a refusal's optional item_id included", () => {
  const status = sanitizeSyncStatus({
    mode: "replica",
    queue_outbox: {
      pending: 2,
      refused: [{ ...OUTBOX_REFUSAL, item_id: "card-9" }],
      last_failure: "HTTP 503",
    },
  });
  expect(status.queue_outbox).toEqual({
    pending: 2,
    refused: [{ ...OUTBOX_REFUSAL, item_id: "card-9" }],
    last_failure: "HTTP 503",
  });
});

test("the refusal reasons of a lot mutation cross the sanitizer", () => {
  const refused = ["lot_mismatch", "lot_closed"].map((reason) => ({ ...OUTBOX_REFUSAL, reason }));
  expect(
    sanitizeSyncStatus({ mode: "replica", queue_outbox: { pending: 0, refused, last_failure: null } }).queue_outbox
      ?.refused as unknown
  ).toEqual(refused);
});

test("a delivered queue keeps last_failure null instead of dropping the outbox", () => {
  expect(
    sanitizeSyncStatus({ mode: "replica", queue_outbox: { pending: 0, refused: [], last_failure: null } })
      .queue_outbox
  ).toEqual({ pending: 0, refused: [], last_failure: null });
});

test("a malformed queue_outbox is dropped whole, never read as an empty queue", () => {
  for (const bad of [
    null,
    "queue",
    [],
    { refused: [], last_failure: null },
    { pending: "2", refused: [], last_failure: null },
    { pending: 1.5, refused: [], last_failure: null },
    { pending: 1, refused: "none", last_failure: null },
    { pending: 1, refused: [], last_failure: 503 },
    { pending: 1, refused: [] },
  ]) {
    expect(
      sanitizeSyncStatus({ mode: "replica", queue_outbox: bad }).queue_outbox,
      `queue_outbox ${JSON.stringify(bad)} must be dropped`
    ).toBeUndefined();
  }
});

test("queue_outbox refusals keep only well-formed entries, the most recent 20", () => {
  const refused = sanitizeSyncStatus({
    mode: "replica",
    queue_outbox: {
      pending: 0,
      last_failure: null,
      refused: [
        OUTBOX_REFUSAL,
        { ...OUTBOX_REFUSAL, reason: "not_a_reason" },
        { ...OUTBOX_REFUSAL, status: "409" },
        { ...OUTBOX_REFUSAL, message: undefined },
        "garbage",
        ...Array.from({ length: 25 }, (_, i) => ({ ...OUTBOX_REFUSAL, mutation_id: `m-${i}` })),
      ],
    },
  }).queue_outbox!.refused;
  expect(refused).toHaveLength(20);
  expect(refused.at(-1)!.mutation_id).toBe("m-24");
  expect(refused.every((r) => r.reason === "queue_rev")).toBe(true);
});

test("queue_outbox free text is clipped before it reaches the renderer and the companion", () => {
  const long = "x".repeat(5000);
  const outbox = sanitizeSyncStatus({
    mode: "replica",
    queue_outbox: {
      pending: 1,
      last_failure: long,
      refused: [{ ...OUTBOX_REFUSAL, message: long }],
    },
  }).queue_outbox!;
  expect(outbox.last_failure!.length).toBeLessThan(400);
  expect(outbox.refused[0]!.message.length).toBeLessThan(400);
});

test("online is a boolean or absent: a truthy string must not read as online", () => {
  expect(sanitizeSyncStatus({ mode: "replica", online: true }).online).toBe(true);
  expect(sanitizeSyncStatus({ mode: "replica", online: false }).online).toBe(false);
  // Guarantee: `online === false` is what raises the offline banner, so
  // "false" (the string) must not be silently coerced either way.
  expect(sanitizeSyncStatus({ mode: "replica", online: "false" }).online).toBeUndefined();
  expect(sanitizeSyncStatus({ mode: "replica", online: 0 }).online).toBeUndefined();
});

test("ONE unreadable lock counter drops the WHOLE lock set, not just that counter", () => {
  // Guarantee: a partially-readable set would report "0 contested locks" on a
  // broker that simply speaks another shape -- a confident zero over something
  // nobody counted, the exact failure sanitizeFacets already refuses.
  const partial = sanitizeSyncStatus({
    mode: "replica",
    locks: { local: 1, global: 2, contested: "many", remote: 4 },
  });
  expect(partial.locks).toBeUndefined();
  expect(sanitizeSyncStatus({ mode: "replica", locks: [] }).locks).toBeUndefined();
  expect(sanitizeSyncStatus({ mode: "replica", locks: { local: 1 } }).locks).toBeUndefined();
});

test("refused is a counter like the others, absent until a broker reports one", () => {
  // The refusal banner is the ONLY surface naming last_error, so a fabricated
  // zero would hide a real refusal and a fabricated count would raise a banner
  // over nothing.
  expect(sanitizeSyncStatus({ mode: "replica", refused: 2, last_error: "400 bad title" }).refused).toBe(2);
  expect(sanitizeSyncStatus({ mode: "replica", refused: 0 }).refused).toBe(0);
  expect(sanitizeSyncStatus({ mode: "replica" }).refused).toBeUndefined();
  expect(sanitizeSyncStatus({ mode: "replica", refused: "2" }).refused).toBeUndefined();
  expect(sanitizeSyncStatus({ mode: "replica", refused: 1.5 }).refused).toBeUndefined();
  expect(sanitizeSyncStatus({ mode: "replica", refused: null }).refused).toBeUndefined();
  expect(sanitizeSyncStatus({ mode: "replica", refused: NaN }).refused).toBeUndefined();
});

test("refused_locks is its own counter: a refused lock is not a refused change", () => {
  // Both counters feed the poll's change signature, because neither implies a
  // new last_error -- the upstream can refuse the same card twice, or refuse a
  // lock while the message still names a content refusal.
  const status = sanitizeSyncStatus({ mode: "replica", refused: 1, refused_locks: 2 });
  expect(status.refused).toBe(1);
  expect(status.refused_locks).toBe(2);
  expect(sanitizeSyncStatus({ mode: "replica", refused: 1 }).refused_locks).toBeUndefined();
  expect(sanitizeSyncStatus({ mode: "replica", refused_locks: "2" }).refused_locks).toBeUndefined();
  expect(sanitizeSyncStatus({ mode: "replica", refused_locks: 1.5 }).refused_locks).toBeUndefined();
  expect(sanitizeSyncStatus({ mode: "replica", refused_locks: NaN }).refused_locks).toBeUndefined();
});

test("extra broker fields never travel through the status pick-list", () => {
  const status = sanitizeSyncStatus({ mode: "replica", broker_token: "s3cret", replica_id: "r1" });
  expect(Object.keys(status)).not.toContain("broker_token");
  expect(Object.keys(status)).not.toContain("replica_id");
});

// ---------------------------------------------------------------------------
// 2. /roadmap/sync/conflicts
// ---------------------------------------------------------------------------

function wellFormedConflict(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    local: wellFormedItem({ title: "local title", sync_state: "conflict" }),
    remote: wellFormedItem({ title: "remote title", rev: 12, content_rev: 9 }),
    base: { title: "base title" },
    ...patch,
  };
}

test("a well-formed conflict keeps both sides and the upstream revisions", () => {
  const [conflict] = sanitizeSyncConflicts([wellFormedConflict()]);
  expect(conflict).toBeDefined();
  expect(conflict!.local.title).toBe("local title");
  expect(conflict!.remote.title).toBe("remote title");
  expect(conflict!.remote.rev).toBe(12);
  expect(conflict!.remote.content_rev).toBe(9);
  expect(conflict!.base?.title).toBe("base title");
});

test("the local side is accepted as a plain item OR as an upstream row", () => {
  // The broker may serve `local` as a bare RoadmapItem or as the row shape
  // carrying rev/content_rev; either way the card renders. `rev` is dropped by
  // the pick-list; content_rev is an item field (the Save's compare-and-swap
  // revision) and stays the LOCAL row's own counter. What must NEVER travel is the
  // attribution half: locked_by_token and operator_id do not cross in any
  // direction, so a row shaped without them is not a degraded conflict.
  const asRow = wellFormedItem({ title: "local title", rev: 12, content_rev: 9 });
  delete (asRow as Record<string, unknown>).operator_id;
  const [conflict] = sanitizeSyncConflicts([wellFormedConflict({ local: asRow })]);
  expect(conflict).toBeDefined();
  expect(conflict!.local.title).toBe("local title");
  expect(Object.keys(conflict!.local)).not.toContain("rev");
  expect(conflict!.local.content_rev).toBe(9);
  expect(Object.keys(conflict!.local)).not.toContain("locked_by_token");
});

test("a conflict missing EITHER side is dropped, never half-rendered", () => {
  // Guarantee: the dialog offers three irreversible-looking buttons over two
  // columns; one column made of defaults would be arbitration over fiction.
  expect(sanitizeSyncConflicts([wellFormedConflict({ local: null })])).toHaveLength(0);
  expect(sanitizeSyncConflicts([wellFormedConflict({ remote: undefined })])).toHaveLength(0);
  expect(sanitizeSyncConflicts([wellFormedConflict({ local: { id: "x" } })])).toHaveLength(0);
  expect(sanitizeSyncConflicts([wellFormedConflict({ remote: "nope" })])).toHaveLength(0);
  expect(sanitizeSyncConflicts(["nope", 42, null, []])).toHaveLength(0);
});

test("one broken conflict does not take the readable ones with it", () => {
  const items = sanitizeSyncConflicts([
    wellFormedConflict(),
    wellFormedConflict({ local: null }),
    wellFormedConflict(),
  ]);
  expect(items).toHaveLength(2);
});

test("a non-array conflicts payload reads as EMPTY, never throws", () => {
  expect(sanitizeSyncConflicts(undefined)).toEqual([]);
  expect(sanitizeSyncConflicts(null)).toEqual([]);
  expect(sanitizeSyncConflicts({ items: [] })).toEqual([]);
  expect(sanitizeSyncConflicts("[]")).toEqual([]);
});

test("missing revisions default to 0 rather than NaN or undefined", () => {
  const remote = wellFormedItem({ rev: "12", content_rev: null });
  const [conflict] = sanitizeSyncConflicts([wellFormedConflict({ remote })]);
  // Guarantee: the poll's change signature interpolates content_rev, and
  // `undefined`/NaN would make every tick look different from the last, so the
  // renderer would be re-pushed a state that never changed.
  expect(conflict!.remote.rev).toBe(0);
  expect(conflict!.remote.content_rev).toBe(0);
});

test("a base is sanitized to the CONTENT fields only -- no id, no lock, no operator", () => {
  const [conflict] = sanitizeSyncConflicts([
    wellFormedConflict({
      base: { title: "b", locked_by: "agent", operator_id: "op1", queue: 3, id: "other" },
    }),
  ]);
  const base = conflict!.base;
  expect(base).not.toBeNull();
  expect(Object.keys(base!).sort()).toEqual([...ROADMAP_SYNC_CONTENT_FIELDS].sort());
  expect(Object.keys(base!)).not.toContain("locked_by");
  expect(Object.keys(base!)).not.toContain("operator_id");
  expect(Object.keys(base!)).not.toContain("queue");
});

test("a null or unusable base stays null: 'never synced' is a state, not a failure", () => {
  expect(sanitizeSyncConflicts([wellFormedConflict({ base: null })])[0]!.base).toBeNull();
  expect(sanitizeSyncConflicts([wellFormedConflict({ base: "nope" })])[0]!.base).toBeNull();
  expect(sanitizeSyncConflicts([wellFormedConflict({ base: [] })])[0]!.base).toBeNull();
});

test("content_updated_at reaches both full snapshots of a conflict, known or unknown, and never the base", () => {
  const [known] = sanitizeSyncConflicts([
    wellFormedConflict({
      local: wellFormedItem({ content_updated_at: "2026-11-10T08:00:00.000Z" }),
      remote: wellFormedItem({ content_updated_at: "2026-11-12T09:30:00.000Z", rev: 4, content_rev: 3 }),
      base: { title: "b", content_updated_at: "2026-11-01T00:00:00.000Z" },
    }),
  ]);
  expect(known!.local.content_updated_at).toBe("2026-11-10T08:00:00.000Z");
  expect(known!.remote.content_updated_at).toBe("2026-11-12T09:30:00.000Z");
  expect(Object.keys(known!.base!)).not.toContain("content_updated_at");

  const [unknown] = sanitizeSyncConflicts([
    wellFormedConflict({ remote: wellFormedItem({ content_updated_at: 42, rev: 4, content_rev: 3 }) }),
  ]);
  expect(unknown!.local.content_updated_at).toBeNull();
  expect(unknown!.remote.content_updated_at).toBeNull();
});

// ---------------------------------------------------------------------------
// 3. The diff the dialog renders (pure)
// ---------------------------------------------------------------------------

function item(patch: Partial<RoadmapItem>): RoadmapItem {
  return { ...(wellFormedItem() as unknown as RoadmapItem), ...patch };
}

function conflict(
  local: Partial<RoadmapItem>,
  remote: Partial<RoadmapItem>,
  base: RoadmapSyncConflict["base"] = null,
): RoadmapSyncConflict {
  return {
    local: item(local),
    remote: { ...item(remote), rev: 1, content_rev: 1 },
    base,
  };
}

test("only the fields that DIFFER are listed", () => {
  const diffs = conflictFieldDiffs(conflict({ title: "a" }, { title: "b" }));
  expect(diffs.map((d) => d.field)).toEqual(["title"]);
});

test("two identical sides produce no line at all", () => {
  expect(conflictFieldDiffs(conflict({}, {}))).toEqual([]);
});

test("two sides that differ only by content_updated_at are NOT a conflict line", () => {
  expect(
    conflictFieldDiffs(
      conflict({ content_updated_at: "2026-11-10T08:00:00.000Z" }, { content_updated_at: null }),
    ),
  ).toEqual([]);
  expect(
    conflictFieldDiffs(
      conflict(
        { title: "a", content_updated_at: "2026-11-10T08:00:00.000Z" },
        { title: "b", content_updated_at: "2026-11-12T09:30:00.000Z" },
      ),
    ).map((d) => d.field),
  ).toEqual(["title"]);
});

test("the lifecycle fields are listed FIRST and marked, whatever the column order", () => {
  const diffs = conflictFieldDiffs(
    conflict(
      { title: "a", status: "done", deleted_at: null },
      { title: "b", status: "planned", deleted_at: "2026-09-05T00:00:00.000Z" },
    ),
  );
  // Guarantee: a card closed on one side and enriched on the other is read
  // before the wording changes underneath it.
  expect(diffs.map((d) => d.field)).toEqual(["status", "deleted_at", "title"]);
  expect(diffs.filter((d) => d.transition).map((d) => d.field)).toEqual([
    ...ROADMAP_SYNC_TRANSITION_FIELDS,
  ]);
});

test("arrays are compared ELEMENT-WISE, not by reference", () => {
  // Guarantee: `===` on two arrays is always false, so a reference comparison
  // would report tags/depends_on/target_peer_ids as differing on EVERY card
  // and drown the two or three real divergences.
  expect(sameSyncValue(["a", "b"], ["a", "b"])).toBe(true);
  expect(sameSyncValue(["a", "b"], ["b", "a"])).toBe(false);
  expect(sameSyncValue(["a"], ["a", "b"])).toBe(false);
  expect(sameSyncValue([], null)).toBe(false);
  expect(conflictFieldDiffs(conflict({ tags: ["x"] }, { tags: ["x"] }))).toEqual([]);
  expect(
    conflictFieldDiffs(conflict({ tags: ["x"] }, { tags: ["y"] })).map((d) => d.field),
  ).toEqual(["tags"]);
});

test("with a base, each side is told whether IT is the one that changed", () => {
  const diffs = conflictFieldDiffs(
    conflict({ title: "local" }, { title: "base" }, {
      ...({} as RoadmapSyncConflict["base"]),
      kind: "feature",
      title: "base",
      description: "d",
      rationale: "r",
      context: "c",
      priority: "could",
      value: "medium",
      effort: "medium",
      status: "planned",
      tags: [],
      depends_on: [],
      deleted_at: null,
      directive: null,
      target_peer_ids: [],
      inactive: false,
    }),
  );
  expect(diffs).toHaveLength(1);
  expect(diffs[0]!.hasBase).toBe(true);
  expect(diffs[0]!.localChanged).toBe(true);
  expect(diffs[0]!.remoteChanged).toBe(false);
});

test("without a base NEITHER side is marked changed: nothing is known, not 'unchanged'", () => {
  const diffs = conflictFieldDiffs(conflict({ title: "a" }, { title: "b" }, null));
  expect(diffs[0]!.hasBase).toBe(false);
  expect(diffs[0]!.localChanged).toBe(false);
  expect(diffs[0]!.remoteChanged).toBe(false);
});

const LABELS = { empty: "(empty)", none: "(none)", yes: "yes", no: "no" };

test("formatSyncValue never returns a blank cell", () => {
  // Guarantee: a blank cell reads as "this side is missing", which is exactly
  // the distinction the operator is arbitrating -- empty is not absent.
  expect(formatSyncValue("", LABELS)).toBe("(empty)");
  expect(formatSyncValue([], LABELS)).toBe("(empty)");
  expect(formatSyncValue(null, LABELS)).toBe("(none)");
  expect(formatSyncValue(undefined, LABELS)).toBe("(none)");
  expect(formatSyncValue(false, LABELS)).toBe("no");
  expect(formatSyncValue(true, LABELS)).toBe("yes");
  expect(formatSyncValue(["a", "b"], LABELS)).toBe("a, b");
  expect(formatSyncValue("planned", LABELS)).toBe("planned");
});

test("the three resolutions are exactly the ones the broker accepts", () => {
  // The main-process IPC guard validates against this array and the dialog
  // renders one button per entry: a fourth button could not exist without a
  // fourth entry, which the broker would then have to accept.
  expect([...ROADMAP_SYNC_RESOLUTIONS]).toEqual(["remote", "local", "merge_reopen"]);
});

// ---------------------------------------------------------------------------
// 4. The HTTP status a failed roadmap call carries
// ---------------------------------------------------------------------------
// A broker too old to serve /roadmap/sync/status answers 404 on every tick,
// forever. The poll can only stop asking if it can tell that answer from a
// broker that is merely failing, so the status has to survive the throw --
// before this it was flattened into a message string.

async function statusOf(code: number, body: unknown): Promise<unknown> {
  const stub = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(JSON.stringify(body), {
        status: code,
        headers: { "content-type": "application/json" },
      }),
  });
  try {
    return await fetchRoadmapSyncStatus({ url: `http://127.0.0.1:${stub.port}`, token: null }).then(
      () => null,
      (e: unknown) => e
    );
  } finally {
    stub.stop(true);
  }
}

test("a 404 on the sync route throws a RoadmapRequestError carrying 404 and the path", async () => {
  const error = await statusOf(404, { error: "unknown route" });
  expect(error).toBeInstanceOf(RoadmapRequestError);
  expect((error as RoadmapRequestError).status).toBe(404);
  expect((error as RoadmapRequestError).path).toBe("/roadmap/sync/status");
});

test("a failing broker is NOT mistaken for a missing route", async () => {
  // Guarantee: only 404 parks the poll. A 500 or a 503 is an outage the next
  // tick must retry, so the discriminator has to be the status and not the
  // fact that something threw.
  for (const code of [500, 502, 503, 401, 403]) {
    const error = await statusOf(code, { error: "boom" });
    expect((error as RoadmapRequestError).status).toBe(code);
  }
});

test("the error message still carries the broker's own text, as before", async () => {
  const error = await statusOf(404, { error: "unknown route" });
  expect((error as Error).message).toBe("unknown route");
});

test("a transport failure carries NO status: it is a different failure entirely", async () => {
  // Nothing listening: fetch rejects with its own error, which must not be
  // read as a version gap and silence the poll for the rest of the run.
  // The client calls the global fetch, which honours HTTP_PROXY/HTTPS_PROXY: a
  // proxy on the machine would answer 502 for the dead port instead of the
  // connection failing, so loopback is exempted for this request only.
  const dead = { url: "http://127.0.0.1:1", token: null };
  const noProxyKeys = ["NO_PROXY", "no_proxy"];
  const before = noProxyKeys.map((key) => process.env[key]);
  noProxyKeys.forEach((key, i) => {
    process.env[key] = [before[i], "127.0.0.1,localhost"].filter(Boolean).join(",");
  });
  let error: unknown;
  try {
    error = await fetchRoadmapSyncStatus(dead).then(
      () => null,
      (e: unknown) => e
    );
  } finally {
    noProxyKeys.forEach((key, i) => {
      if (before[i] === undefined) delete process.env[key];
      else process.env[key] = before[i];
    });
  }
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(RoadmapRequestError);
});

// ---------------------------------------------------------------------------
// Redirects and the answer bound, on both fetches of the module
// ---------------------------------------------------------------------------

const intent = { operation_id: "op-1", members: [] } as unknown as AtomicDispatchIntent;
const readStatus = (url: string) => fetchRoadmapSyncStatus({ url, token: null });
const dispatch = (url: string) =>
  postAtomicDispatch({ url, token: null }, { action: "execute", intent, groupSecretHash: null });
const detail = (url: string) => fetchLotConflictDetail({ url, token: null }, LOT_PROJECT, "c-1");
const byteLength = (text: string): number => new TextEncoder().encode(text).byteLength;
const redirectWords = (path: string, status: number) => `${path}: the broker answered HTTP ${status}, a redirect the Deck does not follow`;
const boundWords = (path: string, bound: number) => `${path}: the answer is larger than ${bound} bytes`;

async function outcomeOf(call: () => Promise<unknown>): Promise<unknown> {
  configureRoadmapSigner(() => () => ({}));
  try {
    return await reachedWithin(call().catch((e: unknown) => e), "the broker call");
  } finally {
    resetRoadmapSigner();
  }
}

test.each([
  { name: "a roadmap call", status: 302, path: "/roadmap/sync/status", call: readStatus },
  { name: "a roadmap call", status: 307, path: "/roadmap/sync/status", call: readStatus },
  { name: "an atomic dispatch", status: 302, path: "/roadmap/dispatch-atomic", call: dispatch },
  { name: "an atomic dispatch", status: 307, path: "/roadmap/dispatch-atomic", call: dispatch },
])("$name answered $status is refused as a redirect, its target never asked", async ({ status, path, call }) => {
  const asked: string[] = [];
  const stub = Bun.serve({
    port: 0,
    fetch: (req) => {
      const at = new URL(req.url).pathname;
      asked.push(at);
      return at === "/elsewhere"
        ? Response.json({ mode: "local" })
        : Response.json({ error: "SECRET-MARKER" }, { status, headers: { location: "/elsewhere" } });
    },
  });
  try {
    const outcome = (await outcomeOf(() => call(`http://127.0.0.1:${stub.port}`))) as RoadmapRequestError;
    expect(asked).toEqual([path]);
    expect(outcome).toBeInstanceOf(RoadmapRequestError);
    expect(outcome.status).toBe(status);
    expect(outcome.message).toBe(redirectWords(path, status));
  } finally {
    stub.stop(true);
  }
});

async function traced(work: (journal: string[], log: () => string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "roadmap-answer-log-"));
  initDeckLog(dir);
  const journal: string[] = [];
  onDeckError((_scope, text) => journal.push(text));
  try {
    await work(journal, () => readFileSync(join(dir, "main.log"), "utf-8"));
  } finally {
    onDeckError(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

test.each([300, 399])("a %i leaves nothing of its Location in what is thrown, logged or journalled", async (status) => {
  const location = "http://user:LOCATION-SECRET@127.0.0.1:1/LOCATION-SECRET";
  const stub = Bun.serve({ port: 0, fetch: () => new Response("LOCATION-SECRET", { status, headers: { location } }) });
  try {
    await traced(async (journal, log) => {
      for (const call of [readStatus, detail, dispatch]) {
        const error = (await outcomeOf(() => call(`http://127.0.0.1:${stub.port}`))) as RoadmapRequestError;
        expect(error.status).toBe(status);
        expect(JSON.stringify({ ...error, message: error.message, stack: error.stack })).not.toContain("LOCATION-SECRET");
      }
      expect(log()).toContain("a redirect the Deck does not follow");
      expect(log() + journal.join("\n")).not.toContain("LOCATION-SECRET");
    });
  } finally {
    stub.stop(true);
  }
});

async function answeredInChunks(
  status: number,
  text: string,
  bound: number,
  call: (url: string) => Promise<unknown>,
  cancellation?: (signal: AbortSignal) => Promise<void>,
) {
  const realFetch = globalThis.fetch;
  const chunks = text.match(/[\s\S]{1,8}/g)!;
  const read = { cancelled: false };
  let signal: AbortSignal;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk === undefined) controller.close();
      else controller.enqueue(new TextEncoder().encode(chunk));
    },
    cancel() {
      read.cancelled = true;
      return cancellation?.(signal);
    },
  });
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    signal = init.signal!;
    return new Response(body, { status });
  }) as unknown as typeof fetch;
  setRoadmapAnswerBound(bound);
  try {
    return { outcome: await outcomeOf(() => call("http://broker.invalid")), read };
  } finally {
    setRoadmapAnswerBound();
    globalThis.fetch = realFetch;
  }
}

const statusText = '{"mode":"local"}'.padEnd(40);
const refusedText = '{"error":"SECRET-MARKER"}'.padEnd(40);
const notSent = { delivery: "not-sent", operation_id: "op-1", reason: "no-target", card_ids: [] };
const notSentText = JSON.stringify(notSent);

const pastStatus = byteLength(statusText) - 15;
const pastRefused = byteLength(refusedText) - 15;

test("an answer exactly at the bound is read whole", async () => {
  expect((await answeredInChunks(200, statusText, byteLength(statusText), readStatus)).outcome).toMatchObject({ mode: "local" });
  expect((await answeredInChunks(200, notSentText, byteLength(notSentText), dispatch)).outcome).toEqual(notSent);
});

test("the bound counts bytes, not characters", async () => {
  const text = JSON.stringify({ mode: "local", pad: "é".repeat(40) });
  expect(byteLength(text)).toBe(text.length + 40);
  expect((await answeredInChunks(200, text, byteLength(text), readStatus)).outcome).toMatchObject({ mode: "local" });
  const { outcome } = await answeredInChunks(200, text, text.length, readStatus);
  expect((outcome as Error).message).toBe(boundWords("/roadmap/sync/status", text.length));
});

test("a compressed answer is held to its decoded size", async () => {
  const text = '{"mode":"local"}'.padEnd(4000);
  const packed = Bun.gzipSync(new TextEncoder().encode(text));
  const bound = packed.byteLength + 100;
  expect(bound).toBeLessThan(byteLength(text));
  const stub = Bun.serve({ port: 0, fetch: () => new Response(packed, { headers: { "content-encoding": "gzip" } }) });
  setRoadmapAnswerBound(bound);
  try {
    const outcome = (await outcomeOf(() => readStatus(`http://127.0.0.1:${stub.port}`))) as Error;
    expect(outcome.message).toBe(boundWords("/roadmap/sync/status", bound));
  } finally {
    setRoadmapAnswerBound();
    stub.stop(true);
  }
});

test("a success past the bound stops the reading and is no refusal of the broker", async () => {
  const { outcome, read } = await answeredInChunks(200, statusText, pastStatus, readStatus);
  expect(outcome).toBeInstanceOf(Error);
  expect(outcome).not.toBeInstanceOf(RoadmapRequestError);
  expect((outcome as Error).message).toBe(boundWords("/roadmap/sync/status", pastStatus));
  expect(read.cancelled).toBe(true);
});

test.each([403, 500])("a %i past the bound keeps its status and nothing of its body", async (status) => {
  const { outcome, read } = await answeredInChunks(status, refusedText, pastRefused, readStatus);
  const error = outcome as RoadmapRequestError;
  expect(error).toBeInstanceOf(RoadmapRequestError);
  expect(error.status).toBe(status);
  expect(error.body).toBeUndefined();
  expect(error.message).toBe(boundWords("/roadmap/sync/status", pastRefused));
  expect(read.cancelled).toBe(true);
});

test.each([
  [307, redirectWords("/roadmap/sync/conflicts", 307)],
  [404, boundWords("/roadmap/sync/conflicts", pastRefused)],
  [409, boundWords("/roadmap/sync/conflicts", pastRefused)],
  [500, boundWords("/roadmap/sync/conflicts", pastRefused)],
])("the detail of a conflict answered %i keeps the words of the Deck and none of the broker", async (status, words) => {
  const error = (await answeredInChunks(status, refusedText, pastRefused, detail)).outcome as RoadmapRequestError;
  expect(error).toBeInstanceOf(RoadmapRequestError);
  expect([error.status, error.body, error.message]).toEqual([status, undefined, words]);
});

const decided: [number, string][] = [
  [307, redirectWords("/roadmap/sync/status", 307)],
  [200, boundWords("/roadmap/sync/status", pastStatus)],
  [500, boundWords("/roadmap/sync/status", pastStatus)],
];

test.each(decided)("a %i whose body cannot be cancelled still throws what was decided, and the failure is logged", async (status, words) => {
  await traced(async (journal, log) => {
    const { outcome } = await answeredInChunks(status, statusText, pastStatus, readStatus, () => Promise.reject(new Error("CANCEL-FAILED")));
    expect((outcome as Error).message).toBe(words);
    await new Promise((resolve) => setImmediate(resolve));
    expect(log()).toContain("CANCEL-FAILED");
    expect(journal).toEqual([]);
  });
});

test.each(decided)("a deadline reached while a %i body is still being cancelled is not journalled as the cause", async (status, words) => {
  setRoadmapRequestTimeout(20);
  try {
    await traced(async (journal) => {
      let deadline: Promise<void> | undefined;
      const untilDeadline = (signal: AbortSignal) =>
        (deadline = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })));
      const { outcome } = await answeredInChunks(status, statusText, pastStatus, readStatus, untilDeadline);
      expect((outcome as Error).message).toBe(words);
      await reachedWithin(deadline!, "the request deadline");
      expect(journal).toEqual([]);
    });
  } finally {
    setRoadmapRequestTimeout();
  }
});

test.each([
  [200, "invalid-response"],
  [400, "invalid-response"],
  [409, "invalid-response"],
  [503, "transport"],
])("an atomic dispatch answered %i past the bound is unknown: %s", async (status, reason) => {
  const { outcome, read } = await answeredInChunks(status, notSentText, byteLength(notSentText) - 9, dispatch);
  expect(outcome).toEqual({ delivery: "unknown", operation_id: "op-1", reason });
  expect(read.cancelled).toBe(true);
});

test("an atomic dispatch refused for a quarantined lot is that refusal, never an unknown delivery", async () => {
  const refused = { delivery: "not-sent", operation_id: "op-1", reason: "lot_quarantined", card_ids: [] };
  const text = JSON.stringify(refused);
  expect((await answeredInChunks(409, text, byteLength(text), dispatch)).outcome).toEqual(refused);
});

test("a body that stalls after its headers ends at the deadline, and the deadline is journalled", async () => {
  const stub = Bun.serve({
    port: 0,
    fetch: () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("{")) })),
  });
  const journal: string[] = [];
  onDeckError((_scope, text) => journal.push(text));
  setRoadmapRequestTimeout(50);
  try {
    const read = readStatus(`http://127.0.0.1:${stub.port}`).then(
      () => "answered",
      () => "rejected"
    );
    expect(await reachedWithin(read, "the stalled read ending at its deadline", 2000)).toBe("rejected");
    expect(journal).toEqual([expect.stringContaining("no complete answer within 50 ms")]);
  } finally {
    setRoadmapRequestTimeout();
    onDeckError(() => {});
    stub.stop(true);
  }
});

// ---------------------------------------------------------------------------
// 3. queue_replaced: the toast the operator gets when a local reorder is lost
//
// `queue_replaced` is CUMULATIVE for the lifetime of the local broker. What
// the operator may be told is the delta between two readings: the counter
// itself would announce a whole day of replication as if it had just happened,
// every time a Deck attaches to a long-running broker.
// ---------------------------------------------------------------------------

test("the FIRST observation only sets the baseline: a Deck restart never replays the total", () => {
  // The regression this closes: a broker that has replaced 12 positions since
  // yesterday would greet every newly-opened window with "12 positions lost".
  expect(queueReplacedDelta(null, 12)).toBeNull();
  expect(nextQueueReplacedSeen(null, 12)).toBe(12);
  // And the reading right after it, unchanged, says nothing.
  expect(queueReplacedDelta(12, 12)).toBe(0);
});

test("an increase yields exactly the delta, never the running total", () => {
  expect(queueReplacedDelta(0, 1)).toBe(1);
  expect(queueReplacedDelta(12, 15)).toBe(3);
  expect(nextQueueReplacedSeen(12, 15)).toBe(15);
  // A baseline of 0 is a REAL baseline, not "never observed": the distinction
  // is what makes the first increment after a quiet start announceable.
  expect(queueReplacedDelta(0, 4)).toBe(4);
});

test("a DECREASE re-baselines silently: the local broker restarted, its counter with it", () => {
  // Never a negative, and never `next` read as a fresh burst of losses.
  expect(queueReplacedDelta(15, 2)).toBe(0);
  expect(nextQueueReplacedSeen(15, 2)).toBe(2);
  // Proof the re-baseline actually took: the next increase counts from 2.
  expect(queueReplacedDelta(2, 5)).toBe(3);
});

test("an ABSENT counter is not a loss, and does not erase the baseline", () => {
  // A non-replica or older broker answers without the field. Treating that as
  // "never observed" would re-arm the first-observation branch and let the
  // NEXT reading of a still-running broker replay its whole total.
  expect(queueReplacedDelta(12, undefined)).toBe(0);
  expect(nextQueueReplacedSeen(12, undefined)).toBe(12);
  expect(queueReplacedDelta(null, undefined)).toBe(0);
  expect(nextQueueReplacedSeen(null, undefined)).toBeNull();
});

test("a NaN counter is treated as absent, not as a delta", () => {
  // sanitizeSyncStatus already drops it, so this is the direct-call path: a
  // NaN reaching the subtraction would make `next > prev` false and yield a
  // silent 0 while poisoning the baseline with NaN.
  expect(queueReplacedDelta(12, NaN)).toBe(0);
  // 0 ("absent"), not null ("first observation"): a NaN must not be allowed to
  // masquerade as a baseline-setting reading, which would leave the next real
  // counter to be compared against nothing.
  expect(queueReplacedDelta(null, NaN)).toBe(0);
  expect(nextQueueReplacedSeen(12, NaN)).toBe(12);
  expect(nextQueueReplacedSeen(null, NaN)).toBeNull();
});

test("the toast condition, spelled as the store applies it: only a positive delta speaks", () => {
  // null (first reading) and 0 (nothing new, or a re-baseline) must both stay
  // silent -- a `delta !== null` test alone would toast "0 positions lost".
  const speaks = (prev: number | null, next: number | undefined): boolean => {
    const delta = queueReplacedDelta(prev, next);
    return delta !== null && delta > 0;
  };
  expect(speaks(null, 12)).toBe(false);
  expect(speaks(12, 12)).toBe(false);
  expect(speaks(15, 2)).toBe(false);
  expect(speaks(12, undefined)).toBe(false);
  expect(speaks(12, 13)).toBe(true);
});

test("the accumulator carries a delta the toast throttle dropped: no loss goes unannounced", () => {
  // showToast drops a repeat of the same key inside 5 s rather than queueing
  // it, while the baseline advances regardless -- so a swallowed 3 followed by
  // a 2 must be announced as 5, never as 2.
  let pending = 0;
  pending = pendingQueueReplaced(pending, queueReplacedDelta(10, 13)); // +3, toast dropped
  expect(pending).toBe(3);
  pending = pendingQueueReplaced(pending, queueReplacedDelta(13, 15)); // +2, toast allowed
  expect(
    pending,
    "the announced number must be every position lost since the last toast, not the latest batch"
  ).toBe(5);
});

test("the accumulator is not disturbed by the readings that say nothing", () => {
  // null (first observation), 0 (no change), a decrease (broker restart) and an
  // absent counter must all LEAVE a pending count alone: none of them is
  // something to announce, and none of them cancels what is already waiting.
  for (const [prev, next] of [
    [null, 7],
    [7, 7],
    [15, 2],
    [12, undefined],
  ] as [number | null, number | undefined][]) {
    expect(pendingQueueReplaced(4, queueReplacedDelta(prev, next))).toBe(4);
  }
  // And from zero they add nothing rather than something.
  expect(pendingQueueReplaced(0, queueReplacedDelta(null, 7))).toBe(0);
  // Direct-call path: queueReplacedDelta clamps, so it never hands over a
  // negative -- but a bare `pending + delta` would SUBTRACT from the count
  // waiting to be announced the day another producer feeds this helper.
  expect(
    pendingQueueReplaced(4, -3),
    "a negative delta must never reduce the positions still waiting to be announced"
  ).toBe(4);
});

test("a flushed accumulator starts over: the same loss is never announced twice", () => {
  // The store zeroes `pending` only when showToast reports it DISPLAYED; this
  // pins the arithmetic that follows that reset.
  let pending = pendingQueueReplaced(0, queueReplacedDelta(1, 4));
  expect(pending).toBe(3);
  pending = 0; // toast displayed
  expect(pendingQueueReplaced(pending, queueReplacedDelta(4, 4))).toBe(0);
  expect(pendingQueueReplaced(pending, queueReplacedDelta(4, 5))).toBe(1);
});
