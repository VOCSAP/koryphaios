// PLAN C15: queue → team-lead dispatch helpers (desktop/src/main/dispatch).

import { test, expect, spyOn } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDeckLog, logWarn, onDeckError, reportError } from "../desktop/src/main/log.ts";
import {
  atomicOperationId,
  brokerAtomicPort,
  autoDispatchHold,
  canAutoDispatchNext,
  composeAssignText,
  composeDispatchOutcome,
  composeDispatchText,
  composeMultiDispatchText,
  composeStopText,
  answerLotRequests,
  createAssignGate,
  createAssigner,
  createDispatcher,
  createDispatchWatcher,
  windowSigner,
  deckWatcherDeps,
  createDispatchRequestPoller,
  createFailureReporter,
  createUnconfirmedGate,
  dependencyHoldReason,
  dispatchNormalWave,
  dispatchTracked,
  dispatchWave,
  firstQueued,
  nextBarrierPending,
  nextQueuePosition,
  NO_TARGET_REQUESTED_NOTE,
  queuedItems,
  resolveDependency,
  runAssign,
  runDirectiveWave,
  runDispatchRequestPoll,
  runStop,
  settleUnconfirmed,
  splitWave,
  waitingSends,
  UNRESOLVED_TARGET_NOTE,
  unresolvedDirectiveNote,
  type AssignDeps,
  type AtomicPort,
  type AtomicWaveDeps,
  type BarrierSource,
  type DispatcherDeps,
  type DispatchWatcher,
  type StopDeps
} from "../desktop/src/main/dispatch.ts";
import { fetchAtomicDispatchCapability, fetchDispatchRequests, resolveDispatchRequest } from "../desktop/src/main/broker-client.ts";
import { BrokerAnswerError } from "../desktop/src/main/log.ts";
import { assignFeedback } from "../desktop/src/renderer/src/dispatch-feedback.ts";
import { findMatchingClose } from "./_braced-body.ts";
import { reachedWithin } from "./_bounded-await.ts";
import {
  assignInProgress,
  markDirectiveDone,
  requestOperatorStop,
  unqueueDispatched,
  type GuardedWriteIo
} from "../desktop/src/main/roadmap-guarded-write.ts";
import { RoadmapRequestError } from "../desktop/src/main/roadmap-service.ts";
import { formatRoadmapStaleSaveError } from "../shared/roadmap-append.ts";
import type {
  DirectiveDispatch,
  DispatchResult,
  RoadmapItem,
  RoadmapUpsertFields
} from "../desktop/src/shared/types";
// The dispatch-request shapes are the BROKER's, declared once at the repo root
// and imported by the three main-process consumers -- not mirrored Deck-side.
// This test must read them from the same place they do, or it would pin a copy
// nobody uses.
import type {
  AtomicDispatchDelivery,
  AtomicDispatchIntent,
  AtomicDispatchRefusal,
  DispatchRequest,
  DispatchRequestOutcome
} from "../shared/types";
import type { RoadmapLotExecutionStateResponse, RoadmapLotOpenSend } from "../shared/roadmap-lot";
import { INBOX_GATES } from "../shared/approval.ts";

function item(over: Partial<RoadmapItem>): RoadmapItem {
  return {
    id: over.id ?? "aaaaaaaa-0000-0000-0000-000000000000",
    project_key: "k",
    kind: "feature",
    title: "t",
    description: "",
    rationale: "",
    context: "",
    priority: "could",
    value: "medium",
    effort: "medium",
    status: "planned",
    tags: [],
    depends_on: [],
    created_by: "x",
    updated_by: "x",
    created_at: "2026-01-01",
    updated_at: "2026-01-01",
    deleted_at: null,
    queue: null,
    locked: false,
    locked_by: null,
    locked_at: null,
    // The four REQUIRED fields this factory used to leave to `...over` alone.
    // A Partial<RoadmapItem> widens each of them with `undefined`, which the
    // repo-root `tsc --noEmit` rejects with TS2322; desktop/'s own typecheck
    // never sees it, since this file is outside tsconfig.node/web. Listed
    // exhaustively against RoadmapItem rather than one at a time: tsc reports
    // only the FIRST incompatible property, so fixing them singly means one
    // full typecheck round-trip per field.
    locked_group: null,
    directive: null,
    target_peer_ids: [],
    inactive: false,
    ...over
  };
}

test("queuedItems orders by position and skips done/archived/unqueued", () => {
  const items = [
    item({ id: "b", queue: 2 }),
    item({ id: "a", queue: 1 }),
    item({ id: "c", queue: null }),
    item({ id: "d", queue: 3, status: "done" }),
    item({ id: "e", queue: 4, status: "archived" })
  ];
  expect(queuedItems(items).map((i) => i.id)).toEqual(["a", "b"]);
  expect(firstQueued(items)?.id).toBe("a");
  expect(firstQueued([item({ queue: null })])).toBeNull();
});

test("queuedItems delegates to shared/workflow: a queue tie is still broken by id", () => {
  // dispatch.ts used to own its own localeCompare tiebreak; it now
  // re-exports shared/workflow's queuedItems. Pin that the delegation kept
  // the byte-compare id tiebreak (roadmap card 42edc88b phase 0).
  const items = [item({ id: "z", queue: 1 }), item({ id: "a", queue: 1 })];
  expect(queuedItems(items).map((i) => i.id)).toEqual(["a", "z"]);
});

test("nextQueuePosition is max + 1 (1 on an empty queue)", () => {
  expect(nextQueuePosition([])).toBe(1);
  expect(nextQueuePosition([item({ queue: null })])).toBe(1);
  expect(nextQueuePosition([item({ queue: 4 }), item({ queue: 2 })])).toBe(5);
});

test("composeDispatchText carries the full item and the status contract", () => {
  const text = composeDispatchText(
    item({
      id: "12345678-1111-2222-3333-444444444444",
      title: "Fix login",
      description: "Login breaks on Safari",
      rationale: "Blocks EU users",
      context: "**Pointers**: auth/safari.ts — imitate the Chrome fallback",
      tags: ["auth", "p1"],
      depends_on: ["87654321-0000-0000-0000-000000000000"],
      queue: 1
    })
  );
  expect(text).toContain("id 12345678");
  expect(text).toContain("Title: Fix login");
  expect(text).toContain("Description: Login breaks on Safari");
  expect(text).toContain("Rationale: Blocks EU users");
  expect(text).toContain("Context (operator briefing): **Pointers**: auth/safari.ts");
  expect(text).toContain("Tags: auth, p1");
  expect(text).toContain("Depends on: 87654321");
  expect(text).toContain("roadmap_update");
  expect(text).toContain("auto-dispatches the next queued item");
});

// Roadmap card 5852c074: composeMultiDispatchText is the CODE CONSTANT sent
// to the team-lead for a whole head wave (C8 rule) -- pin its byte-identical
// N=1 delegation and lock the N>1 wording the card specifically revised
// (parallel framing, per-member numbering, supervisor-routed spawn).
test("composeMultiDispatchText: N=1 is byte-identical to composeDispatchText", () => {
  const solo = item({ id: "12345678-0000-0000-0000-000000000000", title: "Solo item" });
  expect(composeMultiDispatchText([solo])).toBe(composeDispatchText(solo));
});

test("composeMultiDispatchText: N>1 carries the parallel framing, per-member numbering, and supervisor spawn routing", () => {
  const a = item({ id: "aaaaaaaa-0000-0000-0000-000000000000", title: "First item" });
  const b = item({ id: "bbbbbbbb-0000-0000-0000-000000000000", title: "Second item" });
  const text = composeMultiDispatchText([a, b]);
  expect(text).toContain("2 roadmap items");
  expect(text).toContain("IN PARALLEL");
  expect(text).toContain("ids aaaaaaaa, bbbbbbbb");
  expect(text).toContain("[1/2] id aaaaaaaa");
  expect(text).toContain("Title: First item");
  expect(text).toContain("[2/2] id bbbbbbbb");
  expect(text).toContain("Title: Second item");
  expect(text).toContain("ask the SUPERVISOR (send_message) to spawn an additional agent");
  expect(text).toContain("you have no direct spawn capability");
});

// PLAN K3: operator stop notice (CODE CONSTANT, C8 rule).
test("composeStopText names the item and carries the unlock statement", () => {
  const it = item({ id: "12345678-1111-2222-3333-444444444444", title: "Fix login" });
  for (const via of [true, false]) {
    const text = composeStopText(it, via);
    expect(text).toContain('STOP all work on roadmap item "Fix login"');
    expect(text).toContain("id 12345678");
    expect(text).toContain("unlocked and moved back to planned");
  }
});

test("composeStopText targets the supervisor or the whole group", () => {
  const it = item({ title: "t" });
  expect(composeStopText(it, true)).toContain("As supervisor:");
  expect(composeStopText(it, true)).toContain("(notify_operator)");
  expect(composeStopText(it, true)).not.toContain('send_message to "operator"');
  expect(composeStopText(it, false)).toContain("If you are working on this item: stop now");
  expect(composeStopText(it, false)).not.toContain("As supervisor:");
});

// PLAN K6: direct "process now" assignment to one chosen peer (CODE CONSTANT).
test("composeAssignText carries the full item and the take-it-now contract", () => {
  const text = composeAssignText(
    item({
      id: "12345678-1111-2222-3333-444444444444",
      title: "Fix login",
      description: "Login breaks on Safari",
      context: "auth/safari.ts",
      tags: ["auth"]
    })
  );
  expect(text).toContain("assigned THIS roadmap item to you");
  expect(text).toContain("id 12345678");
  expect(text).toContain("Title: Fix login");
  expect(text).toContain("Description: Login breaks on Safari");
  expect(text).toContain("Context (operator briefing): auth/safari.ts");
  expect(text).toContain("Tags: auth");
  expect(text).toContain("locks it under your peer_id");
  // Targeted flow: no team-lead relaying step.
  expect(text).not.toContain("team-lead");
});

// The watcher's barrier policy:
// whether an AUTOMATIC redispatch may fire. The manual "send first to
// team-lead" button calls dispatchNext() directly and is untested here on
// purpose -- it is intentionally unguarded (see canAutoDispatchNext's doc
// comment in dispatch.ts).

test("canAutoDispatchNext: false while a previous wave is still in flight", () => {
  const items = [item({ id: "a", queue: 1 })];
  const dispatchedIds = new Set(["some-in-flight-id"]);
  expect(canAutoDispatchNext(items, dispatchedIds)).toBe(false);
});

test("canAutoDispatchNext: false when the queue is empty (nothing to advance to)", () => {
  const items = [item({ id: "a", status: "done" })];
  expect(canAutoDispatchNext(items, new Set())).toBe(false);
});

test("canAutoDispatchNext: true when dispatchedIds is empty and the head has no dependency", () => {
  const items = [item({ id: "a", queue: 1 })];
  expect(canAutoDispatchNext(items, new Set())).toBe(true);
});

test("canAutoDispatchNext: false when the head's dependency is not done or archived", () => {
  const items = [
    item({ id: "dep", status: "in_progress" }),
    item({ id: "a", queue: 1, depends_on: ["dep"] })
  ];
  expect(canAutoDispatchNext(items, new Set())).toBe(false);
});

test("canAutoDispatchNext: true when the head's dependency is done or archived", () => {
  const doneItems = [
    item({ id: "dep", status: "done" }),
    item({ id: "a", queue: 1, depends_on: ["dep"] })
  ];
  expect(canAutoDispatchNext(doneItems, new Set())).toBe(true);

  const archivedItems = [
    item({ id: "dep", status: "archived" }),
    item({ id: "a", queue: 1, depends_on: ["dep"] })
  ];
  expect(canAutoDispatchNext(archivedItems, new Set())).toBe(true);
});

test("canAutoDispatchNext: a dependency missing from the roadmap holds the queue", () => {
  const items = [item({ id: "a", queue: 1, depends_on: ["3f9a1c2e"] })];
  expect(canAutoDispatchNext(items, new Set())).toBe(false);
  expect(autoDispatchHold(items, new Set())).toEqual({ kind: "dependency", head: items[0]!, unknown: ["3f9a1c2e"], pending: [] });
});

const DEP_ID = "3f9a1c2e-1111-4000-8000-000000000001";

test("canAutoDispatchNext: an id8 dependency resolves to the card it prefixes", () => {
  const head = item({ id: "a", queue: 1, depends_on: ["3f9a1c2e"] });
  expect(canAutoDispatchNext([item({ id: DEP_ID, status: "done" }), head], new Set())).toBe(true);
  expect(canAutoDispatchNext([item({ id: DEP_ID, status: "archived" }), head], new Set())).toBe(true);
  const unfinished = item({ id: DEP_ID, status: "in_progress" });
  expect(autoDispatchHold([unfinished, head], new Set())).toEqual({ kind: "dependency", head, unknown: [], pending: [unfinished] });
});

test("canAutoDispatchNext: an ambiguous, short or non-hex prefix holds the queue", () => {
  const twins = [
    item({ id: "3f9a1c2e-1111-4000-8000-000000000001", status: "done" }),
    item({ id: "3f9a1c2e-2222-4000-8000-000000000002", status: "done" })
  ];
  for (const dep of ["3f9a1c2e", "3f9a1c2", "3f9a1c2g", "-3f9a1c2e"]) {
    const head = item({ id: "a", queue: 1, depends_on: [dep] });
    const items = dep === "3f9a1c2e" ? [...twins, head] : [twins[0]!, head];
    expect(autoDispatchHold(items, new Set()), dep).toEqual({ kind: "dependency", head, unknown: [dep], pending: [] });
  }
});

test("resolveDependency: an upper-case id8, an upper-case full id and a dashed prefix resolve", () => {
  const dep = item({ id: DEP_ID, status: "done" });
  for (const entry of ["3F9A1C2E", DEP_ID.toUpperCase(), "3f9a1c2e-1111"]) {
    expect(resolveDependency([dep], entry), entry).toBe(dep);
  }
});

/**
 * matchDependency cut verbatim out of broker.ts (which starts its server at
 * module load, so it cannot be imported) together with the prefix constant it
 * reads, then evaluated alone.
 */
function brokerMatchDependency(): (entry: string, ids: readonly string[]) => { id: string } | { unknown: true } | { ambiguous: number } {
  const src = readFileSync(join(import.meta.dir, "..", "broker.ts"), "utf-8").replace(/\r\n/g, "\n");
  const start = src.indexOf("const DEPENDS_ON_PREFIX = ");
  const fnStart = src.indexOf("function matchDependency(", start);
  const end = src.indexOf("\n}\n", fnStart);
  if (start < 0 || fnStart < 0 || end < 0) throw new Error("matchDependency not found in broker.ts");
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(`${src.slice(start, end + 2)}\nexport { matchDependency }`);
  return new Function(`${js.replace(/export\s*\{[^}]*\};?/, "")}\nreturn matchDependency`)();
}

test("resolveDependency and the broker's matchDependency give the same verdict on every entry shape", () => {
  const matchDependency = brokerMatchDependency();
  const ids = [
    "3f9a1c2e-1111-4000-8000-000000000001",
    "7b2c0d4e-1111-4000-8000-000000000001",
    "7b2c0d4e-2222-4000-8000-000000000002",
    "imported-card-alpha"
  ];
  const items = ids.map((id) => item({ id }));
  const table = [
    "3f9a1c2e",
    "3F9A1C2E",
    "3F9A1C2E-1111-4000-8000-000000000001",
    "3f9a1c2e-1111",
    "3f9a1c2",
    "7b2c0d4e",
    "IMPORTED-CARD-ALPHA",
    "deadbeef",
    "not-a-card"
  ];
  for (const entry of table) {
    const broker = matchDependency(entry, ids);
    const deck = resolveDependency(items, entry);
    expect(deck?.id ?? null, entry).toBe("id" in broker ? broker.id : null);
  }
  // The table must exercise both verdicts, or the loop proves nothing.
  expect(table.filter((e) => "id" in matchDependency(e, ids)).length).toBe(5);
});

test("resolveDependency: an exact id wins over a longer id it prefixes", () => {
  const exact = item({ id: "3f9a1c2e", status: "done" });
  const longer = item({ id: DEP_ID, status: "planned" });
  expect(resolveDependency([longer, exact], "3f9a1c2e")).toBe(exact);
});

test("canAutoDispatchNext: one done and one unknown dependency still hold the queue", () => {
  const head = item({ id: "a", queue: 1, depends_on: [DEP_ID, "deadbeef"] });
  const hold = autoDispatchHold([item({ id: DEP_ID, status: "done" }), head], new Set());
  expect(hold).toEqual({ kind: "dependency", head, unknown: ["deadbeef"], pending: [] });
});

test("dependencyHoldReason: names the head, every unknown id and every pending dependency by title", () => {
  const head = item({ id: "a", title: "Head card", queue: 1 });
  const pendingA = item({ id: "p1", title: "First prerequisite" });
  const pendingB = item({ id: "p2", title: "Second prerequisite" });

  const unknownOnly = dependencyHoldReason({ kind: "dependency", head, unknown: ["deadbeef", "3f9a1c2"], pending: [] });
  expect(unknownOnly).toContain('"Head card"');
  expect(unknownOnly).toContain("depends on an id that matches no card: deadbeef, 3f9a1c2");
  expect(unknownOnly).toContain("fix the card's depends_on");
  expect(unknownOnly).not.toContain("prerequisite");

  const pendingOnly = dependencyHoldReason({ kind: "dependency", head, unknown: [], pending: [pendingA, pendingB] });
  expect(pendingOnly).toContain('"Head card"');
  expect(pendingOnly).toContain('"First prerequisite", "Second prerequisite"');
  expect(pendingOnly).not.toContain("matches no card");

  const both = dependencyHoldReason({ kind: "dependency", head, unknown: ["deadbeef"], pending: [pendingA] });
  expect(both).toContain("matches no card: deadbeef");
  expect(both).toContain('"First prerequisite"');
  expect(both).toContain('"send first to team-lead"');
});

test("autoDispatchHold: names an in-flight wave and an empty queue", () => {
  expect(autoDispatchHold([item({ id: "a", queue: 1 })], new Set(["x"]))).toEqual({ kind: "in-flight" });
  expect(autoDispatchHold([item({ id: "a" })], new Set())).toEqual({ kind: "empty" });
});

// Multi-dispatch (roadmap card 5852c074): a whole head wave sent to the
// team-lead in one announce instead of one item at a time. splitWave and
// dispatchNormalWave hold the pure decision/orchestration so dispatchNextInner
// (index.ts, Electron-coupled) can stay a thin driver over them.

test("splitWave: partitions a wave into directives and normal items, preserving order", () => {
  const wave = [
    item({ id: "a", kind: "feature" }),
    item({ id: "b", kind: "directive" }),
    item({ id: "c", kind: "feature" }),
    item({ id: "d", kind: "directive" })
  ];
  const { directives, normal } = splitWave(wave);
  expect(directives.map((i) => i.id)).toEqual(["b", "d"]);
  expect(normal.map((i) => i.id)).toEqual(["a", "c"]);
});

test("splitWave: an all-normal or all-directive wave leaves the other bucket empty", () => {
  expect(splitWave([item({ id: "a" }), item({ id: "b" })]).directives).toEqual([]);
  expect(splitWave([item({ id: "a", kind: "directive" })]).normal).toEqual([]);
});

/** A report shaped like executeDirective's, with nothing resolved by default. */
function report(over: Partial<DirectiveDispatch> = {}): DirectiveDispatch {
  return {
    id: over.id ?? "a",
    title: over.title ?? "t",
    directive: over.directive ?? "clear",
    injected: over.injected ?? [],
    unreached: over.unreached ?? [],
    refused: over.refused,
    pending: over.pending
  };
}

function mockDirectiveDeps(
  opts: {
    throwForIds?: Set<string>;
    throwError?: Error;
    reports?: Record<string, DirectiveDispatch>;
    noteThrowsForIds?: Set<string>;
  } = {}
) {
  const order: string[] = [];
  const journaled: string[] = [];
  const reported: { message: string; error: unknown }[] = [];
  const noted: string[] = [];
  const notedReports: DirectiveDispatch[] = [];
  return {
    order,
    journaled,
    reported,
    noted,
    notedReports,
    deps: {
      markDone: async (it: RoadmapItem): Promise<void | "skipped"> => {
        order.push(`mark:${it.id}`);
      },
      execute: async (it: RoadmapItem): Promise<DirectiveDispatch> => {
        order.push(`execute:${it.id}`);
        if (opts.throwForIds?.has(it.id)) throw opts.throwError ?? new Error(`inject failed for ${it.id}`);
        return opts.reports?.[it.id] ?? report({ id: it.id, title: it.title });
      },
      journal: (line: string) => journaled.push(line),
      reportError: (message: string, error: unknown) => reported.push({ message, error }),
      noteUnresolved: async (it: RoadmapItem, rep: DirectiveDispatch) => {
        order.push(`note:${it.id}`);
        if (opts.noteThrowsForIds?.has(it.id)) throw new Error(`note failed for ${it.id}`);
        noted.push(it.id);
        notedReports.push(rep);
      }
    }
  };
}

test("runDirectiveWave: marks done BEFORE executing (mark-then-execute, not the reverse)", async () => {
  const { order, deps } = mockDirectiveDeps();
  await runDirectiveWave([item({ id: "a", kind: "directive", directive: "clear" })], deps);
  expect(order).toEqual(["mark:a", "execute:a", "note:a"]);
});

test("runDirectiveWave: execute throwing after the mark is journaled, not swallowed", async () => {
  const { order, journaled, reported, deps } = mockDirectiveDeps({ throwForIds: new Set(["a"]) });
  await runDirectiveWave([item({ id: "a", kind: "directive", directive: "clear", title: "Clear all" })], deps);
  expect(order).toEqual(["mark:a", "execute:a"]);
  expect(journaled).toHaveLength(1);
  expect(journaled[0]).toContain("Clear all");
  expect(journaled[0]).toContain("marked done but execution threw");
  expect(journaled[0]).toContain("inject failed for a");
  expect(reported).toHaveLength(1);
  expect(reported[0]!.message).toContain("Clear all");
});

test("runDirectiveWave: a broker refusal reaches the journal as its status, the broker's words stay in the error", async () => {
  const words = "broker words about /srv/claude-peers/broker.db";
  const error = new BrokerAnswerError(words, 423);
  const { journaled, reported, deps } = mockDirectiveDeps({ throwForIds: new Set(["a"]), throwError: error });
  await runDirectiveWave([item({ id: "a", kind: "directive", directive: "clear", title: "Clear all" })], deps);
  expect(journaled).toHaveLength(1);
  expect(journaled[0]).toContain("marked done but execution threw (HTTP 423), detail in the Deck log file");
  expect(journaled[0]!.includes(words), "the journal line carries the broker's words").toBe(false);
  expect(reported[0]!.error).toBe(error);
});

test("runDirectiveWave: one item throwing does not stop siblings in the same wave", async () => {
  const { order, journaled, deps } = mockDirectiveDeps({ throwForIds: new Set(["a"]) });
  await runDirectiveWave(
    [
      item({ id: "a", kind: "directive", directive: "clear" }),
      item({ id: "b", kind: "directive", directive: "compact" })
    ],
    deps
  );
  // b's default mock report is itself unresolved (injected:[]), so its note
  // fires too -- see the dedicated noteUnresolved tests below.
  expect(order).toEqual(["mark:a", "execute:a", "mark:b", "execute:b", "note:b"]);
  expect(journaled).toHaveLength(2);
  expect(journaled[0]).toContain("marked done but execution threw");
  expect(journaled[1]).toContain("directive card dispatched");
});

test("runDirectiveWave: markDone throwing is not caught -- it propagates and execute never runs", async () => {
  const { order, deps } = mockDirectiveDeps();
  deps.markDone = async () => {
    throw new Error("upsert failed");
  };
  await expect(
    runDirectiveWave([item({ id: "a", kind: "directive", directive: "clear" })], deps)
  ).rejects.toThrow("upsert failed");
  expect(order).toEqual([]);
});

test("runDirectiveWave: an invalid/null directive falls back to the '?' label", async () => {
  const { journaled, deps } = mockDirectiveDeps();
  await runDirectiveWave([item({ id: "a", kind: "directive", directive: null, title: "Broken card" })], deps);
  expect(journaled).toEqual(['directive card dispatched: "Broken card" (?) -> no target reached']);
});

// These probes are behavioral: they drive the real runDirectiveWave and read
// its actual return value, carrying both resolved and unresolved targets
// distinctly rather than journaling then discarding them.
// Only the executor's own wiring, in a module that imports electron and cannot
// run under bun test, is left to a source scan elsewhere.

test("runDirectiveWave: returns one report per card, carrying resolved AND unresolved targets distinctly", async () => {
  const resolved = report({
    id: "a",
    title: "Clear one",
    directive: "clear",
    injected: [{ tileId: "tile-1", peerId: "peer-a" }]
  });
  const ambiguousOnly = report({
    id: "b",
    title: "Compact the twin",
    directive: "compact",
    unreached: [{ peerId: "dup-peer", reason: "ambiguous" }]
  });
  const { deps } = mockDirectiveDeps({ reports: { a: resolved, b: ambiguousOnly } });
  const out = await runDirectiveWave(
    [
      item({ id: "a", kind: "directive", directive: "clear", title: "Clear one" }),
      item({ id: "b", kind: "directive", directive: "compact", title: "Compact the twin" })
    ],
    deps
  );
  expect(out).toHaveLength(2);
  // The wave carries BOTH outcomes, and they are not conflated: one names the
  // tile it actually hit, the other names the id it refused and WHY.
  expect(out[0]!.injected).toEqual([{ tileId: "tile-1", peerId: "peer-a" }]);
  expect(out[0]!.unreached).toEqual([]);
  expect(out[1]!.injected).toEqual([]);
  expect(out[1]!.unreached).toEqual([{ peerId: "dup-peer", reason: "ambiguous" }]);
  // Per-card identity, so a caller can tell which card produced which outcome.
  expect(out.map((r) => r.id)).toEqual(["a", "b"]);
});

test("runDirectiveWave: a card whose execute throws is ABSENT from the reports, never an empty one", async () => {
  const { deps } = mockDirectiveDeps({ throwForIds: new Set(["a"]) });
  const out = await runDirectiveWave(
    [
      item({ id: "a", kind: "directive", directive: "clear" }),
      item({ id: "b", kind: "directive", directive: "compact" })
    ],
    deps
  );
  // An empty report for "a" would read as "nothing was unreached", which is a
  // claim nobody can make: the execution never returned.
  expect(out.map((r) => r.id)).toEqual(["b"]);
});

test("runDirectiveWave: the dispatched journal line carries the hit/miss counts (the report is READ)", async () => {
  const { journaled, deps } = mockDirectiveDeps({
    reports: {
      a: report({
        id: "a",
        title: "Clear both",
        injected: [
          { tileId: "t1", peerId: "peer-a" },
          { tileId: "t2", peerId: "peer-b" }
        ],
        unreached: [{ peerId: "gone", reason: "no-live-target" }]
      })
    }
  });
  await runDirectiveWave([item({ id: "a", kind: "directive", directive: "clear", title: "Clear both" })], deps);
  expect(journaled).toEqual(['directive card dispatched: "Clear both" (/clear) -> 2 targets, 1 unreached']);
  // Counts only: the ids belong to executeDirective's own unreached line, and
  // naming them here too would report the same miss twice.
  expect(journaled[0]).not.toContain("gone");
});

test("runDirectiveWave: posts the unresolved note when zero targets are resolved (directive stays non-null)", async () => {
  const { noted, order, deps } = mockDirectiveDeps({
    reports: { a: report({ id: "a", directive: "clear", injected: [], unreached: [{ peerId: "gone", reason: "no-live-target" }] }) }
  });
  await runDirectiveWave([item({ id: "a", kind: "directive", directive: "clear" })], deps);
  expect(noted).toEqual(["a"]);
  expect(order).toEqual(["mark:a", "execute:a", "note:a"]);
});

test("runDirectiveWave: does NOT post the note when the card resolved at least one target", async () => {
  const { noted, deps } = mockDirectiveDeps({
    reports: {
      a: report({ id: "a", directive: "clear", injected: [{ tileId: "t1", peerId: "peer-a" }] })
    }
  });
  await runDirectiveWave([item({ id: "a", kind: "directive", directive: "clear" })], deps);
  expect(noted).toEqual([]);
});

test("runDirectiveWave: does NOT post the note while an unwritten target is pending", async () => {
  const pendingReport = report({
    id: "a",
    directive: "clear",
    injected: [],
    pending: [{ tileId: "t1", peerId: "peer-a" }]
  });
  const { noted, order, deps } = mockDirectiveDeps({ reports: { a: pendingReport } });

  const out = await runDirectiveWave([item({ id: "a", kind: "directive", directive: "clear" })], deps);

  expect(noted).toEqual([]);
  expect(order).toEqual(["mark:a", "execute:a"]);
  expect(out).toEqual([pendingReport]);
});

test("runDirectiveWave: posts the unresolved note when every attempted target refuses", async () => {
  const { noted, deps } = mockDirectiveDeps({
    reports: {
      a: report({
        id: "a",
        directive: "clear",
        injected: [],
        refused: [{ tileId: "t1", peerId: "peer-a", reason: "refused-modal" }],
        pending: []
      })
    }
  });

  await runDirectiveWave([item({ id: "a", kind: "directive", directive: "clear" })], deps);

  expect(noted).toEqual(["a"]);
});

test("runDirectiveWave: does NOT post the note on the parse-refusal report (directive: null)", async () => {
  const { noted, deps } = mockDirectiveDeps({
    reports: { a: { id: "a", title: "t", directive: null, injected: [], unreached: [] } }
  });
  await runDirectiveWave([item({ id: "a", kind: "directive", directive: null })], deps);
  expect(noted).toEqual([]);
});

test("runDirectiveWave: noteUnresolved throwing is reported, not fatal -- the wave's report still returns", async () => {
  const unresolvedReport = report({ id: "a", directive: "clear", injected: [] });
  const { noted, reported, deps } = mockDirectiveDeps({
    reports: { a: unresolvedReport },
    noteThrowsForIds: new Set(["a"])
  });
  const out = await runDirectiveWave([item({ id: "a", kind: "directive", directive: "clear" })], deps);
  expect(noted).toEqual([]);
  expect(out).toEqual([unresolvedReport]);
  expect(reported).toHaveLength(1);
  expect(reported[0]!.message).toContain("unresolved-target note");
  expect(reported[0]!.error).toBeInstanceOf(Error);
});

test("runDirectiveWave: hands noteUnresolved the report that settled, so the note can name the refusals", async () => {
  const refused = [{ tileId: "t1", peerId: "peer-a", reason: "rate-limited" as const }];
  const refusedReport = report({ id: "a", directive: "clear", injected: [], refused });
  const { notedReports, deps } = mockDirectiveDeps({ reports: { a: refusedReport } });

  await runDirectiveWave([item({ id: "a", kind: "directive", directive: "clear" })], deps);

  expect(notedReports).toEqual([refusedReport]);
});

test("unresolvedDirectiveNote: empty target_peer_ids gets the 'set targets first' note, not the re-queue one", () => {
  expect(unresolvedDirectiveNote(item({ target_peer_ids: [] }), report({ id: "a", directive: "clear" }))).toBe(
    NO_TARGET_REQUESTED_NOTE
  );
});

test("unresolvedDirectiveNote: a requested-but-unreachable target gets the re-queue note", () => {
  expect(unresolvedDirectiveNote(item({ target_peer_ids: ["peer-a"] }), report({ id: "a", directive: "clear" }))).toBe(
    UNRESOLVED_TARGET_NOTE
  );
});

test("unresolvedDirectiveNote: targets that were live and refused get a note naming each peer and its reason, not 'no live target resolved'", () => {
  const note = unresolvedDirectiveNote(
    item({ target_peer_ids: ["peer-a", "peer-b"] }),
    report({
      id: "a",
      directive: "clear",
      refused: [
        { tileId: "t1", peerId: "peer-a", reason: "needs-attention" },
        { tileId: "t2", peerId: "peer-b", reason: "rate-limited" }
      ]
    })
  );
  expect(note).toContain("peer-a (needs-attention)");
  expect(note).toContain("peer-b (rate-limited)");
  expect(note).not.toContain("no live target resolved");
});

test("unresolvedDirectiveNote: an empty refused list is the unreachable case, not a refusal", () => {
  expect(
    unresolvedDirectiveNote(item({ target_peer_ids: ["peer-a"] }), report({ id: "a", directive: "clear", refused: [] }))
  ).toBe(UNRESOLVED_TARGET_NOTE);
});

function mockDeps(opts: { announceReturns?: number; failIds?: Set<string> } = {}) {
  const announced: string[] = [];
  const upserted: string[] = [];
  const warned: string[] = [];
  return {
    announced,
    upserted,
    warned,
    deps: {
      warn: (line: string) => warned.push(line),
      announce: async (text: string) => {
        announced.push(text);
        return opts.announceReturns ?? 1;
      },
      upsert: async (it: RoadmapItem) => {
        if (opts.failIds?.has(it.id)) throw new Error(`upsert failed for ${it.id}`);
        upserted.push(it.id);
      }
    }
  };
}

// Acceptance criterion 1: a wave of N>1 non-directive items produces exactly
// ONE announceToLead call and N upserts/tracked members.
test("dispatchNormalWave: N>1 members -- one announce, N upserts, count/titles result", async () => {
  const wave = [item({ id: "a", title: "A" }), item({ id: "b", title: "B" }), item({ id: "c", title: "C" })];
  const { announced, upserted, deps } = mockDeps();
  const { result, dispatched, failed } = await dispatchNormalWave(wave, deps);
  expect(announced.length).toBe(1);
  expect(upserted).toEqual(["a", "b", "c"]);
  expect(dispatched.map((i) => i.id)).toEqual(["a", "b", "c"]);
  expect(failed).toEqual([]);
  expect(result).toEqual({ sent: true, count: 3, titles: ["A", "B", "C"] });
});

// N=1 must stay byte-identical to the pre-5852c074 single-item shape (no
// count/titles), since index.ts's journal line and RoadmapView.tsx read
// r.title directly and never checked r.count.
test("dispatchNormalWave: a single member keeps the pre-wave {sent, title} shape", async () => {
  const { deps } = mockDeps();
  const { result } = await dispatchNormalWave([item({ id: "a", title: "Solo" })], deps);
  expect(result).toEqual({ sent: true, title: "Solo" });
});

test("dispatchNormalWave: no lead connected -- no upserts fire, reason no-lead", async () => {
  const { upserted, deps } = mockDeps({ announceReturns: 0 });
  const { result, dispatched } = await dispatchNormalWave([item({ id: "a" })], deps);
  expect(result).toEqual({ sent: false, reason: "no-lead" });
  expect(upserted).toEqual([]);
  expect(dispatched).toEqual([]);
});

test("dispatchNormalWave: an empty normal list is empty-queue without announcing", async () => {
  const { announced, deps } = mockDeps();
  const { result } = await dispatchNormalWave([], deps);
  expect(result).toEqual({ sent: false, reason: "empty-queue" });
  expect(announced).toEqual([]);
});

// Acceptance criterion 3: a throwing member's upsert must not orphan a
// tracked entry for THAT member, while siblings still succeed.
test("dispatchNormalWave: one member's upsert throws -- not dispatched/tracked, siblings still are", async () => {
  const wave = [item({ id: "a", title: "A" }), item({ id: "b", title: "B" }), item({ id: "c", title: "C" })];
  const { deps } = mockDeps({ failIds: new Set(["b"]) });
  const { result, dispatched, failed } = await dispatchNormalWave(wave, deps);
  expect(dispatched.map((i) => i.id)).toEqual(["a", "c"]);
  expect(failed.map((f) => f.item.id)).toEqual(["b"]);
  expect(result).toEqual({ sent: true, count: 2, titles: ["A", "C"] });
});

test("dispatchNormalWave: every member's upsert throws -- announced but nothing dispatched, reason error", async () => {
  const wave = [item({ id: "a" }), item({ id: "b" })];
  const { announced, deps } = mockDeps({ failIds: new Set(["a", "b"]) });
  const { result, dispatched } = await dispatchNormalWave(wave, deps);
  expect(announced.length).toBe(1);
  expect(dispatched).toEqual([]);
  expect(result).toEqual({ sent: false, reason: "error" });
});

// Acceptance criterion 4: barrierPending's three transitions (arm,
// clear-on-dispatch, clear-on-empty-queue), plus the "leave unchanged while a
// wave is still in flight" case that is neither of the three.

test("nextBarrierPending: arms when nothing just dispatched, dispatchedIds empty, and a head remains", () => {
  expect(nextBarrierPending(false, 0, false, true)).toBe(true);
});

test("nextBarrierPending: clears on a successful dispatch regardless of the resulting dispatchedIds size", () => {
  expect(nextBarrierPending(true, 3, true, true)).toBe(false);
});

test("nextBarrierPending: clears when the queue empties (no head left to block on)", () => {
  expect(nextBarrierPending(true, 0, false, false)).toBe(false);
});

test("nextBarrierPending: left unchanged while a previous wave is still in flight", () => {
  expect(nextBarrierPending(true, 2, false, true)).toBe(true);
  expect(nextBarrierPending(false, 2, false, true)).toBe(false);
});

// ---------------------------------------------------------------------------
// Dispatch requests (card bf76d37f): the Deck side of the agent's MCP tool.
// Behavioural throughout -- runDispatchRequestPoll is dependency-injected on
// purpose, so the park branch, the throwing dispatch and the throwing resolve
// are all real executions here, not source scans.
// ---------------------------------------------------------------------------

function request(id: string): DispatchRequest {
  return {
    id,
    project_key: "k",
    from_peer: "agent-1",
    status: "pending",
    created_at: "2026-01-01T00:00:00.000Z",
    resolved_at: null,
    outcome: null
  };
}

test("composeDispatchOutcome: the three buckets are PROJECTED, ambiguous stays a subset of missing", () => {
  const result: DispatchResult = {
    sent: false,
    reason: "empty-queue",
    directives: [
      {
        id: "card-1111",
        title: "Clear the twins",
        directive: "clear",
        injected: [{ tileId: "t1", peerId: "peer-a" }],
        unreached: [
          { peerId: "gone", reason: "no-live-target" },
          { peerId: "dup", reason: "ambiguous" }
        ]
      }
    ]
  };
  const out = composeDispatchOutcome(result);
  expect(out.cards).toHaveLength(1);
  const c = out.cards[0]!;
  expect(c.id).toBe("card-1111"); // COMPLETE id: the broker truncates, not us.
  expect(c.kind).toBe("directive");
  expect(c.matched).toEqual(["peer-a"]);
  // `ambiguous` must be contained in `missing`, exactly as the resolver
  // guarantees -- the subset relation has to survive the projection.
  expect(c.missing).toEqual(["gone", "dup"]);
  expect(c.ambiguous).toEqual(["dup"]);
  for (const a of c.ambiguous) expect(c.missing).toContain(a);
});

test("composeDispatchOutcome: refused and pending targets are separate from matched", () => {
  const out = composeDispatchOutcome({
    sent: true,
    count: 1,
    titles: ["Clear the team"],
    directives: [
      {
        id: "d1",
        title: "Clear the team",
        directive: "clear",
        injected: [{ tileId: "t-written", peerId: "written" }],
        refused: [{ tileId: "t-refused", peerId: "refused", reason: "refused-modal" }],
        pending: [{ tileId: "t-pending", peerId: "pending" }],
        unreached: []
      }
    ]
  });

  expect(out.cards).toEqual([
    {
      id: "d1",
      title: "Clear the team",
      kind: "directive",
      matched: ["written"],
      missing: [],
      ambiguous: [],
      refused: [{ peerId: "refused", reason: "refused-modal" }],
      pending: ["pending"]
    }
  ]);
});

test("composeDispatchOutcome: a mixed wave reports both families, directives first, each with its kind", () => {
  const out = composeDispatchOutcome({
    sent: true,
    count: 1,
    titles: ["Ship the thing"],
    directives: [
      { id: "d1", title: "Compact", directive: "compact", injected: [], unreached: [] }
    ],
    dispatched: [{ id: "n1", title: "Ship the thing", kind: "feature" }]
  });
  expect(out.cards.map((c) => c.id)).toEqual(["d1", "n1"]);
  // A directive that reached nothing and a normal card BOTH carry three empty
  // buckets: `kind` is the only thing that tells them apart.
  expect(out.cards.map((c) => c.kind)).toEqual(["directive", "feature"]);
  expect(out.cards[0]!.missing).toEqual([]);
  expect(out.cards[1]!.missing).toEqual([]);
  expect(out.note).toContain("1 card announced");
  expect(out.note).toContain("1 directive card executed");
});

test("composeDispatchOutcome: nothing eligible is a SUCCESS with an empty cards list, not an error", () => {
  const out = composeDispatchOutcome({ sent: false, reason: "empty-queue" });
  expect(out.cards).toEqual([]);
  expect(out.note).toContain("nothing eligible");
  // The reason must survive: an empty queue and a missing lead are the same
  // "nothing happened" for very different operator actions.
  expect(out.note).toContain("empty-queue");
  expect(composeDispatchOutcome({ sent: false, reason: "no-lead" }).note).toContain("no-lead");
});

function pollDeps(
  opts: {
    requests?: DispatchRequest[];
    inFlight?: boolean | string[];
    held?: string[];
    dispatch?: () => Promise<DispatchResult>;
    resolveThrows?: boolean;
  } = {}
) {
  const calls: string[] = [];
  const resolved: { id: string; outcome: DispatchRequestOutcome }[] = [];
  const reported: { message: string; error: unknown }[] = [];
  return {
    calls,
    resolved,
    reported,
    deps: {
      list: async () => {
        calls.push("list");
        return opts.requests ?? [];
      },
      inFlight: (lotId?: string) =>
        Array.isArray(opts.inFlight) ? opts.inFlight.includes(lotId ?? "default") : (opts.inFlight ?? false),
      holds: async (lotId: string) => {
        calls.push(`holds:${lotId}`);
        return opts.held?.includes(lotId) ?? false;
      },
      dispatch:
        opts.dispatch ??
        (async (lotId?: string) => {
          calls.push(lotId === undefined ? "dispatch" : `dispatch:${lotId}`);
          return { sent: false, reason: "empty-queue" } as DispatchResult;
        }),
      resolve: async (id: string, outcome: DispatchRequestOutcome) => {
        calls.push(`resolve:${id}`);
        if (opts.resolveThrows) throw new Error("resolve exploded");
        resolved.push({ id, outcome });
      },
      reportError: (message: string, error: unknown) => reported.push({ message, error })
    }
  };
}

test("runDispatchRequestPoll: no pending request never triggers a dispatch nobody asked for", async () => {
  const { calls, deps } = pollDeps({ requests: [] });
  await runDispatchRequestPoll(deps);
  // The MECHANISM is the empty loop, not a length guard: an explicit
  // `requests.length === 0` early return was measured redundant (removing it
  // left this probe and every other one green), so it was deleted rather than
  // kept as a line nothing can falsify.
  expect(calls).toEqual(["list"]);
});

test("runDispatchRequestPoll: a dispatch already in flight PARKS the request -- nothing dispatched, nothing resolved", async () => {
  const { calls, resolved, deps } = pollDeps({ requests: [request("r1")], inFlight: true });
  await runDispatchRequestPoll(deps);
  // Not resolved is the whole point: the request survives to the next tick.
  // Resolving it here would consume it against a dispatch that never ran, and
  // queueing behind the in-flight run would answer about a dispatch this
  // requester did not cause (dispatchNext coalesces concurrent callers).
  expect(calls).toEqual(["list"]);
  expect(resolved).toEqual([]);
});

test("runDispatchRequestPoll: serves each pending request in order", async () => {
  const { calls, resolved, deps } = pollDeps({ requests: [request("r1"), request("r2")] });
  await runDispatchRequestPoll(deps);
  expect(calls).toEqual(["list", "dispatch", "resolve:r1", "dispatch", "resolve:r2"]);
  expect(resolved.map((r) => r.id)).toEqual(["r1", "r2"]);
});

test("runDispatchRequestPoll: a THROWING dispatch still answers, with a failure note", async () => {
  const { resolved, reported, deps } = pollDeps({
    requests: [request("r1")],
    dispatch: async () => {
      throw new Error("broker unreachable");
    }
  });
  await runDispatchRequestPoll(deps);
  // Silence is the one unacceptable outcome: the requester would time out at
  // 25 s and be told the request is still parked, which is a lie for an
  // exception the Deck swallowed.
  expect(resolved).toHaveLength(1);
  expect(resolved[0]!.outcome.cards).toEqual([]);
  expect(resolved[0]!.outcome.note).toContain("dispatch failed");
  expect(resolved[0]!.outcome.note).toContain("broker unreachable");
  expect(reported).toHaveLength(1);
  expect(reported[0]!.message).toContain("r1");
});

test("runDispatchRequestPoll: a throwing resolve is reported and does not silence the other requests", async () => {
  const { calls, reported, deps } = pollDeps({
    requests: [request("r1"), request("r2")],
    resolveThrows: true
  });
  await runDispatchRequestPoll(deps);
  expect(calls).toEqual(["list", "dispatch", "resolve:r1", "dispatch", "resolve:r2"]);
  expect(reported.map((r) => r.message)).toEqual([
    "dispatch request r1 could not be resolved",
    "dispatch request r2 could not be resolved"
  ]);
});

// Weak: index.ts imports electron and cannot be imported under bun, so its
// wiring is read as text, which cannot prove the values are right at runtime.

/** index.ts with its comments removed -- see stripComments' own note. */
function indexSource(): string {
  return stripComments(
    readFileSync(join(import.meta.dir, "..", "desktop", "src", "main", "index.ts"), "utf-8")
  );
}

/**
 * Drops line and block comments so an anchor cannot be satisfied by a mention
 * in prose. Same hole as the i18n orphan guard: a scan that does not strip
 * comments accepts `// void pollDispatchRequests()` as wiring.
 *
 * Line comments are only stripped when the `//` is the first thing on the line
 * (after indentation), which leaves any `http://` or `://` inside a string
 * untouched -- a naive strip of every `//` would eat the middle of a URL and
 * silently change which slice the anchors below are matched against.
 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((l) => !/^\s*\/\//.test(l))
    .join("\n");
}

/** The body between two anchors, THROWING when either is missing. */
function sliceBetween(src: string, open: string, close: string): string {
  const after = src.split(open);
  // A missing anchor would otherwise yield undefined -> "" and every
  // `toContain` below would fail for the wrong reason, or worse, a `.length`
  // check would pass over an empty slice.
  if (after.length < 2) throw new Error(`anchor not found: ${open}`);
  const body = after[1]!.split(close);
  if (body.length < 2) throw new Error(`closing anchor not found: ${close}`);
  return body[0]!;
}

test("SOURCE SCAN (weak): the poller is called INSIDE the 10 s timer body, not merely mentioned", () => {
  const src = indexSource();
  // Bounded to the interval body specifically: wrapping both call sites in a
  // never-taken branch would not satisfy this check, and it pins the polling
  // cadence at the same time.
  const timerBody = sliceBetween(src, "inboxTimer = setInterval(", "}, INBOX_POLL_MS)");
  // A LINE-ONLY match, not a substring: `if (NEVER) void pollDispatchRequests()`
  // still CONTAINS the call while never running it, and that mutation was
  // measured green against a plain toContain. Requiring the call to be the
  // whole statement refuses it. This closes the measured instance, not the
  // class -- `void (cond && pollDispatchRequests())` would still pass, which is
  // the standing limit of any source scan.
  const callAlone = /^[ \t]*void pollDispatchRequests\(\)[ \t]*$/m;
  expect(timerBody).toMatch(callAlone);
  // Its four siblings share the tick: if the poller ever moves out of this
  // body, it must move somewhere as load-bearing.
  expect(timerBody).toContain("void pollOperatorInbox()");
  // The operator's manual retry path too, so a broker that came back up does
  // not wait a full tick. Same line-only discipline, same bounded slice.
  const retryBody = sliceBetween(src, "brokerRetry: () => {", "},");
  expect(retryBody).toMatch(callAlone);
});

test("SOURCE SCAN (weak): the poller's three deps are the REAL ones, not stubs", () => {
  const src = indexSource();
  expect(src).toContain("list: () => fetchDispatchRequests(key, { endpoint }, currentWindow)");
  expect(src).toContain("holds: (lotId) => dispatchWatcher.holds(lotId)");
  expect(src).toMatch(/dispatch: \(lotId\) => dispatchNext\(lotId\),\r?\n {6}resolve:/);
  expect(src).toContain("resolve: (id, outcome) => resolveDispatchRequest(id, outcome, { endpoint })");
  // The park branch reads the EXISTING guard rather than declaring a new one.
  expect(src).toContain("inFlight: dispatcher.inFlight");
});

const sendOf = (cardId: string, over: Partial<RoadmapLotOpenSend> = {}): RoadmapLotOpenSend => ({
  card_id: cardId,
  epoch: 0,
  mode: "wave",
  target_peer_id: "lead-1",
  sent_at: "2026-11-27T10:00:00.000Z",
  claimed_at: null,
  own: true,
  ...over
});

const never = () => new Promise<never>(() => {});
const SENT = "aaaaaaaa-0000-0000-0000-0000000000a1";
const LATER = "bbbbbbbb-0000-0000-0000-0000000000b2";
const sentCard = (over: Partial<RoadmapItem> = {}) => item({ id: SENT, title: "Sent before restart", ...over });
const laterCard = (over: Partial<RoadmapItem> = {}) => item({ id: LATER, title: "Sent by hand", ...over });
const nextHead = (over: Partial<RoadmapItem> = {}) => item({ id: "next", title: "Next head", queue: 1, ...over });

function watched(readTimeoutMs?: number) {
  const broker = {
    hung: null as "capability" | "state" | "list" | null,
    lots: true,
    atomic: true,
    open: [] as RoadmapLotOpenSend[],
    cards: [] as RoadmapItem[],
    failure: null as Error | null,
    dispatchFailure: null as Error | null,
    result: { sent: true, title: "Next head", dispatched: [{ id: "next", title: "Next head", kind: "feature" }] } as DispatchResult,
    gate: null as Promise<void> | null,
    onSnapshot: () => {},
    signals: [] as AbortSignal[]
  };
  const log = {
    reads: [] as string[],
    dispatched: 0,
    journal: [] as string[],
    warns: [] as string[],
    errors: [] as string[],
    answered: [] as string[]
  };
  const source: BarrierSource = {
    capability: async (signal) => {
      broker.signals.push(signal);
      if (broker.hung === "capability") await never();
      return !broker.atomic ? null : broker.lots ? { ...CAPABILITY, lots: 1 } : CAPABILITY;
    },
    state: async (lotId) => {
      if (broker.hung === "state") await never();
      log.reads.push(lotId);
      const open_sends = [...broker.open];
      broker.onSnapshot();
      if (broker.gate) await broker.gate;
      if (broker.failure) throw broker.failure;
      return { open_sends, execution: null, queue: [] };
    },
    list: async () => {
      if (broker.hung === "list") await never();
      return broker.cards.map((c) => ({ ...c }));
    },
    lotName: async () => null
  };
  const watcher: DispatchWatcher = createDispatchWatcher({
    openRead: () => source,
    dispatch: async () => {
      log.dispatched++;
      if (broker.dispatchFailure) throw broker.dispatchFailure;
      const members = broker.result.dispatched ?? [];
      watcher.track("default", members);
      broker.open.push(...members.map((m) => sendOf(m.id)));
      return broker.result;
    },
    answerRequests: async (lotId) => void log.answered.push(lotId),
    journal: (l) => log.journal.push(l),
    warn: (l) => log.warns.push(l),
    reportError: (_m, e) => log.errors.push((e as Error).message),
    traceError: () => {},
    ...(readTimeoutMs === undefined ? {} : { readTimeoutMs })
  });
  const settle = (id: string) => {
    broker.open = broker.open.filter((s) => s.card_id !== id);
    broker.cards = broker.cards.map((c) => (c.id === id ? { ...c, status: "done" as const } : c));
  };
  const barrierLines = () => log.journal.filter((l) => l.startsWith("wave barrier"));
  return { watcher, broker, log, settle, barrierLines };
}

test("waitingSends: only this operator's wave sends on a listed card hold the barrier", () => {
  const sends = [
    sendOf("own-wave"),
    sendOf("foreign", { own: false }),
    sendOf("assigned", { mode: "assign" }),
    sendOf("gone")
  ];
  const items = ["own-wave", "foreign", "assigned"].map((id) => item({ id }));
  expect(waitingSends(sends, items).map((s) => s.card_id)).toEqual(["own-wave"]);
});

test("watcher: a restarted Deck names the open send it waits on, and advances once it is settled", async () => {
  const h = watched();
  h.broker.open = [sendOf(SENT)];
  h.broker.cards = [sentCard(), nextHead()];
  await h.watcher.tick();
  await h.watcher.tick();
  expect(h.log.dispatched).toBe(0);
  expect(h.barrierLines()).toEqual([
    'wave barrier: waiting on 1 sent item(s) before advancing the queue: aaaaaaaa "Sent before restart" (sent 2026-11-27T10:00:00.000Z); close a card or send it again if its order is lost'
  ]);
  h.settle(SENT);
  await h.watcher.tick();
  expect(h.log.dispatched).toBe(1);
  expect(h.log.journal).toContain('dispatched item done: "Sent before restart"');
  expect(h.log.journal).toContain('auto-dispatched next queued item: "Next head"');
  expect(h.log.reads).toEqual(["default", "default", "default"]);
  expect(h.log.answered).toEqual([]);
});

test("watcher: after a restart, a manual send that settles does not open the barrier while an older send is open", async () => {
  const h = watched();
  h.broker.open = [sendOf(SENT)];
  h.broker.cards = [sentCard(), laterCard(), nextHead()];
  await h.watcher.tick();
  h.watcher.track("default", [{ id: LATER, title: "Sent by hand", kind: "feature" }]);
  h.broker.open.push(sendOf(LATER));
  await h.watcher.tick();
  h.settle(LATER);
  await h.watcher.tick();
  expect(h.log.dispatched).toBe(0);
  h.settle(SENT);
  await h.watcher.tick();
  expect(h.log.dispatched).toBe(1);
});

test("watcher: a restart with no open send dispatches nothing and stops reading", async () => {
  const h = watched();
  h.broker.cards = [nextHead()];
  await h.watcher.tick();
  await h.watcher.tick();
  expect(h.log.dispatched).toBe(0);
  expect(h.log.reads).toEqual(["default"]);
});

test("watcher: another operator's sends, assignments and unlisted cards do not keep the queue waiting", async () => {
  const h = watched();
  h.broker.cards = [sentCard(), laterCard(), item({ id: "assigned" }), nextHead()];
  h.broker.open = [sendOf(SENT), sendOf(LATER, { own: false }), sendOf("assigned", { mode: "assign" }), sendOf("unlisted")];
  await h.watcher.tick();
  h.settle(SENT);
  await h.watcher.tick();
  expect(h.log.dispatched).toBe(1);
});

test("watcher: a send the register releases without closing its card advances the queue", async () => {
  const h = watched();
  h.broker.open = [sendOf(SENT)];
  h.broker.cards = [sentCard(), nextHead()];
  await h.watcher.tick();
  h.broker.open = [];
  await h.watcher.tick();
  expect(h.log.dispatched).toBe(1);
  expect(h.log.journal).toContain('dispatched item released by the send register: "Sent before restart"');
});

test("watcher: a card that left the roadmap releases the barrier and is journaled by id", async () => {
  const h = watched();
  h.broker.open = [sendOf(SENT)];
  h.broker.cards = [sentCard(), nextHead()];
  await h.watcher.tick();
  h.broker.cards = [nextHead()];
  await h.watcher.tick();
  expect(h.log.dispatched).toBe(1);
  expect(h.log.journal).toContain("dispatched item vanished from the roadmap: aaaaaaaa");
});

test("watcher: a failed register read holds the barrier and is reported once", async () => {
  const h = watched();
  h.broker.open = [sendOf(SENT)];
  h.broker.cards = [sentCard(), nextHead()];
  await h.watcher.tick();
  h.broker.failure = new Error("register down");
  await h.watcher.tick();
  await h.watcher.tick();
  await h.watcher.tick();
  expect(h.log.dispatched).toBe(0);
  expect(h.log.errors).toEqual(["register down"]);
});

test("watcher: a first read that fails is retried, and the sends it then finds hold the barrier", async () => {
  const h = watched();
  h.broker.open = [sendOf(SENT)];
  h.broker.cards = [sentCard(), nextHead()];
  h.broker.failure = new Error("broker still starting");
  await h.watcher.tick();
  h.broker.failure = null;
  await h.watcher.tick();
  h.settle(SENT);
  await h.watcher.tick();
  expect(h.log.dispatched).toBe(1);
});

test("watcher: a different failure, or the same one after a successful tick, is reported again", async () => {
  const h = watched();
  h.broker.open = [sendOf(SENT)];
  h.broker.cards = [sentCard()];
  for (const failure of ["a", "b", null, "b"]) {
    h.broker.failure = failure === null ? null : new Error(failure);
    await h.watcher.tick();
  }
  expect(h.log.errors).toEqual(["a", "b", "b"]);
});

test("watcher: a tick whose dispatch fails after the read does not reset the failure memory", async () => {
  const h = watched();
  h.broker.open = [sendOf(SENT)];
  h.broker.cards = [sentCard(), nextHead({ depends_on: [SENT] })];
  await h.watcher.tick();
  h.broker.open = [];
  await h.watcher.tick();
  h.broker.cards = [sentCard({ status: "done" }), nextHead()];
  h.broker.dispatchFailure = new Error("dispatch exploded");
  await h.watcher.tick();
  await h.watcher.tick();
  expect(h.log.dispatched).toBe(2);
  expect(h.log.errors).toEqual(["dispatch exploded"]);
});

test("watcher: a send tracked while the register is being read is not released by that older answer", async () => {
  const h = watched();
  h.broker.open = [sendOf(SENT)];
  h.broker.cards = [sentCard(), laterCard(), nextHead()];
  await h.watcher.tick();
  let release!: () => void;
  h.broker.gate = new Promise<void>((resolve) => (release = resolve));
  h.settle(SENT);
  const snapshot = new Promise<void>((resolve) => (h.broker.onSnapshot = resolve));
  const reading = h.watcher.tick();
  await reachedWithin(snapshot, "the register snapshot");
  h.watcher.track("default", [{ id: LATER, title: "Sent by hand", kind: "feature" }]);
  h.broker.open.push(sendOf(LATER));
  release();
  await reading;
  expect(h.log.dispatched).toBe(0);
  h.broker.gate = null;
  await h.watcher.tick();
  expect(h.log.dispatched).toBe(0);
  h.settle(LATER);
  await h.watcher.tick();
  expect(h.log.dispatched).toBe(1);
});

test("watcher: a tick that arrives while one is reading does not read", async () => {
  const h = watched();
  let release!: () => void;
  h.broker.gate = new Promise<void>((resolve) => (release = resolve));
  const first = h.watcher.tick();
  await h.watcher.tick();
  release();
  await first;
  expect(h.log.reads).toEqual(["default"]);
});

test.each<[string, (b: ReturnType<typeof watched>["broker"], on: boolean) => void]>([
  ["no lot capability", (b, on) => void (b.lots = on)],
  ["no atomic dispatch", (b, on) => void (b.atomic = on)]
])("watcher: a broker with %s gets no automatic advance, said once per outage", async (_name, serve) => {
  const h = watched();
  h.broker.cards = [sentCard({ status: "done" }), nextHead()];
  serve(h.broker, false);
  await h.watcher.tick();
  h.watcher.track("default", [{ id: SENT, title: "Sent before restart", kind: "feature" }]);
  await h.watcher.tick();
  await h.watcher.tick();
  expect(h.log.dispatched).toBe(0);
  expect(h.log.reads).toEqual([]);
  expect(h.log.warns).toHaveLength(1);
  expect(h.log.warns[0]).toContain("automatic dispatch suspended");
  serve(h.broker, true);
  await h.watcher.tick();
  expect(h.log.dispatched).toBe(0);
  expect(h.log.reads).toEqual(["default"]);
  serve(h.broker, false);
  h.watcher.track("default", [{ id: LATER, title: "Sent by hand", kind: "feature" }]);
  await h.watcher.tick();
  expect(h.log.warns).toHaveLength(2);
});

test.each(["capability", "state", "list"] as const)(
  "watcher: a %s read that never answers is abandoned, reported once, and the next tick reads again",
  async (hung) => {
    const h = watched(20);
    h.broker.open = [sendOf(SENT)];
    h.broker.cards = [sentCard(), nextHead()];
    await h.watcher.tick();
    h.settle(SENT);
    h.broker.hung = hung;
    await reachedWithin(h.watcher.tick(), "the first unanswered tick");
    await reachedWithin(h.watcher.tick(), "the second unanswered tick");
    expect(h.broker.signals.map((s) => s.aborted)).toEqual([false, true, true]);
    expect(h.log.dispatched).toBe(0);
    expect(h.log.errors).toEqual(["the barrier read did not answer within 20 ms"]);
    h.broker.hung = null;
    await h.watcher.tick();
    expect(h.log.dispatched).toBe(1);
  }
);

test("watcher: with no deadline given, a read gets more than a second and less than the twenty-second watch interval", async () => {
  const h = watched();
  const timers = spyOn(globalThis, "setTimeout");
  try {
    await h.watcher.tick();
    const delays = timers.mock.calls.map((call) => call[1] as number);
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBeGreaterThan(1_000);
    expect(delays[0]).toBeLessThan(20_000);
  } finally {
    timers.mockRestore();
  }
});

test("watcher: an answer that arrives after the deadline is dropped", async () => {
  const h = watched(20);
  h.broker.open = [sendOf(SENT)];
  h.broker.cards = [sentCard(), nextHead()];
  await h.watcher.tick();
  let release!: () => void;
  h.broker.gate = new Promise<void>((resolve) => (release = resolve));
  h.settle(SENT);
  await reachedWithin(h.watcher.tick(), "the unanswered tick");
  release();
  await Bun.sleep(0);
  expect(h.log.dispatched).toBe(0);
  expect(h.log.journal.filter((l) => l.startsWith("dispatched item"))).toEqual([]);
});

test("deckWatcherDeps names the dispatch channel on the journal and the error sink, and passes dispatch and warn through", async () => {
  const lines: unknown[][] = [];
  const dispatch = async (): Promise<DispatchResult> => ({ sent: false });
  const warn = (): void => {};
  const deps = deckWatcherDeps({
    endpoint: () => ({ url: "http://127.0.0.1:1", token: null }),
    projectKey: () => "p",
    window: () => null,
    dispatch,
    journal: { add: (kind, line) => lines.push(["journal", kind, line]) },
    warn,
    reportError: (source, message, error) => void lines.push(["error", source, message, error]),
    traceError: (source, message, error) => void lines.push(["trace", source, message, error])
  });
  deps.journal("a line");
  deps.reportError("a message", "a cause");
  deps.traceError("a traced message", "its cause");
  expect(lines).toEqual([
    ["journal", "dispatch", "a line"],
    ["error", "dispatch", "a message", "a cause"],
    ["trace", "dispatch", "a traced message", "its cause"]
  ]);
  expect(deps.dispatch).toBe(dispatch);
  expect(deps.warn).toBe(warn);
});

function releasedOnto(...cards: RoadmapItem[]) {
  const h = watched();
  h.broker.open = [sendOf(SENT)];
  h.broker.cards = [sentCard(), ...cards];
  const run = async () => {
    await h.watcher.tick();
    h.settle(SENT);
    await h.watcher.tick();
  };
  return { ...h, run };
}

test("watcher: an unknown dependency holds the head, the journal names it, and the head leaves once it is fixed", async () => {
  const h = releasedOnto(nextHead({ title: "Blocked head", depends_on: ["deadbeef"] }));
  await h.run();
  expect(h.log.dispatched).toBe(0);
  expect(h.barrierLines().at(-1)).toContain('"Blocked head"');
  expect(h.barrierLines().at(-1)).toContain("depends on an id that matches no card: deadbeef");
  h.broker.cards = [nextHead()];
  await h.watcher.tick();
  expect(h.log.dispatched).toBe(1);
});

test("watcher: an unfinished dependency holds the head and the journal names it by title", async () => {
  const dep = item({ id: DEP_ID, title: "Still running prerequisite", status: "in_progress" });
  const h = releasedOnto(dep, nextHead({ title: "Waiting head", depends_on: ["3f9a1c2e"] }));
  await h.run();
  expect(h.log.dispatched).toBe(0);
  expect(h.barrierLines().at(-1)).toContain('"Still running prerequisite"');
  expect(h.barrierLines().at(-1)).not.toContain("matches no card");
});

test("watcher: a dependency on an archived card lets the head dispatch", async () => {
  const dep = item({ id: DEP_ID, status: "archived" });
  const h = releasedOnto(dep, nextHead({ depends_on: [DEP_ID] }));
  await h.run();
  expect(h.log.dispatched).toBe(1);
});

test("watcher: a dispatched wave whose cards all closed is not tracked, so the head is retried instead of stalling", async () => {
  const h = releasedOnto(nextHead());
  h.broker.result = { sent: true, skipped: [{ id: "x", title: "X", kind: "feature" }] };
  await h.run();
  expect(h.log.dispatched).toBe(1);
  expect(h.log.journal.some((l) => l.startsWith("auto-dispatched"))).toBe(false);
  expect(h.barrierLines().at(-1)).toContain("every announced card closed meanwhile");
  await h.watcher.tick();
  expect(h.log.dispatched).toBe(2);
});

function wavePool(cards: RoadmapItem[]) {
  const live = new Map(cards.map((c) => [c.id, { ...c, content_rev: 1 }]));
  const writes: RoadmapUpsertFields[] = [];
  const io: GuardedWriteIo = {
    read: async (id) => live.get(id) ?? null,
    write: async (fields) => {
      writes.push(fields);
      const cur = live.get(fields.id!)!;
      if (fields.expected_content_rev !== undefined && fields.expected_content_rev !== cur.content_rev) {
        throw new RoadmapRequestError(formatRoadmapStaleSaveError("the card changed"), 409, "/roadmap/upsert");
      }
      const { id: _id, expected_content_rev: _token, ...rest } = fields;
      const next = { ...cur, ...(rest as Partial<RoadmapItem>), content_rev: cur.content_rev! + 1 };
      live.set(cur.id, next);
      return next;
    },
    trace: () => {}
  };
  const edit = (id: string, patch: Partial<RoadmapItem>) =>
    live.set(id, { ...live.get(id)!, ...patch, content_rev: live.get(id)!.content_rev! + 1 });
  const snapshot = (id: string): RoadmapItem => ({ ...live.get(id)! });
  return { live, writes, io, edit, snapshot };
}

test("dispatchNormalWave: a member closed during the announce keeps its state; the wave is still sent and names the skipped card", async () => {
  for (const closed of ["done", "archived"] as const) {
    const pool = wavePool([item({ id: "a", title: "A", status: "idea", queue: 1 })]);
    const snap = pool.snapshot("a");
    const warned: string[] = [];
    let announces = 0;
    const out = await dispatchNormalWave([snap], {
      announce: async () => {
        announces++;
        pool.edit("a", { status: closed });
        return 1;
      },
      upsert: async (it) => ((await unqueueDispatched(it, pool.io)).written ? undefined : "skipped"),
      warn: (line) => warned.push(line)
    });
    expect(announces).toBe(1);
    expect(pool.live.get("a")!.status).toBe(closed);
    expect(pool.writes).toHaveLength(1);
    expect(out.dispatched).toEqual([]);
    expect(out.failed).toEqual([]);
    expect(out.skipped.map((i) => i.id)).toEqual(["a"]);
    expect(out.result).toEqual({ sent: true, skipped: [{ id: "a", title: "A", kind: "feature" }] });
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('"A"');
  }
});

test("dispatchNormalWave: a member edited during the announce is still unqueued after the re-read, a closed sibling is skipped and warned", async () => {
  const pool = wavePool([
    item({ id: "a", title: "A", status: "idea", queue: 1 }),
    item({ id: "b", title: "B", status: "planned", queue: 1 }),
    item({ id: "c", title: "C", status: "planned", queue: 1 })
  ]);
  const wave = ["a", "b", "c"].map((id) => pool.snapshot(id));
  const warned: string[] = [];
  const out = await dispatchNormalWave(wave, {
    announce: async () => {
      pool.edit("a", { title: "A renamed" });
      pool.edit("b", { status: "done" });
      return 1;
    },
    upsert: async (it) => ((await unqueueDispatched(it, pool.io)).written ? undefined : "skipped"),
    warn: (line) => warned.push(line)
  });
  expect(out.dispatched.map((i) => i.id)).toEqual(["a", "c"]);
  expect(out.skipped.map((i) => i.id)).toEqual(["b"]);
  expect(out.result).toEqual({
    sent: true,
    count: 2,
    titles: ["A", "C"],
    skipped: [{ id: "b", title: "B", kind: "feature" }]
  });
  expect(warned).toHaveLength(1);
  expect(pool.live.get("a")).toMatchObject({ title: "A renamed", status: "planned", queue: null });
  expect(pool.live.get("b")!.status).toBe("done");
});

test("dispatchTracked: only a wave that left a tracked member counts as in flight", () => {
  const member = { id: "a", title: "A", kind: "feature" };
  expect(dispatchTracked({ sent: true, title: "A", dispatched: [member] })).toBe(true);
  expect(dispatchTracked({ sent: true, skipped: [member] })).toBe(false);
  expect(dispatchTracked({ sent: false, reason: "no-lead" })).toBe(false);
});

test("composeDispatchOutcome: a wave whose cards all closed is not reported as nothing eligible", () => {
  const outcome = composeDispatchOutcome({ sent: true, skipped: [{ id: "a", title: "A", kind: "feature" }] });
  expect(outcome.cards).toEqual([]);
  expect(outcome.note).toContain("closed before they were unqueued");
  expect(outcome.note).not.toContain("nothing eligible");
});

test("runDirectiveWave: a directive closed since it was read is not executed and not reported as an error", async () => {
  const pool = wavePool([item({ id: "d", kind: "directive", directive: "clear", status: "planned", queue: 1 })]);
  const snap = pool.snapshot("d");
  pool.edit("d", { status: "done" });
  const { order, reported, deps } = mockDirectiveDeps();
  deps.markDone = async (it: RoadmapItem) => ((await markDirectiveDone(it, pool.io)).written ? undefined : "skipped");
  const executed = await runDirectiveWave([snap], deps);
  expect(order).toEqual([]);
  expect(executed).toEqual([]);
  expect(reported).toEqual([]);
  expect(pool.live.get("d")).toMatchObject({ status: "done" });
  expect(pool.writes).toHaveLength(1);
});

test("runDirectiveWave: a directive edited since it was read is marked done with the fresh token, then executed", async () => {
  const pool = wavePool([item({ id: "d", kind: "directive", directive: "clear", status: "planned", queue: 1 })]);
  const snap = pool.snapshot("d");
  pool.edit("d", { title: "renamed" });
  const { order, deps } = mockDirectiveDeps();
  deps.markDone = async (it: RoadmapItem) => ((await markDirectiveDone(it, pool.io)).written ? undefined : "skipped");
  await runDirectiveWave([snap], deps);
  expect(order[0]).toBe("execute:d");
  expect(pool.writes.map((w) => w.expected_content_rev)).toEqual([1, 2]);
  expect(pool.live.get("d")).toMatchObject({ status: "done", queue: null });
});

test("runDirectiveWave: a skipped directive does not stop its siblings", async () => {
  const { order, deps } = mockDirectiveDeps();
  deps.markDone = async (it: RoadmapItem) => (it.id === "a" ? "skipped" : undefined);
  await runDirectiveWave(
    [item({ id: "a", kind: "directive", directive: "clear" }), item({ id: "b", kind: "directive", directive: "compact" })],
    deps
  );
  expect(order.filter((o) => o.startsWith("execute:"))).toEqual(["execute:b"]);
});

function assignHarness(pool: ReturnType<typeof wavePool>, over: Partial<AssignDeps> = {}) {
  const log = {
    announced: [] as string[],
    journaled: [] as string[],
    warned: [] as string[],
    errors: [] as unknown[],
    traced: [] as [string, unknown][]
  };
  const deps: AssignDeps = {
    local: true,
    read: async (id) => (pool.live.has(id) ? pool.snapshot(id) : null),
    announce: async (_item, target) => {
      log.announced.push(target);
      return 1;
    },
    write: (it) => assignInProgress(it, pool.io),
    journal: (line) => log.journaled.push(line),
    warn: (line) => log.warned.push(line),
    traceError: (message, error) => log.traced.push([message, error]),
    reportError: (_message, error) => log.errors.push(error),
    ...over
  };
  return { deps, log };
}

test("runAssign: a card closed after the read is announced, then reported sent with the write skipped and a warning", async () => {
  const pool = wavePool([item({ id: "a", title: "A", status: "planned", queue: 1 })]);
  const { deps, log } = assignHarness(pool, {
    announce: async () => {
      pool.edit("a", { status: "done" });
      return 1;
    }
  });
  const result = await runAssign("a", " peer-1 ", deps);
  expect(result).toEqual({ sent: true, writeSkipped: true });
  expect(log.warned).toHaveLength(1);
  expect(log.warned[0]).toContain('"A"');
  expect(log.journaled).toEqual([]);
  expect(pool.live.get("a")!.status).toBe("done");
});

test("runAssign: an announce that reaches no peer writes nothing and warns nothing", async () => {
  const pool = wavePool([item({ id: "a", status: "planned", queue: 1 })]);
  const { deps, log } = assignHarness(pool, { announce: async () => 0 });
  expect(await runAssign("a", "peer-1", deps)).toEqual({ sent: false });
  expect(pool.writes).toEqual([]);
  expect(log.warned).toEqual([]);
});

test("runAssign: a written assignment is journaled and carries no skip flag", async () => {
  const pool = wavePool([item({ id: "a", title: "A", status: "planned", queue: 1 })]);
  const { deps, log } = assignHarness(pool);
  expect(await runAssign("a", "peer-1", deps)).toEqual({ sent: true });
  expect(log.announced).toEqual(["peer-1"]);
  expect(log.journaled).toHaveLength(1);
  expect(pool.live.get("a")).toMatchObject({ status: "in_progress", queue: null });
});

test("runAssign: a blank peer or an unknown card announces nothing; a throwing write is reported and answers sent:false", async () => {
  const pool = wavePool([item({ id: "a", status: "planned", queue: 1 })]);
  const blank = assignHarness(pool);
  expect(await runAssign("a", "   ", blank.deps)).toEqual({ sent: false });
  expect(await runAssign("missing", "peer-1", blank.deps)).toEqual({ sent: false });
  expect(blank.log.announced).toEqual([]);

  const boom = new Error("write failed");
  const failing = assignHarness(pool, {
    write: async () => {
      throw boom;
    }
  });
  expect(await runAssign("a", "peer-1", failing.deps)).toEqual({ sent: false });
  expect([failing.log.errors, failing.log.traced]).toEqual([[undefined], [["assign failed", boom]]]);
});

function stopHarness(pool: ReturnType<typeof wavePool>, over: Partial<StopDeps> = {}) {
  const log = { order: [] as string[], journaled: [] as string[], errors: [] as unknown[] };
  const deps: StopDeps = {
    read: async (id) => (pool.live.has(id) ? pool.snapshot(id) : null),
    write: async (it) => {
      log.order.push("write");
      return requestOperatorStop(it, pool.io);
    },
    notify: async () => {
      log.order.push("notify");
      return "supervisor";
    },
    journal: (line) => log.journaled.push(line),
    reportError: (_message, error) => log.errors.push(error),
    ...over
  };
  return { deps, log };
}

const runningCard = () => item({ id: "a", title: "A", status: "in_progress", locked: true, locked_by: "p1", queue: null });

test("runStop: the guarded write comes before the notice, and a written stop reports how the notice went out", async () => {
  const pool = wavePool([runningCard()]);
  const { deps, log } = stopHarness(pool);
  expect(await runStop("a", deps)).toEqual({ stopped: true, via: "supervisor" });
  expect(log.order).toEqual(["write", "notify"]);
  expect(pool.live.get("a")).toMatchObject({ status: "planned", locked: false });
  expect(log.journaled).toHaveLength(1);
});

test("runStop: a card that changed between the read and the write sends no notice", async () => {
  const pool = wavePool([runningCard()]);
  const { deps, log } = stopHarness(pool, {
    read: async (id) => {
      const seen = pool.snapshot(id);
      pool.edit(id, { status: "done" });
      return seen;
    }
  });
  expect(await runStop("a", deps)).toEqual({ stopped: false, via: "none", reason: "card-changed" });
  expect(log.order).toEqual(["write"]);
  expect(log.journaled).toEqual([]);
  expect(pool.live.get("a")!.status).toBe("done");
});

test("runStop: a notice that fails after the write still answers stopped:true via none and is reported", async () => {
  const pool = wavePool([runningCard()]);
  const down = new Error("broker unreachable");
  const { deps, log } = stopHarness(pool, {
    notify: async () => {
      throw down;
    }
  });
  expect(await runStop("a", deps)).toEqual({ stopped: true, via: "none" });
  expect(log.errors).toEqual([down]);
  expect(pool.live.get("a")!.status).toBe("planned");
});

test("runStop: a write that throws is reported once and rethrown unchanged, with no notice", async () => {
  const pool = wavePool([runningCard()]);
  const stale = new RoadmapRequestError(formatRoadmapStaleSaveError("the card changed"), 409, "/roadmap/upsert");
  const { deps, log } = stopHarness(pool, {
    write: async () => {
      throw stale;
    }
  });
  await expect(runStop("a", deps)).rejects.toBe(stale);
  expect(log.errors).toEqual([stale]);
  expect(log.order).toEqual([]);
});

test("runStop: an unknown card answers not-found without writing or notifying", async () => {
  const pool = wavePool([runningCard()]);
  const { deps, log } = stopHarness(pool);
  expect(await runStop("missing", deps)).toEqual({ stopped: false, via: "none", reason: "not-found" });
  expect(log.order).toEqual([]);
  expect(pool.writes).toEqual([]);
});

test("runStop: the notice and the journal carry the title of the card that was written, not the one first read", async () => {
  const pool = wavePool([runningCard()]);
  const notified: string[] = [];
  const { deps, log } = stopHarness(pool, {
    read: async (id) => {
      const seen = pool.snapshot(id);
      pool.edit(id, { title: "A renamed" });
      return seen;
    },
    notify: async (it) => {
      notified.push(it.title);
      return "broadcast";
    }
  });
  expect(await runStop("a", deps)).toEqual({ stopped: true, via: "broadcast" });
  expect(pool.writes.map((w) => w.expected_content_rev)).toEqual([1, 2]);
  expect(notified).toEqual(["A renamed"]);
  expect(log.journaled[0]).toContain("A renamed");
});

const BROKER_ID = "11111111-aaaa-bbbb-cccc-222222222222";
const CAPABILITY = { version: 1 as const, broker_id: BROKER_ID, max_operation_ms: 600_000, max_members: 50, registry_capacity: 2000 };
const TAG = "a".repeat(64);

function tokened(over: Partial<RoadmapItem>): RoadmapItem {
  return item({ content_rev: 3, dispatch_state_tag: TAG, queue: 1, ...over });
}

type Answer = (action: "execute" | "resolve", intent: AtomicDispatchIntent) => AtomicDispatchDelivery;

function sentOf(intent: AtomicDispatchIntent, ids?: string[]): AtomicDispatchDelivery {
  const members = intent.members.filter((m) => !ids || ids.includes(m.id));
  return {
    delivery: "sent",
    operation_id: intent.operation_id,
    message_id: 7,
    cards: members.map((m) => ({ id: m.id, title: `title ${m.id}`, kind: "feature" as const }))
  };
}
const notSentOf = (intent: AtomicDispatchIntent, reason: AtomicDispatchRefusal, ids: string[] = []): AtomicDispatchDelivery => ({
  delivery: "not-sent",
  operation_id: intent.operation_id,
  reason,
  card_ids: ids
});
const unknownOf = (intent: AtomicDispatchIntent, reason: "transport" | "expired" | "broker-mismatch" = "transport"): AtomicDispatchDelivery => ({
  delivery: "unknown",
  operation_id: intent.operation_id,
  reason
});

let operationSeq = 0;

const noLotState = async (): Promise<never> => {
  throw new Error("no lot state expected for a default card");
};

function scriptedPort(answers: Answer[]): { port: AtomicPort; posted: { action: string; intent: AtomicDispatchIntent }[] } {
  const posted: { action: string; intent: AtomicDispatchIntent }[] = [];
  const port: AtomicPort = {
    capability: CAPABILITY,
    projectKey: "k",
    groupId: "group-1",
    runRef: null,
    newOperationId: () => `1000:op-${++operationSeq}`,
    post: async (action, intent) => {
      posted.push({ action, intent });
      const answer = answers[posted.length - 1];
      if (!answer) throw new Error(`unexpected post #${posted.length} (${action})`);
      return answer(action, intent);
    }
  };
  return { port, posted };
}

function waveDeps(port: AtomicPort, over: Partial<AtomicWaveDeps> = {}): AtomicWaveDeps & { lines: string[] } {
  const lines: string[] = [];
  return {
    port,
    target: () => ({ peerId: "lead-1", kind: "lead" }),
    reread: async () => [],
    journal: (l) => lines.push(`journal: ${l}`),
    warn: (l) => lines.push(`warn: ${l}`),
    ...over,
    lines
  };
}

const A = tokened({ id: "aaaaaaaa-0000-0000-0000-00000000000a", title: "Card A" });
const B = tokened({ id: "bbbbbbbb-0000-0000-0000-00000000000b", title: "Card B", content_rev: 5 });

const legacyMustNotRun = {
  announce: async (): Promise<number> => {
    throw new Error("legacy announce must not run on the atomic path");
  },
  upsert: async (): Promise<void> => {
    throw new Error("legacy upsert must not run on the atomic path");
  },
  warn: (): void => {
    throw new Error("legacy warn must not run on the atomic path");
  }
};

test("atomic wave: one execute carries every member's tokens and the lead, and only the sent members are tracked", async () => {
  const { port, posted } = scriptedPort([(_a, i) => sentOf(i)]);
  const out = await dispatchWave([A, B], { atomic: waveDeps(port), legacy: legacyMustNotRun, trace: () => {} });
  expect(posted.map((p) => p.action)).toEqual(["execute"]);
  expect(posted[0]!.intent).toMatchObject({
    broker_id: BROKER_ID,
    project_key: "k",
    group_id: "group-1",
    mode: "wave",
    target_kind: "lead",
    to_peer_id: "lead-1",
    members: [
      { id: A.id, expected_content_rev: 3, expected_dispatch_state_tag: TAG },
      { id: B.id, expected_content_rev: 5, expected_dispatch_state_tag: TAG }
    ]
  });
  expect(out.result).toMatchObject({ sent: true, delivery: "sent", count: 2, titles: ["Card A", "Card B"] });
  expect(out.dispatched.map((i) => i.id)).toEqual([A.id, B.id]);
  expect(out.pending).toBeNull();
});

const wrongCards: [string, (i: AtomicDispatchIntent) => AtomicDispatchDelivery][] = [
  ["a card missing", (i) => sentOf(i, [A.id])],
  [
    "a card too many",
    (i) => {
      const full = sentOf(i);
      return full.delivery === "sent" ? { ...full, cards: [...full.cards, { id: "eeeeeeee-0000-0000-0000-00000000000e", title: "Stranger", kind: "feature" as const }] } : full;
    }
  ],
  [
    "a card listed twice",
    (i) => {
      const full = sentOf(i);
      return full.delivery === "sent" ? { ...full, cards: [full.cards[0]!, full.cards[0]!] } : full;
    }
  ]
];

test.each(wrongCards)("atomic wave: a sent outcome with %s is unknown, settled by resolve and tracks nothing", async (_name, answer) => {
  const { port, posted } = scriptedPort([(_a, i) => answer(i), (_a, i) => answer(i)]);
  const out = await dispatchWave([A, B], { atomic: waveDeps(port), legacy: legacyMustNotRun, trace: () => {} });
  expect(posted.map((p) => p.action)).toEqual(["execute", "resolve"]);
  expect(posted[1]!.intent.operation_id).toBe(posted[0]!.intent.operation_id);
  expect(out.result).toMatchObject({ sent: false, delivery: "unknown", reason: "unconfirmed" });
  expect(out.dispatched).toEqual([]);
  expect(out.pending?.members.map((m) => m.id)).toEqual([A.id, B.id]);
});

test("atomic wave: a sent outcome naming exactly the members in another order is accepted", async () => {
  const { port } = scriptedPort([
    (_a, i) => {
      const full = sentOf(i);
      return full.delivery === "sent" ? { ...full, cards: [...full.cards].reverse() } : full;
    }
  ]);
  const out = await dispatchWave([A, B], { atomic: waveDeps(port), legacy: legacyMustNotRun, trace: () => {} });
  expect(out.result).toMatchObject({ sent: true, delivery: "sent" });
  expect(out.dispatched.map((i) => i.id)).toEqual([A.id, B.id]);
});

test("atomic wave: a first answer that is wrong and a resolve that is right settle as sent", async () => {
  const { port } = scriptedPort([(_a, i) => sentOf(i, [A.id]), (_a, i) => sentOf(i)]);
  const out = await dispatchWave([A, B], { atomic: waveDeps(port), legacy: legacyMustNotRun, trace: () => {} });
  expect(out.result).toMatchObject({ sent: true, delivery: "sent", count: 2 });
});

test("atomic wave: no lead and no sole session means no request and no card touched", async () => {
  const { port, posted } = scriptedPort([]);
  const out = await dispatchWave([A], { atomic: waveDeps(port, { target: () => null }), legacy: legacyMustNotRun, trace: () => {} });
  expect(posted).toHaveLength(0);
  expect(out.result).toEqual({ sent: false, reason: "no-lead" });
});

test("atomic wave: the sole active session is addressed with its own target kind", async () => {
  const { port, posted } = scriptedPort([(_a, i) => sentOf(i)]);
  await dispatchWave([A], { atomic: waveDeps(port, { target: () => ({ peerId: "solo-1", kind: "sole-active-fallback" }) }), legacy: legacyMustNotRun, trace: () => {} });
  expect(posted[0]!.intent).toMatchObject({ target_kind: "sole-active-fallback", to_peer_id: "solo-1" });
});

test("atomic wave: card-changed re-reads and retries ONCE under a new operation id with the fresh tokens", async () => {
  const fresh = tokened({ id: A.id, title: "Card A", content_rev: 9 });
  const { port, posted } = scriptedPort([(_a, i) => notSentOf(i, "card-changed", [A.id]), (_a, i) => sentOf(i)]);
  const deps = waveDeps(port, { reread: async () => [fresh] });
  const out = await dispatchWave([A, B], { atomic: deps, legacy: legacyMustNotRun, trace: () => {} });
  expect(posted.map((p) => p.action)).toEqual(["execute", "execute"]);
  expect(posted[1]!.intent.operation_id).not.toBe(posted[0]!.intent.operation_id);
  expect(posted[1]!.intent.members).toEqual([{ id: A.id, expected_content_rev: 9, expected_dispatch_state_tag: TAG }]);
  expect(out.dispatched.map((i) => i.id)).toEqual([A.id]);
  expect(out.result).toMatchObject({ sent: true, delivery: "sent", notSent: [{ id: B.id, title: "Card B" }] });
  expect(deps.lines.join("\n")).toContain('card "Card B" left the wave before the retry');
});

test("atomic wave: queue-changed is retried too, and a second refusal is final", async () => {
  const { port, posted } = scriptedPort([(_a, i) => notSentOf(i, "queue-changed", [A.id]), (_a, i) => notSentOf(i, "card-changed", [A.id])]);
  const out = await dispatchWave([A], { atomic: waveDeps(port, { reread: async () => [A] }), legacy: legacyMustNotRun, trace: () => {} });
  expect(posted).toHaveLength(2);
  expect(out.result).toMatchObject({ sent: false, delivery: "not-sent", reason: "card-changed", notSent: [{ id: A.id }] });
  expect(out.dispatched).toEqual([]);
});

test("atomic wave: a re-read that finds nothing left sends nothing and names every card", async () => {
  const { port, posted } = scriptedPort([(_a, i) => notSentOf(i, "queue-changed", [A.id, B.id])]);
  const out = await dispatchWave([A, B], { atomic: waveDeps(port), legacy: legacyMustNotRun, trace: () => {} });
  expect(posted).toHaveLength(1);
  expect(out.result).toMatchObject({ sent: false, delivery: "not-sent", reason: "queue-changed" });
  expect(out.result.notSent?.map((m) => m.id)).toEqual([A.id, B.id]);
});

test.each<AtomicDispatchRefusal>(["ineligible", "write-failed", "cancelled-before-execution"])(
  "atomic wave: %s is not retried and names the refusal",
  async (reason) => {
    const { port, posted } = scriptedPort([(_a, i) => notSentOf(i, reason, [B.id])]);
    const out = await dispatchWave([A, B], { atomic: waveDeps(port), legacy: legacyMustNotRun, trace: () => {} });
    expect(posted).toHaveLength(1);
    expect(out.result).toMatchObject({ sent: false, delivery: "not-sent", reason, notSent: [{ id: B.id }] });
    expect(out.dispatched).toEqual([]);
  }
);

test("atomic wave: no-target keeps the no-lead reason the barrier already words", async () => {
  const { port } = scriptedPort([(_a, i) => notSentOf(i, "no-target")]);
  const out = await dispatchWave([A, B], { atomic: waveDeps(port), legacy: legacyMustNotRun, trace: () => {} });
  expect(out.result).toMatchObject({ sent: false, delivery: "not-sent", reason: "no-lead" });
  expect(out.result.notSent?.map((m) => m.id)).toEqual([A.id, B.id]);
});

test("atomic wave: a lost answer is settled by resolve under the SAME operation id and tracked when it was sent", async () => {
  const { port, posted } = scriptedPort([(_a, i) => unknownOf(i), (_a, i) => sentOf(i)]);
  const out = await dispatchWave([A], { atomic: waveDeps(port), legacy: legacyMustNotRun, trace: () => {} });
  expect(posted.map((p) => p.action)).toEqual(["execute", "resolve"]);
  expect(posted[1]!.intent).toEqual(posted[0]!.intent);
  expect(out.result).toMatchObject({ sent: true, delivery: "sent" });
  expect(out.dispatched.map((i) => i.id)).toEqual([A.id]);
});

test("atomic wave: an answer still unknown after resolve is never resent, tracks nothing and keeps the operation to settle later", async () => {
  const { port, posted } = scriptedPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i, "expired")]);
  const out = await dispatchWave([A, B], { atomic: waveDeps(port), legacy: legacyMustNotRun, trace: () => {} });
  expect(posted.map((p) => p.action)).toEqual(["execute", "resolve"]);
  expect(out.result).toMatchObject({ sent: false, delivery: "unknown", reason: "unconfirmed" });
  expect(out.result.unconfirmed?.map((m) => m.id)).toEqual([A.id, B.id]);
  expect(out.dispatched).toEqual([]);
  expect(out.pending?.intent.operation_id).toBe(posted[0]!.intent.operation_id);
  expect(out.pending?.members.map((m) => m.id)).toEqual([A.id, B.id]);
});

test("atomic wave: unknown that resolve turns into a refusal is not treated as sent and starts no new operation", async () => {
  const { port, posted } = scriptedPort([(_a, i) => unknownOf(i), (_a, i) => notSentOf(i, "cancelled-before-execution")]);
  const out = await dispatchWave([A], { atomic: waveDeps(port), legacy: legacyMustNotRun, trace: () => {} });
  expect(posted).toHaveLength(2);
  expect(out.result).toMatchObject({ sent: false, delivery: "not-sent", reason: "cancelled-before-execution" });
  expect(out.pending).toBeNull();
});

test("atomic wave: a member without a revision or a state tag fails loudly before any request", async () => {
  const { port, posted } = scriptedPort([]);
  const bare = item({ id: "cccccccc-0000-0000-0000-00000000000c", title: "Bare" });
  await expect(dispatchWave([bare], { atomic: waveDeps(port), legacy: legacyMustNotRun, trace: () => {} })).rejects.toThrow(
    "carries no revision or state tag"
  );
  expect(posted).toHaveLength(0);
});

test("atomic wave: more members than the broker accepts fails before any request", async () => {
  const { port, posted } = scriptedPort([]);
  const many = Array.from({ length: CAPABILITY.max_members + 1 }, (_, n) => tokened({ id: `dddddddd-0000-0000-0000-${String(n).padStart(12, "0")}` }));
  await expect(dispatchWave(many, { atomic: waveDeps(port), legacy: legacyMustNotRun, trace: () => {} })).rejects.toThrow("exceed the 50");
  expect(posted).toHaveLength(0);
});

test("a broker without the capability keeps the previous announce-then-write order and traces it", async () => {
  const order: string[] = [];
  const out = await dispatchWave([A, B], {
    atomic: null,
    legacy: {
      announce: async () => {
        order.push("announce");
        return 1;
      },
      upsert: async () => {
        order.push("upsert");
      },
      warn: () => {}
    },
    trace: (line) => order.push(`trace: ${line}`)
  });
  expect(order[0]).toContain("trace: broker serves no atomic dispatch");
  expect(order.slice(1)).toEqual(["announce", "upsert", "upsert"]);
  expect(out.result).toMatchObject({ sent: true, count: 2 });
  expect(out.result.delivery).toBeUndefined();
});

test("atomicOperationId puts the deadline inside the broker's maximum and keeps the uuid", () => {
  expect(atomicOperationId(1_000, "uuid-1", CAPABILITY)).toBe("301000:uuid-1");
  expect(atomicOperationId(1_000, "uuid-1", { ...CAPABILITY, max_operation_ms: 60_000 })).toBe("56000:uuid-1");
});

test("settleUnconfirmed: resolve answers decide, and only the operator gives up on an answer that cannot come back", async () => {
  const intent: AtomicDispatchIntent = {
    broker_id: BROKER_ID,
    operation_id: "1000:op-1",
    project_key: "k",
    group_id: "group-1",
    mode: "wave",
    target_kind: "lead",
    to_peer_id: "lead-1",
    members: [A, B].map((i) => ({ id: i.id, expected_content_rev: 3, expected_dispatch_state_tag: TAG }))
  };
  const pending = { intent, members: [{ id: A.id, title: "Card A", kind: "feature" }, { id: B.id, title: "Card B", kind: "feature" }] };
  const answer = (a: AtomicDispatchDelivery): AtomicPort => ({ ...scriptedPort([]).port, post: async () => a });
  const op = intent.operation_id;
  const sent: AtomicDispatchDelivery = {
    delivery: "sent",
    operation_id: op,
    message_id: 1,
    cards: pending.members.map((m) => ({ id: m.id, title: m.title, kind: "feature" as const }))
  };
  expect(await settleUnconfirmed(pending, answer(sent), false)).toEqual({ state: "sent", members: pending.members });
  const partial: AtomicDispatchDelivery = { ...sent, cards: sent.cards.slice(0, 1) };
  expect(await settleUnconfirmed(pending, answer(partial), false)).toEqual({ state: "unknown" });
  expect(await settleUnconfirmed(pending, answer({ delivery: "not-sent", operation_id: op, reason: "cancelled-before-execution", card_ids: [] }), false)).toEqual({ state: "not-sent", members: [] });
  const expired: AtomicDispatchDelivery = { delivery: "unknown", operation_id: op, reason: "expired" };
  expect(await settleUnconfirmed(pending, answer(expired), false)).toEqual({ state: "unknown" });
  expect(await settleUnconfirmed(pending, answer(expired), true)).toEqual({ state: "abandoned", members: [] });
  const mismatch: AtomicDispatchDelivery = { delivery: "unknown", operation_id: op, reason: "broker-mismatch" };
  expect(await settleUnconfirmed(pending, answer(mismatch), true)).toEqual({ state: "abandoned", members: [] });
  const lost: AtomicDispatchDelivery = { delivery: "unknown", operation_id: op, reason: "transport" };
  expect(await settleUnconfirmed(pending, answer(lost), true)).toEqual({ state: "unknown" });
  expect(await settleUnconfirmed(pending, null, false)).toEqual({ state: "unknown" });
  expect(await settleUnconfirmed(pending, null, true)).toEqual({ state: "abandoned", members: [] });
});

function assignDeps(port: AtomicPort | null, reads: (RoadmapItem | null)[]): AssignDeps & { calls: string[] } {
  const calls: string[] = [];
  let read = 0;
  return {
    local: true,
    atomic: port,
    read: async () => reads[Math.min(read++, reads.length - 1)] ?? null,
    announce: async () => {
      calls.push("announce");
      return 1;
    },
    write: async () => {
      calls.push("write");
      return { written: true, item: A };
    },
    journal: (l) => calls.push(`journal: ${l}`),
    warn: (l) => calls.push(`warn: ${l}`),
    traceError: () => {},
    reportError: (m) => calls.push(`error: ${m}`),
    calls
  };
}

test("atomic assign: one execute to the chosen peer, no announce and no separate write", async () => {
  const { port, posted } = scriptedPort([(_a, i) => sentOf(i)]);
  const deps = assignDeps(port, [A]);
  expect(await runAssign(A.id, " worker-9 ", deps)).toEqual({ sent: true, delivery: "sent" });
  expect(posted[0]!.intent).toMatchObject({ mode: "assign", target_kind: "assignee", to_peer_id: "worker-9", members: [{ id: A.id }] });
  expect(deps.calls).toEqual(['journal: item "Card A" assigned to "worker-9"']);
});

test("atomic assign: card-changed re-reads once and retries under a new operation id", async () => {
  const fresh = tokened({ id: A.id, title: "Card A", content_rev: 8 });
  const { port, posted } = scriptedPort([(_a, i) => notSentOf(i, "card-changed", [A.id]), (_a, i) => sentOf(i)]);
  expect(await runAssign(A.id, "worker-9", assignDeps(port, [A, fresh]))).toEqual({ sent: true, delivery: "sent" });
  expect(posted[1]!.intent.operation_id).not.toBe(posted[0]!.intent.operation_id);
  expect(posted[1]!.intent.members[0]!.expected_content_rev).toBe(8);
});

test("atomic assign: a card that vanished before the retry, a refusal and an unknown answer all report sent:false", async () => {
  const gone = scriptedPort([(_a, i) => notSentOf(i, "card-changed", [A.id])]);
  expect(await runAssign(A.id, "worker-9", assignDeps(gone.port, [A, null]))).toEqual({ sent: false, delivery: "not-sent", reason: "card-changed" });
  const refused = scriptedPort([(_a, i) => notSentOf(i, "no-target")]);
  expect(await runAssign(A.id, "ghost-1", assignDeps(refused.port, [A]))).toEqual({ sent: false, delivery: "not-sent", reason: "no-target" });
  const lost = scriptedPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  const deps = assignDeps(lost.port, [A]);
  expect(await runAssign(A.id, "worker-9", deps)).toEqual({ sent: false, delivery: "unknown", reason: "unconfirmed" });
  expect(lost.posted.map((p) => p.action)).toEqual(["execute", "resolve"]);
  expect(deps.calls.join("\n")).toContain("unconfirmed after resolve");
});

test("assign without the capability keeps the previous order", async () => {
  const deps = assignDeps(null, [A]);
  expect(await runAssign(A.id, "worker-9", deps)).toEqual({ sent: true });
  expect(deps.calls.slice(0, 2)).toEqual(["announce", "write"]);
});

test("a dispatch request outcome names a refusal and an unconfirmed delivery instead of 'nothing eligible'", () => {
  const notSent = composeDispatchOutcome({ sent: false, delivery: "not-sent", reason: "queue-changed", notSent: [{ id: A.id, title: "Card A", kind: "feature" }] });
  expect(notSent.cards).toEqual([]);
  expect(notSent.note).toContain("not sent (queue-changed)");
  expect(notSent.note).toContain('"Card A"');
  expect(notSent.note).not.toContain("nothing eligible");
  const unknown = composeDispatchOutcome({ sent: false, delivery: "unknown", reason: "unconfirmed", unconfirmed: [{ id: A.id, title: "Card A", kind: "feature" }] });
  expect(unknown.cards).toEqual([]);
  expect(unknown.note).toContain("NOT confirmed");
  expect(unknown.note).toContain('"Card A"');
  const subset = composeDispatchOutcome({
    sent: true,
    delivery: "sent",
    dispatched: [{ id: A.id, title: "Card A", kind: "feature" }],
    notSent: [{ id: B.id, title: "Card B", kind: "feature" }]
  });
  expect(subset.cards.map((c) => c.id)).toEqual([A.id]);
  expect(subset.note).toContain('"Card B" not sent');
});

test("a refused wave whose head also executed a directive says the directive ran instead of 'nothing was announced'", () => {
  const out = composeDispatchOutcome({
    sent: false,
    delivery: "not-sent",
    reason: "queue-changed",
    notSent: [{ id: A.id, title: "Card A", kind: "feature" }],
    directives: [{ id: "d1", title: "Clear", injected: [{ peerId: "worker-9" }], unreached: [] } as never]
  });
  expect(out.cards.map((c) => c.kind)).toEqual(["directive"]);
  expect(out.note).toContain("not sent (queue-changed)");
  expect(out.note).toContain("1 directive card executed by the Deck");
  expect(out.note).not.toContain("nothing was announced");
});

test("an unconfirmed wave whose head also executed a directive still says the directive ran", () => {
  const out = composeDispatchOutcome({
    sent: false,
    delivery: "unknown",
    reason: "unconfirmed",
    unconfirmed: [{ id: A.id, title: "Card A", kind: "feature" }],
    directives: [{ id: "d1", title: "Clear", injected: [{ peerId: "worker-9" }], unreached: [] } as never]
  });
  expect(out.note).toContain("NOT confirmed");
  expect(out.note).toContain("1 directive card executed by the Deck");
});

async function unknownWave(): Promise<{ pending: NonNullable<Awaited<ReturnType<typeof dispatchWave>>["pending"]>; operationId: string }> {
  const first = scriptedPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  const out = await dispatchWave([A], { atomic: waveDeps(first.port), legacy: legacyMustNotRun, trace: () => {} });
  return { pending: out.pending!, operationId: first.posted[0]!.intent.operation_id };
}

test("while a delivery is unconfirmed the next dispatch only resolves it under the same operation id and never executes again", async () => {
  const { pending, operationId } = await unknownWave();
  const gate = createUnconfirmedGate(() => {});
  gate.remember(pending);
  const next = scriptedPort([(_a, i) => unknownOf(i)]);
  const early = await gate.beforeDispatch(next.port, false, () => {});
  expect(early).toMatchObject({ sent: false, delivery: "unknown", reason: "unconfirmed", unconfirmed: [{ id: A.id }] });
  expect(next.posted.map((p) => p.action)).toEqual(["resolve"]);
  expect(next.posted[0]!.intent.operation_id).toBe(operationId);
  const again = scriptedPort([(_a, i) => unknownOf(i)]);
  expect(await gate.beforeDispatch(again.port, false, () => {})).toMatchObject({ delivery: "unknown" });
});

test("an unconfirmed delivery that resolve says was sent is tracked once, reported as sent, and the gate opens", async () => {
  const { pending } = await unknownWave();
  const journal: string[] = [];
  const gate = createUnconfirmedGate((l) => journal.push(l));
  gate.remember(pending);
  const tracked: string[] = [];
  const next = scriptedPort([(_a, i) => sentOf(i)]);
  const early = await gate.beforeDispatch(next.port, false, (members) => tracked.push(...members.map((m) => m.id)));
  expect(early).toMatchObject({ sent: true, delivery: "sent", dispatched: [{ id: A.id }] });
  expect(tracked).toEqual([A.id]);
  expect(journal.join("\n")).toContain("1 item(s) were sent");
  const after = scriptedPort([]);
  expect(await gate.beforeDispatch(after.port, false, () => {})).toBeNull();
  expect(after.posted).toHaveLength(0);
});

test("an unconfirmed delivery that resolve says was not sent lets the dispatch go on and tracks nothing", async () => {
  const { pending } = await unknownWave();
  const gate = createUnconfirmedGate(() => {});
  gate.remember(pending);
  const tracked: string[] = [];
  const next = scriptedPort([(_a, i) => notSentOf(i, "cancelled-before-execution")]);
  expect(await gate.beforeDispatch(next.port, false, (m) => tracked.push(...m.map((x) => x.id)))).toBeNull();
  expect(tracked).toEqual([]);
});

test("only the operator's own dispatch gives up on an answer that can never come back", async () => {
  const { pending } = await unknownWave();
  const expired: Answer = (_a, i) => unknownOf(i, "expired");
  const auto = createUnconfirmedGate(() => {});
  auto.remember(pending);
  expect(await auto.beforeDispatch(scriptedPort([expired]).port, false, () => {})).toMatchObject({ delivery: "unknown" });
  const manual = createUnconfirmedGate(() => {});
  manual.remember(pending);
  expect(await manual.beforeDispatch(scriptedPort([expired]).port, true, () => {})).toBeNull();
});

test("remembering nothing keeps the unconfirmed delivery already held", async () => {
  const { pending } = await unknownWave();
  const gate = createUnconfirmedGate(() => {});
  gate.remember(pending);
  gate.remember(null);
  expect(await gate.beforeDispatch(scriptedPort([(_a, i) => unknownOf(i)]).port, false, () => {})).toMatchObject({ delivery: "unknown" });
});

const refusedAnswer = (status: number) => (): never => {
  throw new RoadmapRequestError(`refused ${status}`, status, "/roadmap/dispatch-atomic");
};
const redirected = refusedAnswer(307);
const PARKED = "unconfirmed delivery parked: the broker answered a redirect, not asked again until a dispatch by hand";

test.each([false, true])("a first redirected resolve (by hand: %p) parks the delivery, said once, and no later tick posts it", async (manual) => {
  const { pending } = await unknownWave();
  const journal: string[] = [];
  const gate = createUnconfirmedGate((l) => journal.push(l));
  gate.remember({ ...pending, label: "lot L: " });
  const first = scriptedPort([redirected]);
  const held = { sent: false, delivery: "unknown", reason: "unconfirmed", unconfirmed: [{ id: A.id }] };
  expect(await gate.beforeDispatch(first.port, manual, () => {})).toMatchObject(held);
  const idle = scriptedPort([]);
  expect(await gate.beforeDispatch(idle.port, false, () => {})).toMatchObject(held);
  expect(await gate.beforeDispatch(idle.port, false, () => {})).toMatchObject(held);
  expect([first.posted.length, idle.posted.length]).toEqual([1, 0]);
  expect(journal).toEqual([`lot L: ${PARKED}`]);
});

async function parkedGate() {
  const { pending, operationId } = await unknownWave();
  const journal: string[] = [];
  const gate = createUnconfirmedGate((l) => journal.push(l));
  gate.remember(pending);
  await gate.beforeDispatch(scriptedPort([redirected]).port, false, () => {});
  journal.length = 0;
  return { gate, journal, operationId };
}

test("a dispatch by hand asks a parked delivery once more under its operation id, and a delivery found sent is tracked", async () => {
  const { gate, operationId } = await parkedGate();
  const next = scriptedPort([(_a, i) => sentOf(i)]);
  const tracked: string[] = [];
  expect(await gate.beforeDispatch(next.port, true, (m) => tracked.push(...m.map((x) => x.id)))).toMatchObject({ sent: true, delivery: "sent" });
  expect(next.posted.map((p) => [p.action, p.intent.operation_id])).toEqual([["resolve", operationId]]);
  expect(tracked).toEqual([A.id]);
});

test("a dispatch by hand gives a parked delivery up when it is redirected again, and says so", async () => {
  const { gate, journal } = await parkedGate();
  expect(await gate.beforeDispatch(scriptedPort([redirected]).port, true, () => {})).toBeNull();
  expect(journal).toEqual(["unconfirmed wave delivery given up by the operator: it may have reached the lead"]);
  expect(await gate.beforeDispatch(scriptedPort([]).port, false, () => {})).toBeNull();
});

test("a parked delivery whose answer is merely lost stays held, and stays parked", async () => {
  const { gate } = await parkedGate();
  expect(await gate.beforeDispatch(scriptedPort([(_a, i) => unknownOf(i)]).port, true, () => {})).toMatchObject({ delivery: "unknown" });
  const idle = scriptedPort([]);
  expect(await gate.beforeDispatch(idle.port, false, () => {})).toMatchObject({ delivery: "unknown" });
  expect(idle.posted).toHaveLength(0);
});

test("a resolve refused with anything but a redirect is thrown on and asked again at the next tick", async () => {
  const { pending } = await unknownWave();
  const gate = createUnconfirmedGate(() => {});
  gate.remember(pending);
  const next = scriptedPort([refusedAnswer(400), refusedAnswer(400)]);
  await expect(gate.beforeDispatch(next.port, false, () => {})).rejects.toThrow("refused 400");
  await expect(gate.beforeDispatch(next.port, false, () => {})).rejects.toThrow("refused 400");
  const lost = scriptedPort([(_a, i) => unknownOf(i), refusedAnswer(400)]);
  await expect(dispatchWave([A], { atomic: waveDeps(lost.port), legacy: legacyMustNotRun, trace: () => {} })).rejects.toThrow("refused 400");
});

test("a resolve redirected right after an unknown execute keeps the delivery, parked, and the next tick posts nothing", async () => {
  const port = scriptedPort([(_a, i) => unknownOf(i), redirected]);
  const h = harness({ readPort: async () => port.port });
  expect(await h.dispatcher.dispatch(false)).toMatchObject({ sent: false, delivery: "unknown", reason: "unconfirmed" });
  expect(await h.dispatcher.dispatch(false)).toMatchObject({ sent: false, delivery: "unknown", reason: "unconfirmed" });
  expect(port.posted.map((p) => p.action)).toEqual(["execute", "resolve"]);
  expect(h.journal).toEqual([PARKED]);
  expect(h.errors).toEqual([]);
});

const PARKED_ASSIGNMENT =
  'unconfirmed assignment of "Card A" parked: the broker answered a redirect, the next assignment of the card asks once more';
const GIVEN_UP_ASSIGNMENT = 'unconfirmed assignment of "Card A" given up by the operator: it may have reached the peer';
const IN_DOUBT = { sent: false, delivery: "unknown", reason: "unconfirmed" } as const;
const DELIVERED = { sent: true, delivery: "sent" } as const;
const lost: Answer = (_a, i) => unknownOf(i);
const found: Answer = (_a, i) => sentOf(i);

function gatedAssign(answers: Answer[]) {
  const { port, posted } = scriptedPort(answers);
  const deps = assignDeps(port, [A]);
  deps.gate = createAssignGate(deps.journal);
  const gesture = () => runAssign(A.id, "worker-9", deps);
  const said = () => deps.calls.splice(0).filter((l) => l.startsWith("journal: ")).map((l) => l.slice("journal: ".length));
  const asked = () => posted.map((p) => p.action);
  return { gesture, said, asked, posted };
}

test("an assignment redirected right after an unknown execute is parked, and given up when the next gesture is redirected too", async () => {
  const h = gatedAssign([lost, redirected, redirected, found, found]);
  expect(await h.gesture()).toEqual(IN_DOUBT);
  expect(h.said()).toEqual([PARKED_ASSIGNMENT]);
  expect(await h.gesture()).toEqual(DELIVERED);
  expect(h.said()).toEqual([GIVEN_UP_ASSIGNMENT, 'item "Card A" assigned to "worker-9"']);
  expect(await h.gesture()).toEqual(DELIVERED);
  expect(h.asked()).toEqual(["execute", "resolve", "resolve", "execute", "execute"]);
  const ids = h.posted.map((p) => p.intent.operation_id);
  expect(ids[2]).toBe(ids[0]!);
  expect(ids.slice(3)).not.toContain(ids[0]!);
});

test("an assignment lost in transport is only parked by the first redirected gesture, and given up by the one after", async () => {
  const h = gatedAssign([lost, lost, redirected, redirected, found]);
  expect(await h.gesture()).toEqual(IN_DOUBT);
  h.said();
  expect(await h.gesture()).toEqual(IN_DOUBT);
  expect(h.said()).toEqual([PARKED_ASSIGNMENT]);
  expect(h.asked()).toEqual(["execute", "resolve", "resolve"]);
  expect(await h.gesture()).toEqual(DELIVERED);
  expect(h.said()[0]).toBe(GIVEN_UP_ASSIGNMENT);
});

test("a parked assignment found sent by the next gesture is settled without a second execute", async () => {
  const h = gatedAssign([lost, redirected, found]);
  await h.gesture();
  expect(await h.gesture()).toEqual(DELIVERED);
  expect(h.asked()).toEqual(["execute", "resolve", "resolve"]);
});

test("of two gestures in flight on one assignment, neither gives up what the other has just parked", async () => {
  const h = gatedAssign([lost, lost, redirected, redirected]);
  await h.gesture();
  h.said();
  expect(await Promise.all([h.gesture(), h.gesture()])).toEqual([IN_DOUBT, IN_DOUBT]);
  expect(h.said()).toEqual([PARKED_ASSIGNMENT]);
  expect(h.asked()).toEqual(["execute", "resolve", "resolve", "resolve"]);
});

test("the line parking an assignment of a lot is headed by the lot", async () => {
  const { pending } = await unknownWave();
  const journal: string[] = [];
  const gate = createAssignGate((l) => journal.push(l));
  gate.remember(A.id, { ...pending, label: "lot L: " });
  await gate.beforeAssign(A.id, scriptedPort([redirected]).port, "worker-9", true);
  expect(journal).toEqual([`lot L: ${PARKED_ASSIGNMENT}`]);
});

function healthOf(body: unknown, status = 200): typeof fetch {
  return (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as unknown as typeof fetch;
}

const GOOD_CAPABILITY = { version: 1 as const, broker_id: BROKER_ID, max_operation_ms: 600_000, max_members: 50, registry_capacity: 2000 };
const EP = { url: "http://127.0.0.1:1", token: null };

test("the capability is absent only when /health says nothing about it", async () => {
  expect(await fetchAtomicDispatchCapability(EP, healthOf({ status: "ok" }))).toBeNull();
  expect(await fetchAtomicDispatchCapability(EP, healthOf({ status: "ok", atomic_dispatch: GOOD_CAPABILITY }))).toStrictEqual(GOOD_CAPABILITY);
});

test("the capability keeps the lot support the broker announces", async () => {
  const health = healthOf({ status: "ok", atomic_dispatch: { ...GOOD_CAPABILITY, lots: 1 } });
  expect(await fetchAtomicDispatchCapability(EP, health)).toStrictEqual({ ...GOOD_CAPABILITY, lots: 1 });
});

test.each<[string, unknown]>([
  ["null", { atomic_dispatch: null }],
  ["a bare version", { atomic_dispatch: { version: 1 } }],
  ["an unknown version", { atomic_dispatch: { ...GOOD_CAPABILITY, version: 2 } }],
  ["a lifetime no longer than the margin", { atomic_dispatch: { ...GOOD_CAPABILITY, max_operation_ms: 5_000 } }],
  ["a malformed broker id", { atomic_dispatch: { ...GOOD_CAPABILITY, broker_id: "x" } }],
  ["a non-positive limit", { atomic_dispatch: { ...GOOD_CAPABILITY, max_members: 0 } }],
  ["an unknown lot support", { atomic_dispatch: { ...GOOD_CAPABILITY, lots: 2 } }],
  ["a string", { atomic_dispatch: "yes" }]
])("a present but unusable capability (%s) rejects instead of selecting the previous order", async (_name, health) => {
  await expect(fetchAtomicDispatchCapability(EP, healthOf(health))).rejects.toThrow("cannot use");
});

test("an unreadable or failing /health rejects too", async () => {
  await expect(fetchAtomicDispatchCapability(EP, healthOf("not json"))).rejects.toThrow();
  await expect(fetchAtomicDispatchCapability(EP, healthOf({}, 503))).rejects.toThrow("503");
  await expect(fetchAtomicDispatchCapability(EP, healthOf("null"))).rejects.toThrow("not an object");
});

type HarnessOver = Partial<Omit<DispatcherDeps, "openRun">> & {
  readPort?: () => Promise<AtomicPort | null>;
  openRun?: DispatcherDeps["openRun"];
};

function harness(over: HarnessOver = {}, queue: RoadmapItem[] = [A, B]) {
  const calls: string[] = [];
  const tracked: string[] = [];
  const errors: string[] = [];
  const journal: string[] = [];
  const { readPort, openRun, ...rest } = over;
  const deps: DispatcherDeps = {
    openRun:
      openRun ??
      (async () => {
        calls.push("readPort");
        const port = readPort ? await readPort() : null;
        return {
          port,
          list: async () => {
            calls.push("list");
            return queue;
          },
          state: noLotState,
          lotName: noLotState,
          directives: {
            markDone: async () => {
              calls.push("markDone");
              return undefined;
            },
            execute: async (d) => {
              calls.push("execute-directive");
              return { id: d.id, title: d.title, directive: "clear", injected: [], unreached: [] };
            },
            journal: () => {},
            reportError: () => {},
            noteUnresolved: async () => {}
          },
          legacy: {
            announce: async () => {
              calls.push("announce");
              return 1;
            },
            upsert: async () => {
              calls.push("upsert");
            },
            warn: () => {}
          }
        };
      }),
    target: () => ({ peerId: "lead-1", kind: "lead" }),
    track: (_lotId, members) => tracked.push(...members.map((m) => m.id)),
    journal: (l) => journal.push(l),
    warn: () => {},
    trace: () => calls.push("trace"),
    reportError: (m) => errors.push(m),
    traceError: () => {},
    ...rest
  };
  return { dispatcher: createDispatcher(deps), calls, tracked, errors, journal };
}

const portQueue = (...ports: AtomicPort[]) => async (): Promise<AtomicPort | null> => ports.shift() ?? null;

test("dispatch: a capability that cannot be read sends nothing in either order and says so", async () => {
  const h = harness({
    readPort: async () => {
      throw new Error("health down");
    }
  });
  expect(await h.dispatcher.dispatch(true)).toEqual({ sent: false, reason: "error" });
  expect(h.calls).toEqual(["readPort"]);
  expect(h.errors).toEqual(["dispatch failed"]);
});

test("dispatch: no capability at all keeps the previous order, after a trace", async () => {
  const h = harness();
  const result = await h.dispatcher.dispatch(false);
  expect(h.calls).toEqual(["readPort", "list", "trace", "announce", "upsert", "upsert"]);
  expect(result).toMatchObject({ sent: true, count: 2 });
  expect(h.tracked).toEqual([A.id, B.id]);
});

test("dispatch: the capability is read before anything is listed or sent, and only confirmed members are tracked", async () => {
  const { port } = scriptedPort([(_a, i) => sentOf(i)]);
  const h = harness({ readPort: async () => port });
  const result = await h.dispatcher.dispatch(false);
  expect(h.calls).toEqual(["readPort", "list"]);
  expect(result).toMatchObject({ sent: true, delivery: "sent", dispatched: [{ id: A.id }, { id: B.id }] });
  expect(h.tracked).toEqual([A.id, B.id]);
});

test("dispatch: a refusal tracks nothing", async () => {
  const { port } = scriptedPort([(_a, i) => notSentOf(i, "ineligible", [A.id])]);
  const h = harness({ readPort: async () => port });
  const result = await h.dispatcher.dispatch(false);
  expect(result).toMatchObject({ sent: false, delivery: "not-sent", reason: "ineligible" });
  expect(result.dispatched).toBeUndefined();
  expect(h.tracked).toEqual([]);
});

test("dispatch: directive cards run before the wave and are reported with it", async () => {
  const directive = tokened({ id: "cccccccc-0000-0000-0000-00000000000c", title: "Dir", kind: "directive", directive: "clear" });
  const { port } = scriptedPort([(_a, i) => sentOf(i)]);
  const h = harness({ readPort: async () => port }, [A, directive]);
  const result = await h.dispatcher.dispatch(false);
  expect(h.calls).toEqual(["readPort", "list", "markDone", "execute-directive"]);
  expect(result.directives?.map((d) => d.id)).toEqual([directive.id]);
  expect(result.dispatched?.map((m) => m.id)).toEqual([A.id]);
});

test("dispatch: a delivery left unknown is remembered, and the next call only resolves it under the same operation id before any read", async () => {
  const first = scriptedPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  const second = scriptedPort([(_a, i) => unknownOf(i)]);
  const h = harness({ readPort: portQueue(first.port, second.port) });
  expect(await h.dispatcher.dispatch(false)).toMatchObject({ sent: false, delivery: "unknown", reason: "unconfirmed" });
  expect(h.calls.filter((c) => c === "list")).toHaveLength(1);
  expect(await h.dispatcher.dispatch(false)).toMatchObject({ sent: false, delivery: "unknown", unconfirmed: [{ id: A.id }, { id: B.id }] });
  expect(second.posted.map((p) => p.action)).toEqual(["resolve"]);
  expect(second.posted[0]!.intent.operation_id).toBe(first.posted[0]!.intent.operation_id);
  expect(h.calls.filter((c) => c === "list")).toHaveLength(1);
  expect(h.tracked).toEqual([]);
});

test("dispatch: a remembered delivery that resolve confirms is tracked, reported, and sends nothing new", async () => {
  const first = scriptedPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  const second = scriptedPort([(_a, i) => sentOf(i)]);
  const h = harness({ readPort: portQueue(first.port, second.port) });
  await h.dispatcher.dispatch(false);
  const result = await h.dispatcher.dispatch(false);
  expect(result).toMatchObject({ sent: true, delivery: "sent", dispatched: [{ id: A.id }, { id: B.id }] });
  expect(h.tracked).toEqual([A.id, B.id]);
  expect(second.posted.map((p) => p.action)).toEqual(["resolve"]);
  expect(h.calls.filter((c) => c === "list")).toHaveLength(1);
});

test("dispatch: only the operator's own dispatch gives up on a delivery whose answer cannot come back", async () => {
  const first = scriptedPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  const auto = scriptedPort([(_a, i) => unknownOf(i, "expired")]);
  const manual = scriptedPort([(_a, i) => unknownOf(i, "expired"), (_a, i) => sentOf(i)]);
  const h = harness({ readPort: portQueue(first.port, auto.port, manual.port) });
  await h.dispatcher.dispatch(false);
  expect(await h.dispatcher.dispatch(false)).toMatchObject({ delivery: "unknown" });
  expect(h.calls.filter((c) => c === "list")).toHaveLength(1);
  const result = await h.dispatcher.dispatch(true);
  expect(result).toMatchObject({ sent: true, delivery: "sent" });
  expect(manual.posted.map((p) => p.action)).toEqual(["resolve", "execute"]);
  expect(h.journal.join("\n")).toContain("given up by the operator");
});

test("dispatch: overlapping calls share one run", async () => {
  const { port, posted } = scriptedPort([(_a, i) => sentOf(i)]);
  const h = harness({ readPort: async () => port });
  const one = h.dispatcher.dispatch(false);
  const two = h.dispatcher.dispatch(true);
  expect(h.dispatcher.inFlight()).toBe(true);
  expect(await two).toBe(await one);
  expect(posted).toHaveLength(1);
  expect(h.dispatcher.inFlight()).toBe(false);
});

function assignerHarness(readPort: () => Promise<AtomicPort | null>) {
  const calls: string[] = [];
  const order: string[] = [];
  const journal: string[] = [];
  const errors: string[] = [];
  const assign = createAssigner({
    openRun: async () => ({
      port: await readPort(),
      state: noLotState,
      lotName: noLotState,
      read: async (id) => [A, B].find((i) => i.id === id) ?? null,
      announce: async () => {
        calls.push("announce");
        order.push("announce");
        return 1;
      },
      write: async () => {
        calls.push("write");
        order.push("write");
        return { written: true, item: A };
      }
    }),
    journal: (l) => {
      journal.push(l);
      order.push(`journal: ${l}`);
    },
    warn: () => {},
    traceError: () => {},
    reportError: (m) => errors.push(m),
    trace: () => calls.push("trace")
  });
  return { assign, calls, order, journal, errors };
}

test("assign: a capability that cannot be read sends nothing in either order", async () => {
  const h = assignerHarness(async () => {
    throw new Error("health down");
  });
  expect(await h.assign(A.id, "worker-9", true)).toEqual({ sent: false, reason: "error" });
  expect(h.calls).toEqual([]);
  expect(h.errors).toHaveLength(1);
});

test("assign: no capability keeps the previous order, after a trace", async () => {
  const h = assignerHarness(async () => null);
  expect(await h.assign(A.id, "worker-9", true)).toEqual({ sent: true });
  expect(h.calls).toEqual(["trace", "announce", "write"]);
});

test("assign: an assignment left unknown is resolved under the same operation id before any new one, and never re-executed", async () => {
  const first = scriptedPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  const again = scriptedPort([(_a, i) => unknownOf(i)]);
  const settled = scriptedPort([(_a, i) => sentOf(i)]);
  const fresh = scriptedPort([(_a, i) => sentOf(i)]);
  const h = assignerHarness(portQueue(first.port, again.port, settled.port, fresh.port));
  expect(await h.assign(A.id, "worker-9", true)).toEqual({ sent: false, delivery: "unknown", reason: "unconfirmed" });
  expect(await h.assign(A.id, "worker-9", true)).toEqual({ sent: false, delivery: "unknown", reason: "unconfirmed" });
  expect(again.posted.map((p) => p.action)).toEqual(["resolve"]);
  expect(again.posted[0]!.intent.operation_id).toBe(first.posted[0]!.intent.operation_id);
  expect(await h.assign(A.id, "worker-9", true)).toEqual({ sent: true, delivery: "sent" });
  expect(settled.posted.map((p) => p.action)).toEqual(["resolve"]);
  expect(await h.assign(A.id, "worker-9", true)).toEqual({ sent: true, delivery: "sent" });
  expect(fresh.posted.map((p) => p.action)).toEqual(["execute"]);
  expect(fresh.posted[0]!.intent.operation_id).not.toBe(first.posted[0]!.intent.operation_id);
});

test("assign: a click for another peer that only settles an earlier assignment as sent names the earlier peer and sends nothing", async () => {
  const first = scriptedPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  const settled = scriptedPort([(_a, i) => sentOf(i)]);
  const h = assignerHarness(portQueue(first.port, settled.port));
  await h.assign(A.id, "worker-9", true);
  expect(await h.assign(A.id, " worker-7 ", true)).toEqual({
    sent: false,
    delivery: "not-sent",
    reason: "earlier-assignment-sent",
    earlierTo: "worker-9"
  });
  expect(settled.posted.map((p) => [p.action, p.intent.to_peer_id])).toEqual([["resolve", "worker-9"]]);
  expect(h.calls).not.toContain("announce");
});

test("assign: a click for the same peer written with surrounding spaces is the same peer when an earlier assignment settles as sent", async () => {
  const first = scriptedPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  const settled = scriptedPort([(_a, i) => sentOf(i)]);
  const h = assignerHarness(portQueue(first.port, settled.port));
  await h.assign(A.id, "worker-9", true);
  expect(await h.assign(A.id, " worker-9 ", true)).toEqual({ sent: true, delivery: "sent" });
});

test("assign: an unknown assignment of one card does not hold another card", async () => {
  const first = scriptedPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  const other = scriptedPort([(_a, i) => sentOf(i)]);
  const h = assignerHarness(portQueue(first.port, other.port));
  await h.assign(A.id, "worker-9", true);
  expect(await h.assign(B.id, "worker-9", true)).toEqual({ sent: true, delivery: "sent" });
  expect(other.posted.map((p) => p.action)).toEqual(["execute"]);
});

test("assign: the operator's next click gives up on an answer that cannot come back, and says so", async () => {
  const first = scriptedPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  const next = scriptedPort([(_a, i) => unknownOf(i, "expired"), (_a, i) => sentOf(i)]);
  const h = assignerHarness(portQueue(first.port, next.port));
  await h.assign(A.id, "worker-9", true);
  expect(await h.assign(A.id, "worker-9", true)).toEqual({ sent: true, delivery: "sent" });
  expect(next.posted.map((p) => p.action)).toEqual(["resolve", "execute"]);
  expect(h.journal.join("\n")).toContain('unconfirmed assignment of "Card A" given up by the operator');
});

test("the dispatch request poll reports a failure once, again only after a good tick, and never swallows it", async () => {
  const reported: string[] = [];
  const outcomes: (Error | null)[] = [new Error("broker down"), new Error("broker down"), null, new Error("broker down"), new Error("other")];
  const poll = createDispatchRequestPoller({
    run: async () => {
      const next = outcomes.shift();
      if (next) throw next;
    },
    reportFailure: (e) => reported.push((e as Error).message)
  });
  for (let n = 0; n < 5; n++) await poll();
  expect(reported).toEqual(["broker down", "broker down", "other"]);
});

test("assign: an assignment left unknown is given up in the journal, before any announce, when the capability is gone at the next click", async () => {
  const first = scriptedPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  const h = assignerHarness(portQueue(first.port));
  expect(await h.assign(A.id, "worker-9", true)).toEqual({ sent: false, delivery: "unknown", reason: "unconfirmed" });
  expect(await h.assign(A.id, "worker-9", true)).toEqual({ sent: true });
  const gaveUp = h.order.findIndex((l) => l.includes('unconfirmed assignment of "Card A" given up by the operator'));
  expect(gaveUp).toBeGreaterThanOrEqual(0);
  expect(gaveUp).toBeLessThan(h.order.indexOf("announce"));
});

test("assign: while an assignment is unconfirmed the card is not read again before it is settled", async () => {
  const ports = [scriptedPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]).port, scriptedPort([(_a, i) => unknownOf(i)]).port];
  const reads: string[] = [];
  const assign = createAssigner({
    openRun: async () => ({
      port: ports.shift() ?? null,
      read: async (id) => {
        reads.push(id);
        return A;
      },
      announce: async () => 1,
      write: async () => ({ written: true, item: A }),
      state: noLotState,
      lotName: noLotState
    }),
    journal: () => {},
    warn: () => {},
    traceError: () => {},
    reportError: () => {},
    trace: () => {}
  });
  await assign(A.id, "worker-9", true);
  expect(reads).toEqual([A.id]);
  expect(await assign(A.id, "worker-9", true)).toMatchObject({ delivery: "unknown" });
  expect(reads).toEqual([A.id]);
});

test("dispatch: one run opens one context, and the first list, the reread and the directives all come from it", async () => {
  const used: string[] = [];
  let opens = 0;
  const { port } = scriptedPort([(_a, i) => notSentOf(i, "card-changed", [A.id]), (_a, i) => sentOf(i)]);
  const directive = tokened({ id: "cccccccc-0000-0000-0000-00000000000c", title: "Dir", kind: "directive", directive: "clear" });
  const h = harness({
    openRun: async () => {
      opens += 1;
      const run = `run-${opens}`;
      return {
        port,
        list: async () => {
          used.push(`${run}:list`);
          return [A, B, directive];
        },
        state: noLotState,
        lotName: noLotState,
        directives: {
          markDone: async () => {
            used.push(`${run}:markDone`);
            return undefined;
          },
          execute: async (d) => ({ id: d.id, title: d.title, directive: "clear", injected: [], unreached: [] }),
          journal: () => {},
          reportError: () => {},
          noteUnresolved: async () => {}
        },
        legacy: legacyMustNotRun
      };
    }
  });
  await h.dispatcher.dispatch(false);
  expect(opens).toBe(1);
  expect(used).toEqual(["run-1:list", "run-1:markDone", "run-1:list"]);
});

test("dispatch: the previous-order effects of a run come from the run that read the capability", async () => {
  const used: string[] = [];
  let opens = 0;
  const h = harness({
    openRun: async () => {
      opens += 1;
      const run = `run-${opens}`;
      return {
        port: null,
        list: async () => [A, B],
        state: noLotState,
        lotName: noLotState,
        directives: { markDone: async () => undefined, execute: async (d) => ({ id: d.id, title: d.title, directive: "clear", injected: [], unreached: [] }), journal: () => {}, reportError: () => {}, noteUnresolved: async () => {} },
        legacy: {
          announce: async () => {
            used.push(`${run}:announce`);
            return 1;
          },
          upsert: async () => {
            used.push(`${run}:upsert`);
          },
          warn: () => {}
        }
      };
    }
  });
  await h.dispatcher.dispatch(false);
  expect(opens).toBe(1);
  expect(used).toEqual(["run-1:announce", "run-1:upsert", "run-1:upsert"]);
});

test("assign: one assignment opens one context, and the read, the retry read, the announce and the write all come from it", async () => {
  const used: string[] = [];
  let opens = 0;
  const { port } = scriptedPort([(_a, i) => notSentOf(i, "card-changed", [A.id]), (_a, i) => sentOf(i)]);
  const assign = createAssigner({
    openRun: async () => {
      opens += 1;
      const run = `run-${opens}`;
      return {
        port,
        read: async (id) => {
          used.push(`${run}:read`);
          return [A, B].find((i) => i.id === id) ?? null;
        },
        announce: async () => {
          used.push(`${run}:announce`);
          return 1;
        },
        write: async () => {
          used.push(`${run}:write`);
          return { written: true, item: A };
        },
        state: noLotState,
        lotName: noLotState
      };
    },
    journal: () => {},
    warn: () => {},
    traceError: () => {},
    reportError: () => {},
    trace: () => {}
  });
  expect(await assign(A.id, "worker-9", true)).toEqual({ sent: true, delivery: "sent" });
  expect(opens).toBe(1);
  expect(used).toEqual(["run-1:read", "run-1:read"]);
  const previous = createAssigner({
    openRun: async () => {
      opens += 1;
      const run = `run-${opens}`;
      return {
        port: null,
        read: async (id) => {
          used.push(`${run}:read`);
          return [A, B].find((i) => i.id === id) ?? null;
        },
        announce: async () => {
          used.push(`${run}:announce`);
          return 1;
        },
        write: async () => {
          used.push(`${run}:write`);
          return { written: true, item: A };
        },
        state: noLotState,
        lotName: noLotState
      };
    },
    journal: () => {},
    warn: () => {},
    traceError: () => {},
    reportError: () => {},
    trace: () => {}
  });
  await previous(B.id, "worker-9", true);
  expect(used.slice(2)).toEqual(["run-2:read", "run-2:announce", "run-2:write"]);
});

test("SOURCE SCAN (weak): the dispatcher and the assigner resolve the broker endpoint once each, inside openRun", () => {
  const src = indexSource();
  for (const anchor of ["const dispatcher = createDispatcher({", "const assignRoadmapItem = createAssigner({"]) {
    const at = src.indexOf(anchor);
    if (at < 0) throw new Error(`anchor not found: ${anchor}`);
    const open = at + anchor.length - 1;
    const body = src.slice(open, findMatchingClose(src, open, "{", "}", true));
    expect([anchor, body.split("resolveBrokerEndpoint(").length - 1]).toEqual([anchor, 1]);
  }
});

const LOT = "lot-release";
const RUN = "99999999-aaaa-4bbb-8ccc-000000000001";
const DIRECTIVE_ID = "cccccccc-0000-0000-0000-00000000000c";

/** A port of a broker that takes lot sends, for a window that holds a run. */
function lotPort(answers: Answer[], over: Partial<AtomicPort> = {}) {
  const scripted = scriptedPort(answers);
  return { ...scripted, port: { ...scripted.port, capability: { ...CAPABILITY, lots: 1 as const }, runRef: RUN, ...over } };
}

const rankOf = (card: RoadmapItem, queue: number, content_rev = 8) => ({
  card_id: card.id,
  queue,
  content_rev,
  dispatch_state_tag: "b".repeat(64)
});

const openExecution = (epoch: number) => ({
  epoch,
  state: "running" as const,
  group_id: "group-1",
  controller_peer_id: "lead-1",
  started_at: "2026-11-27T09:00:00.000Z",
  interrupted_at: null,
  interrupted_reason: null,
  own: true
});

const lotState = (over: Partial<RoadmapLotExecutionStateResponse> = {}): RoadmapLotExecutionStateResponse => ({
  lot_id: LOT,
  closed_epoch: 3,
  execution: null,
  open_sends: [],
  queue: [rankOf(NAMED_FIRST, 1), rankOf(NAMED_SECOND, 2)],
  ...over
});

// As the broker lists them: a named lot's rank reads as null.
const NAMED_FIRST = tokened({ id: "dddddddd-0000-0000-0000-00000000000d", title: "Named first", queue: null, lot_id: LOT });
const NAMED_SECOND = tokened({ id: "eeeeeeee-0000-0000-0000-00000000000e", title: "Named second", queue: null, lot_id: LOT });
const NAMED_DIRECTIVE = tokened({ id: DIRECTIVE_ID, title: "Named directive", queue: null, lot_id: LOT, kind: "directive", directive: "clear" });

/** As the Deck journal renders a reported error: its message follows when one is handed over. */
const journalledError = (message: string, error: unknown): string =>
  `error: ${message}${error === undefined ? "" : `: ${(error as Error).message}`}`;

function lotDispatch(
  port: AtomicPort | null | (() => AtomicPort | null),
  state = lotState(),
  cards = [A, NAMED_FIRST, NAMED_SECOND],
  lotName: (lotId: string) => Promise<string | null> = async () => null
) {
  const h = {
    tracked: [] as string[],
    trackedLots: [] as string[],
    journal: [] as string[],
    calls: [] as string[],
    states: [] as string[],
    traced: [] as string[]
  };
  const dispatcher = createDispatcher({
    openRun: async () => ({
      port: typeof port === "function" ? port() : port,
      list: async () => cards.map((c) => ({ ...c })),
      state: async (lotId) => {
        h.states.push(lotId);
        return state;
      },
      lotName,
      directives: {
        markDone: async () => void h.calls.push("markDone"),
        execute: async (d) => {
          h.calls.push("execute-directive");
          return { id: d.id, title: d.title, directive: "clear", injected: [], unreached: [] };
        },
        journal: () => {},
        reportError: () => {},
        noteUnresolved: async () => {}
      },
      legacy: {
        announce: async () => {
          h.calls.push("announce");
          return 1;
        },
        upsert: async () => void h.calls.push("upsert"),
        warn: () => {}
      }
    }),
    target: () => ({ peerId: "lead-1", kind: "lead" }),
    track: (lotId, members) => {
      h.tracked.push(...members.map((m) => m.id));
      h.trackedLots.push(...members.map(() => lotId));
    },
    journal: (l) => h.journal.push(l),
    warn: (l) => h.journal.push(`warn: ${l}`),
    trace: () => {},
    reportError: (m, e) => h.journal.push(journalledError(m, e)),
    traceError: (m, e) => h.traced.push(journalledError(m, e))
  });
  return { dispatcher, ...h };
}

test.each<[string, { runRef: string; groupId: string } | null, string | null]>([
  ["the run published for this group", { runRef: RUN, groupId: "group-1" }, RUN],
  ["a run published for another scope", { runRef: RUN, groupId: "group-2" }, null],
  ["no published run", null, null]
])("brokerAtomicPort signs lot sends with %s", (_name, run, expected) => {
  const port = brokerAtomicPort({ endpoint: EP, capability: CAPABILITY, projectKey: "k", groupId: "group-1", groupSecretHash: null, run });
  expect(port.runRef).toBe(expected);
});

test("a manual dispatch of a lot with no execution starts it on the lot's own head, signing the last closed epoch", async () => {
  const { port, posted } = lotPort([(_a, i) => sentOf(i)]);
  const h = lotDispatch(port);
  const result = await h.dispatcher.dispatch(true, LOT);
  expect(result).toMatchObject({ sent: true, delivery: "sent", dispatched: [{ id: NAMED_FIRST.id }] });
  expect(posted.map((p) => [p.intent.mode, p.intent.target_kind, p.intent.lot])).toEqual([
    ["wave", "lead", { lot_id: LOT, epoch: null, closed_epoch: 3 }]
  ]);
  expect(posted[0]!.intent.members).toEqual([
    { id: NAMED_FIRST.id, expected_content_rev: 8, expected_dispatch_state_tag: "b".repeat(64) }
  ]);
  expect(h.states).toEqual([LOT]);
  expect([h.trackedLots, h.tracked]).toEqual([[LOT], [NAMED_FIRST.id]]);
});

test.each([true, false])("a dispatch of a lot under execution (manual: %p) sends under its open epoch", async (manual) => {
  const { port, posted } = lotPort([(_a, i) => sentOf(i)]);
  const h = lotDispatch(port, lotState({ execution: openExecution(4) }));
  await h.dispatcher.dispatch(manual, LOT);
  expect(posted.map((p) => p.intent.lot)).toEqual([{ lot_id: LOT, epoch: 4 }]);
});

const SUSPENDED = {
  concurrent: ["run-a", "run-b"],
  awaiting: [] as string[],
  digest: "a".repeat(64),
  confirmed: false,
  suspended: true
};

test.each([true, false])(
  "a dispatch of a lot under execution whose branches are suspended (manual: %p) is refused before any send",
  async (manual) => {
    const { port, posted } = lotPort([(_a, i) => sentOf(i)]);
    const h = lotDispatch(port, lotState({ execution: openExecution(4), branches: SUSPENDED }));
    expect(await h.dispatcher.dispatch(manual, LOT)).toEqual({
      sent: false,
      delivery: "not-sent",
      reason: "lot_execution_concurrent"
    });
    expect(posted).toEqual([]);
    expect(h.journal).toEqual([
      `lot "${LOT}" not sent: the lot also ran on another broker and the operator has not confirmed the branch`
    ]);
    expect(h.tracked).toEqual([]);
  }
);

test("a dispatch of a lot under execution whose branches are confirmed sends under its open epoch", async () => {
  const { port, posted } = lotPort([(_a, i) => sentOf(i)]);
  const h = lotDispatch(port, lotState({ execution: openExecution(4), branches: { ...SUSPENDED, confirmed: true, suspended: false } }));
  await h.dispatcher.dispatch(true, LOT);
  expect(posted.map((p) => p.intent.lot)).toEqual([{ lot_id: LOT, epoch: 4 }]);
});

const QUARANTINE_WORDS = "the lot holds one execution under two origins: close it, the work goes on in another lot";

test.each([
  ["a manual send under execution", openExecution(4), true],
  ["an automatic send under execution", openExecution(4), false],
  ["a manual start", null, true],
  ["an automatic start", null, false]
])("%s of a quarantined lot is refused for the quarantine before any post", async (_name, execution, manual) => {
  const { port, posted } = lotPort([]);
  const h = lotDispatch(port, lotState({ execution, branches: { ...SUSPENDED, quarantined: true } }));
  expect(await h.dispatcher.dispatch(manual, LOT)).toEqual({ sent: false, delivery: "not-sent", reason: "lot_quarantined" });
  expect(posted).toEqual([]);
  expect(h.journal).toEqual([`lot "${LOT}" not sent: ${QUARANTINE_WORDS}`]);
});

test("a start beside a suspended branch is left to the broker, which judges it alone", async () => {
  const { port, posted } = lotPort([(_a, i) => notSentOf(i, "lot_execution_concurrent")]);
  const h = lotDispatch(port, lotState({ execution: null, branches: SUSPENDED }));
  expect(await h.dispatcher.dispatch(true, LOT)).toMatchObject({ sent: false, reason: "lot_execution_concurrent" });
  expect(posted.map((p) => p.intent.lot)).toEqual([{ lot_id: LOT, epoch: null, closed_epoch: 3 }]);
});

test("an automatic dispatch never starts a lot", async () => {
  const { port, posted } = lotPort([]);
  const h = lotDispatch(port);
  expect(await h.dispatcher.dispatch(false, LOT)).toEqual({ sent: false, delivery: "not-sent", reason: "lot_execution_not_started" });
  expect(posted).toEqual([]);
  expect(h.journal).toEqual([`lot "${LOT}" not sent: only the operator starts a lot`]);
});

test.each<[string, () => AtomicPort | null, string]>([
  ["no atomic dispatch", () => null, "lot_execution_not_started"],
  ["no lot support", () => lotPort([], { capability: CAPABILITY }).port, "lot_execution_not_started"],
  ["no run for its scope", () => lotPort([], { runRef: null }).port, "lot_execution_unproven"]
])("a lot dispatch with %s sends nothing, not even in the previous order", async (_name, port, reason) => {
  const h = lotDispatch(port);
  expect(await h.dispatcher.dispatch(true, LOT)).toEqual({ sent: false, delivery: "not-sent", reason: reason as never });
  expect(h.calls).toEqual([]);
  expect(h.states).toEqual([]);
});

test("a lot head wave holding a directive is neither sent nor executed, and the journal names it", async () => {
  const { port, posted } = lotPort([]);
  const h = lotDispatch(
    port,
    lotState({ queue: [rankOf(NAMED_FIRST, 1), rankOf(NAMED_DIRECTIVE, 1)] }),
    [NAMED_FIRST, NAMED_DIRECTIVE]
  );
  const result = await h.dispatcher.dispatch(true, LOT);
  expect(result).toMatchObject({ sent: false, delivery: "not-sent", reason: "lot_directive" });
  expect(result.notSent?.map((m) => m.id).sort()).toEqual([DIRECTIVE_ID, NAMED_FIRST.id].sort());
  expect([posted, h.calls]).toEqual([[], []]);
  expect(h.journal.join("\n")).toContain('"Named directive"');
});

test("a lot with nothing queued sends nothing", async () => {
  const h = lotDispatch(lotPort([]).port, lotState({ queue: [] }));
  expect(await h.dispatcher.dispatch(true, LOT)).toEqual({ sent: false, reason: "empty-queue" });
});

test("a lot send refused for a changed card is retried once under the same lot field, on a fresh lot state", async () => {
  const { port, posted } = lotPort([(_a, i) => notSentOf(i, "card-changed", [NAMED_FIRST.id]), (_a, i) => sentOf(i)]);
  const h = lotDispatch(port, lotState({ execution: openExecution(2) }));
  expect(await h.dispatcher.dispatch(true, LOT)).toMatchObject({ sent: true });
  expect(posted.map((p) => p.intent.lot)).toEqual([{ lot_id: LOT, epoch: 2 }, { lot_id: LOT, epoch: 2 }]);
  expect(h.states).toEqual([LOT, LOT]);
});

test("an unconfirmed delivery of one lot holds that lot alone", async () => {
  const unknown = lotPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  const other = lotPort([(_a, i) => sentOf(i)]);
  const again = lotPort([(_a, i) => unknownOf(i)]);
  const ports = [unknown.port, other.port, again.port];
  const h = lotDispatch(() => ports.shift() ?? null);
  expect(await h.dispatcher.dispatch(true, LOT)).toMatchObject({ delivery: "unknown" });
  await h.dispatcher.dispatch(false);
  expect(other.posted.map((p) => [p.action, p.intent.lot])).toEqual([["execute", undefined]]);
  expect(await h.dispatcher.dispatch(true, LOT)).toMatchObject({ delivery: "unknown" });
  expect(again.posted.map((p) => p.action)).toEqual(["resolve"]);
});

test("a lot delivery that resolve confirms is reported and tracked for its lot", async () => {
  const first = lotPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  const second = lotPort([(_a, i) => sentOf(i)]);
  const ports = [first.port, second.port];
  const h = lotDispatch(() => ports.shift() ?? null);
  await h.dispatcher.dispatch(true, LOT);
  expect(await h.dispatcher.dispatch(true, LOT)).toMatchObject({ sent: true, delivery: "sent" });
  expect([h.trackedLots, h.tracked]).toEqual([[LOT], [NAMED_FIRST.id]]);
});

test("each lot has its own run: a lot in flight neither answers nor blocks the default queue", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const named = lotPort([]);
  named.port.post = async (_action, intent) => {
    if (intent.lot) await held;
    return sentOf(intent);
  };
  const h = lotDispatch(named.port);
  const lot = h.dispatcher.dispatch(true, LOT);
  expect([h.dispatcher.inFlight(LOT), h.dispatcher.inFlight()]).toEqual([true, false]);
  const fallback = await reachedWithin(h.dispatcher.dispatch(false), "the default dispatch");
  expect(fallback).toMatchObject({ dispatched: [{ id: A.id }] });
  release();
  expect(await lot).toMatchObject({ dispatched: [{ id: NAMED_FIRST.id }] });
  expect(h.dispatcher.inFlight(LOT)).toBe(false);
  expect([h.trackedLots, h.tracked]).toEqual([
    ["default", LOT],
    [A.id, NAMED_FIRST.id]
  ]);
});

const named = async (): Promise<string> => "Release";
const LOT_TAG = `lot "Release" (${LOT.slice(0, 8)})`;

test("every journal and warning line of a lot dispatch names the lot and its id prefix, the settlement included", async () => {
  const first = lotPort([(_a, i) => sentOf(i)]);
  const lost = lotPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  const settle = lotPort([(_a, i) => sentOf(i)]);
  const ports = [first.port, lost.port, settle.port];
  const h = lotDispatch(() => ports.shift() ?? null, lotState({ execution: openExecution(2) }), [A, NAMED_FIRST, NAMED_SECOND], named);
  await h.dispatcher.dispatch(true, LOT);
  await h.dispatcher.dispatch(true, LOT);
  await h.dispatcher.dispatch(true, LOT);
  expect(h.journal).toEqual([
    `${LOT_TAG}: wave of 1 item(s) sent to the lead "lead-1"`,
    expect.stringContaining(`warn: ${LOT_TAG}: wave delivery to "lead-1" is unconfirmed`),
    `${LOT_TAG}: unconfirmed wave delivery settled: 1 item(s) were sent`
  ]);
});

test("a refused lot dispatch names the lot in its journal line", async () => {
  const h = lotDispatch(lotPort([]).port, lotState(), [NAMED_FIRST], named);
  await h.dispatcher.dispatch(false, LOT);
  expect(h.journal).toEqual([`${LOT_TAG} not sent: only the operator starts a lot`]);
});

test("a lot whose name cannot be read is journalled by its id, and the failure is reported", async () => {
  const h = lotDispatch(lotPort([]).port, lotState(), [NAMED_FIRST], async () => {
    throw new Error("list down");
  });
  await h.dispatcher.dispatch(false, LOT);
  expect(h.journal).toEqual([
    `error: the name of lot "${LOT}" could not be read, detail in the Deck log file`,
    `lot "${LOT}" not sent: only the operator starts a lot`
  ]);
  expect(h.traced).toEqual([`error: the name of lot "${LOT}" could not be read: list down`]);
});

const BROKER_TEXT = "broker refusal text";

test("a failed lot dispatch journals a constant line, and the broker's text goes to the file sink alone", async () => {
  const { port } = lotPort([]);
  const h = lotDispatch(port, lotState(), [NAMED_FIRST], named);
  port.post = async () => {
    throw new Error(BROKER_TEXT);
  };
  expect(await h.dispatcher.dispatch(true, LOT)).toEqual({ sent: false, reason: "error" });
  expect(h.journal).toEqual([`error: dispatch of ${LOT_TAG} failed, detail in the Deck log file`]);
  expect(h.traced).toEqual([`error: dispatch of ${LOT_TAG} failed: ${BROKER_TEXT}`]);
});

const BREAKS = String.fromCharCode(13, 10, 27, 0x2028);
const HOSTILE_NAME = `Re${BREAKS}lease`;
const hostile = async (): Promise<string> => HOSTILE_NAME;
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;

test("no lot journal line holds a control character from the lot's name: refusal, wave, warning and settlement", async () => {
  const refused = lotDispatch(lotPort([]).port, lotState(), [NAMED_FIRST], hostile);
  await refused.dispatcher.dispatch(false, LOT);
  const sent = lotPort([(_a, i) => sentOf(i)]);
  const lost = lotPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  const settle = lotPort([(_a, i) => sentOf(i)]);
  const ports = [sent.port, lost.port, settle.port];
  const h = lotDispatch(() => ports.shift() ?? null, lotState({ execution: openExecution(2) }), [NAMED_FIRST, NAMED_SECOND], hostile);
  for (let i = 0; i < 3; i++) await h.dispatcher.dispatch(true, LOT);
  const lines = [...refused.journal, ...h.journal];
  expect(lines).toHaveLength(4);
  expect(lines.filter((l) => CONTROL.test(l))).toEqual([]);
  expect(lines.filter((l) => l.includes(`lot "Re lease" (${LOT.slice(0, 8)})`))).toHaveLength(4);
});

test.each<[string, boolean]>([
  ["at the machine", true],
  ["from a companion", false]
])("an assignment %s journals a hostile lot name on one line", async (_name, local) => {
  const h = lotAssign(lotPort([(_a, i) => sentOf(i)]).port, NAMED_FIRST, lotState({ execution: openExecution(5) }), hostile);
  await h.assign(NAMED_FIRST.id, "lead-1", local);
  expect(h.journal).toHaveLength(1);
  expect(h.journal.filter((l) => CONTROL.test(l))).toEqual([]);
  expect(h.journal[0]).toContain('lot "Re lease"');
});

test("a lot id holding a line break stays on one line, whether or not its name is read", async () => {
  const lotId = `lot${BREAKS}forged`;
  const card = tokened({ id: NAMED_FIRST.id, title: "Named first", lot_id: lotId });
  const unnamed = lotAssign(lotPort([]).port, card, lotState());
  await unnamed.assign(card.id, "lead-1", true);
  const failing = lotAssign(lotPort([]).port, card, lotState(), async () => {
    throw new Error("list down");
  });
  await failing.assign(card.id, "lead-1", true);
  const early = lotDispatch(() => {
    throw new Error("health down");
  });
  await early.dispatcher.dispatch(true, lotId);
  const long = lotAssign(lotPort([]).port, card, lotState(), named);
  await long.assign(card.id, "lead-1", true);
  const lines = [...unnamed.journal, ...failing.journal, ...early.journal, ...long.journal];
  expect(lines).toHaveLength(5);
  expect(lines.filter((l) => CONTROL.test(l))).toEqual([]);
});

test("the default queue's journal carries no lot", async () => {
  const h = lotDispatch(lotPort([(_a, i) => sentOf(i)]).port, lotState(), [A], named);
  await h.dispatcher.dispatch(true);
  expect(h.journal).toEqual(['wave of 1 item(s) sent to the lead "lead-1"']);
});

/** A port whose every post waits until released, counting the posts that overlap. */
function heldPort(answers: Answer[]) {
  const scripted = lotPort(answers);
  const gates: (() => void)[] = [];
  const seen = { open: 0, most: 0 };
  const post = scripted.port.post;
  scripted.port.post = async (action, intent) => {
    seen.most = Math.max(seen.most, ++seen.open);
    await new Promise<void>((resolve) => gates.push(resolve));
    seen.open--;
    return post(action, intent);
  };
  const releaseNext = async (): Promise<void> => {
    while (gates.length === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    gates.shift()!();
  };
  return { ...scripted, seen, releaseNext };
}

test("a manual click during an automatic run that sent nothing runs once after it, never beside it, and shares that run", async () => {
  const held = heldPort([(_a, i) => notSentOf(i, "ineligible", []), (_a, i) => sentOf(i)]);
  const h = lotDispatch(held.port, lotState({ execution: openExecution(2) }));
  const auto = h.dispatcher.dispatch(false, LOT);
  const click = h.dispatcher.dispatch(true, LOT);
  const second = h.dispatcher.dispatch(true, LOT);
  await held.releaseNext();
  expect(await reachedWithin(auto, "the automatic run")).toMatchObject({ sent: false, reason: "ineligible" });
  const tick = h.dispatcher.dispatch(false, LOT);
  expect(h.dispatcher.inFlight(LOT)).toBe(true);
  await held.releaseNext();
  const result = await reachedWithin(click, "the replay");
  expect(result).toMatchObject({ sent: true });
  expect(await second).toBe(result);
  expect(await tick).toBe(result);
  expect([held.posted.length, held.seen.most]).toEqual([2, 1]);
  expect(h.dispatcher.inFlight(LOT)).toBe(false);
});

test("a manual click during an automatic run that may not start the lot starts it", async () => {
  const { port, posted } = lotPort([(_a, i) => sentOf(i)]);
  const h = lotDispatch(port);
  const auto = h.dispatcher.dispatch(false, LOT);
  const click = h.dispatcher.dispatch(true, LOT);
  expect(await auto).toMatchObject({ reason: "lot_execution_not_started" });
  expect(await click).toMatchObject({ sent: true });
  expect(posted).toHaveLength(1);
});

test("a manual click during an automatic run left unconfirmed takes that result and gives nothing up", async () => {
  const { port, posted } = lotPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  const h = lotDispatch(port, lotState({ execution: openExecution(2) }));
  const auto = h.dispatcher.dispatch(false, LOT);
  const click = h.dispatcher.dispatch(true, LOT);
  expect(await click).toBe(await auto);
  expect(posted.map((p) => p.action)).toEqual(["execute", "resolve"]);
});

test("a manual click during an automatic run that only executed directives takes that result", async () => {
  const directive = tokened({ id: DIRECTIVE_ID, title: "Dir", kind: "directive", directive: "clear", queue: 1 });
  let lists = 0;
  const h = harness({
    openRun: async () => ({
      port: null,
      list: async () => (lists++ === 0 ? [directive] : []),
      state: noLotState,
      lotName: async () => null,
      directives: {
        markDone: async () => undefined,
        execute: async (d) => ({ id: d.id, title: d.title, directive: "clear", injected: [], unreached: [] }),
        journal: () => {},
        reportError: () => {},
        noteUnresolved: async () => {}
      },
      legacy: { announce: async () => 1, upsert: async () => undefined, warn: () => {} }
    })
  });
  const auto = h.dispatcher.dispatch(false);
  const click = h.dispatcher.dispatch(true);
  const result = await auto;
  expect(result).toMatchObject({ sent: false, reason: "empty-queue" });
  expect(await click).toBe(result);
  expect(lists).toBe(2);
});

test("a manual click during an automatic run that failed takes that result: an order may already have gone", async () => {
  let runs = 0;
  const h = harness({
    openRun: async () => {
      runs++;
      throw new Error("broker down");
    }
  });
  const auto = h.dispatcher.dispatch(false);
  const click = h.dispatcher.dispatch(true);
  expect(await click).toBe(await auto);
  expect(runs).toBe(1);
});

test.each([true, false])("a call (manual: %p) joining a manual run that sent nothing takes its result", async (manual) => {
  const { port, posted } = lotPort([(_a, i) => notSentOf(i, "ineligible", [])]);
  const h = lotDispatch(port, lotState({ execution: openExecution(2) }));
  const first = h.dispatcher.dispatch(true, LOT);
  const joined = h.dispatcher.dispatch(manual, LOT);
  expect(await joined).toBe(await first);
  expect(posted).toHaveLength(1);
});

function lotAssign(
  port: AtomicPort | null,
  card: RoadmapItem,
  state = lotState({ execution: openExecution(5) }),
  lotName: (lotId: string) => Promise<string | null> = async () => null
) {
  const h = { calls: [] as string[], journal: [] as string[], states: [] as string[], traced: [] as string[] };
  const assign = createAssigner({
    openRun: async () => ({
      port,
      read: async () => card,
      announce: async () => {
        h.calls.push("announce");
        return 1;
      },
      write: async () => {
        h.calls.push("write");
        return { written: true, item: card };
      },
      state: async (lotId) => {
        h.states.push(lotId);
        return state;
      },
      lotName
    }),
    journal: (l) => h.journal.push(l),
    warn: (l) => h.journal.push(`warn: ${l}`),
    reportError: (m, e) => h.journal.push(journalledError(m, e)),
    traceError: (m, e) => h.traced.push(journalledError(m, e)),
    trace: () => {}
  });
  return { assign, ...h };
}

test.each<[string, "open" | "send"]>([
  ["the broker capability cannot be read", "open"],
  ["the lot state cannot be read", "send"]
])("through the Deck's own sinks, an assignment failing because %s keeps the broker's text out of the journal", async (_name, step) => {
  const dir = mkdtempSync(join(tmpdir(), "assign-log-"));
  const journal: string[] = [];
  initDeckLog(dir);
  onDeckError((scope, text) => journal.push(`[${scope}] ${text}`));
  try {
    const fail = async (): Promise<never> => {
      throw new Error(BROKER_TEXT);
    };
    const assign = createAssigner({
      openRun:
        step === "open"
          ? fail
          : async () => ({
              port: lotPort([]).port,
              read: async () => NAMED_FIRST,
              announce: async () => 0,
              write: fail,
              state: fail,
              lotName: named
            }),
      journal: () => {},
      warn: () => {},
      trace: () => {},
      reportError: (message, error) => reportError("dispatch", message, error),
      traceError: (message, error) => logWarn("dispatch", message, error)
    });
    expect(await assign(NAMED_FIRST.id, "lead-1", true)).toMatchObject({ sent: false });
    expect(journal).toHaveLength(1);
    expect(journal[0]).toEndWith("detail in the Deck log file");
    expect(journal[0]).not.toContain(BROKER_TEXT);
    expect(readFileSync(join(dir, "main.log"), "utf-8")).toContain(BROKER_TEXT);
  } finally {
    onDeckError(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

const SEP = String.fromCharCode(0x2028);
const forged = (word: string): string => `${word}${SEP}forged`;

test("every line of a lot assignment keeps a hostile title and peer on its line, remote refusals included", async () => {
  const card = { ...NAMED_FIRST, title: forged("Named") };
  const first = forged("lead");
  const answers: Answer[] = [
    (_a, i) => unknownOf(i),
    (_a, i) => unknownOf(i),
    (_a, i) => sentOf(i),
    (_a, i) => unknownOf(i),
    (_a, i) => unknownOf(i),
    (_a, i) => notSentOf(i, "ineligible", []),
    (_a, i) => sentOf(i)
  ];
  const h = lotAssign(lotPort(answers).port, card, lotState({ execution: openExecution(5) }), named);
  await h.assign(card.id, first, true);
  await h.assign(card.id, first, false);
  await h.assign(card.id, "other", true);
  await h.assign(card.id, first, true);
  await h.assign(card.id, first, true);
  const closed = lotAssign(lotPort([]).port, card, lotState(), named);
  await closed.assign(card.id, first, true);
  const gate = createAssignGate((line) => h.journal.push(line));
  gate.remember(card.id, {
    intent: { lot: { lot_id: LOT, epoch: 5 } } as AtomicDispatchIntent,
    members: [{ id: card.id, title: card.title, kind: "feature" }],
    label: `${LOT_TAG}: `
  });
  await gate.beforeAssign(card.id, null, first, false);
  const lines = [...h.journal, ...closed.journal];
  expect(lines.filter((l) => CONTROL.test(l))).toEqual([]);
  expect(lines.map((l) => l.replace(/^warn: /, "").startsWith(LOT_TAG))).toEqual(Array(lines.length).fill(true));
  expect(lines.join("\n")).toContain('to "lead forged" settled: it was sent');
  expect(lines).toHaveLength(8);
});

test("every line of a lot dispatch keeps a hostile title and peer on its line", async () => {
  const directive = { ...NAMED_DIRECTIVE, title: forged("Directive") };
  const refused = lotDispatch(lotPort([]).port, lotState({ queue: [rankOf(directive, 1)] }), [directive], named);
  await refused.dispatcher.dispatch(true, LOT);
  const card = { ...NAMED_FIRST, title: forged("Named") };
  const changed = lotPort([(_a, i) => notSentOf(i, "card-changed", [card.id]), (_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  let reads = 0;
  const journal: string[] = [];
  const dispatcher = createDispatcher({
    openRun: async () => ({
      port: changed.port,
      list: async () => (reads++ === 0 ? [card, { ...NAMED_SECOND, title: forged("Second") }] : [card]),
      state: async () => lotState({ execution: openExecution(2), queue: [rankOf(card, 1), rankOf(NAMED_SECOND, 1)] }),
      lotName: named,
      directives: undefined as never,
      legacy: undefined as never
    }),
    target: () => ({ peerId: forged("lead"), kind: "lead" }),
    track: () => {},
    journal: (l) => journal.push(l),
    warn: (l) => journal.push(l),
    trace: () => {},
    reportError: () => {},
    traceError: () => {}
  });
  await dispatcher.dispatch(true, LOT);
  const sent = lotPort([(_a, i) => sentOf(i)]);
  const delivered = createDispatcher({
    openRun: async () => ({
      port: sent.port,
      list: async () => [card],
      state: async () => lotState({ execution: openExecution(2), queue: [rankOf(card, 1)] }),
      lotName: named,
      directives: undefined as never,
      legacy: undefined as never
    }),
    target: () => ({ peerId: forged("lead"), kind: "lead" }),
    track: () => {},
    journal: (l) => journal.push(l),
    warn: () => {},
    trace: () => {},
    reportError: () => {},
    traceError: () => {}
  });
  await delivered.dispatch(true, LOT);
  const lines = [...refused.journal, ...journal];
  expect(lines).toHaveLength(4);
  expect(lines.filter((l) => CONTROL.test(l))).toEqual([]);
});

test("every line of a lot assignment names the lot: refused, unconfirmed, settled and sent", async () => {
  const refused = lotAssign(lotPort([]).port, NAMED_FIRST, lotState(), named);
  await refused.assign(NAMED_FIRST.id, "lead-1", true);
  const { port } = lotPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i), (_a, i) => notSentOf(i, "ineligible", []), (_a, i) => sentOf(i)]);
  const h = lotAssign(port, NAMED_FIRST, lotState({ execution: openExecution(5) }), named);
  await h.assign(NAMED_FIRST.id, "lead-1", true);
  await h.assign(NAMED_FIRST.id, "lead-1", true);
  const lines = [...refused.journal, ...h.journal];
  expect(lines).toHaveLength(4);
  expect(lines.map((l) => l.replace("warn: ", "").startsWith(`${LOT_TAG}: `))).toEqual([true, true, true, true]);
  expect(lines[2]).toContain("settled: it was not sent");
  expect(lines[3]).toContain('assigned to "lead-1"');
});

test("an assignment the broker refuses for a quarantine is no success, takes no other way and is told in its own words", async () => {
  const { port, posted } = lotPort([(_a, i) => notSentOf(i, "lot_quarantined", [NAMED_FIRST.id])]);
  const h = lotAssign(port, NAMED_FIRST, lotState({ execution: openExecution(5) }), named);
  const result = await h.assign(NAMED_FIRST.id, "lead-1", true);
  expect(result).toEqual({ sent: false, delivery: "not-sent", reason: "lot_quarantined" });
  expect([posted.map((p) => p.action), h.calls]).toEqual([["execute"], []]);
  expect(h.journal.filter((line) => line.includes("assigned to"))).toEqual([]);
  expect(assignFeedback(result)).toEqual({ key: "roadmap.lot.refused.lot_quarantined", level: "info" });
});

const REMOTE_REFUSAL = { sent: false, delivery: "not-sent", reason: "lot_remote" } as const;

test.each<[string, boolean | undefined]>([
  ["a paired companion", false],
  ["a caller that says nothing", undefined]
])("%s assigning a card of a named lot sends nothing and says why", async (_name, local) => {
  const { port, posted } = lotPort([]);
  const h = lotAssign(port, NAMED_FIRST, lotState({ execution: openExecution(5) }), named);
  expect(await h.assign(NAMED_FIRST.id, "lead-1", local as boolean)).toEqual(REMOTE_REFUSAL);
  expect([posted, h.calls, h.states]).toEqual([[], [], []]);
  expect(h.journal).toEqual([`${LOT_TAG}: item "Named first" not assigned: a card of a lot is assigned at the machine only`]);
});

test.each<[string, boolean | undefined]>([
  ["a paired companion", false],
  ["a caller that says nothing", undefined]
])("%s settles no unconfirmed send of a lot card", async (_name, local) => {
  const { port, posted } = lotPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i)]);
  const h = lotAssign(port, NAMED_FIRST);
  await h.assign(NAMED_FIRST.id, "lead-1", true);
  expect(await h.assign(NAMED_FIRST.id, "lead-1", local as boolean)).toEqual(REMOTE_REFUSAL);
  expect(posted.map((p) => p.action)).toEqual(["execute", "resolve"]);
});

test.each<[string, boolean | undefined]>([
  ["a paired companion", false],
  ["a caller that says nothing", undefined]
])("%s settles no unconfirmed lot send of a card that has since left the lot", async (_name, local) => {
  const card = { ...NAMED_FIRST };
  const { port, posted } = lotPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i), (_a, i) => sentOf(i)]);
  const h = lotAssign(port, card);
  await h.assign(card.id, "lead-1", true);
  card.lot_id = null;
  expect(await h.assign(card.id, "lead-1", local as boolean)).toEqual(REMOTE_REFUSAL);
  expect(posted.map((p) => p.action)).toEqual(["execute", "resolve"]);
  expect(h.journal.at(-1)).toBe(`lot "${LOT}": item "Named first" not assigned: a card of a lot is assigned at the machine only`);
  expect(await h.assign(card.id, "lead-1", true)).toEqual({ sent: true, delivery: "sent" });
  expect(posted.map((p) => p.action)).toEqual(["execute", "resolve", "resolve"]);
});

test("a paired companion settles nothing for a card that has since joined a lot", async () => {
  const card = tokened({ id: A.id, title: "Card A", lot_id: null });
  const { port, posted } = lotPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i), (_a, i) => sentOf(i)]);
  const h = lotAssign(port, card);
  await h.assign(card.id, "worker-9", true);
  card.lot_id = LOT;
  expect(await h.assign(card.id, "worker-9", false)).toEqual(REMOTE_REFUSAL);
  expect(posted.map((p) => p.action)).toEqual(["execute", "resolve"]);
});

test("a paired companion settles an unconfirmed send that carried no lot", async () => {
  const { port, posted } = lotPort([(_a, i) => unknownOf(i), (_a, i) => unknownOf(i), (_a, i) => sentOf(i)]);
  const h = lotAssign(port, tokened({ id: A.id, title: "Card A", lot_id: "default" }));
  await h.assign(A.id, "worker-9", false);
  expect(await h.assign(A.id, "worker-9", false)).toEqual({ sent: true, delivery: "sent" });
  expect(posted.map((p) => p.action)).toEqual(["execute", "resolve", "resolve"]);
});

test("a paired companion is refused a card that joins a lot between the two reads", async () => {
  const { port, posted } = lotPort([]);
  const deps = assignDeps(port, [A, NAMED_FIRST]);
  expect(await runAssign(A.id, "lead-1", { ...deps, local: false, lotState: async () => lotState({ execution: openExecution(5) }) })).toEqual(REMOTE_REFUSAL);
  expect(posted).toEqual([]);
});

test.each([null, "default"])("a paired companion still assigns a card of lot %p", async (lot_id) => {
  const { port, posted } = lotPort([(_a, i) => sentOf(i)]);
  const h = lotAssign(port, tokened({ id: A.id, title: "Card A", lot_id }));
  expect(await h.assign(A.id, "worker-9", false)).toMatchObject({ sent: true });
  expect(posted).toHaveLength(1);
});

test("assigning a card of a named lot sends it under the lot's open epoch", async () => {
  const { port, posted } = lotPort([(_a, i) => sentOf(i)]);
  const h = lotAssign(port, NAMED_FIRST);
  expect(await h.assign(NAMED_FIRST.id, "lead-1", true)).toEqual({ sent: true, delivery: "sent" });
  expect(posted.map((p) => [p.intent.mode, p.intent.lot])).toEqual([["assign", { lot_id: LOT, epoch: 5 }]]);
  expect(h.states).toEqual([LOT]);
});

test.each<[string, () => AtomicPort | null, RoadmapLotExecutionStateResponse]>([
  ["no atomic dispatch", () => null, lotState({ execution: openExecution(5) })],
  ["no lot support", () => lotPort([], { capability: CAPABILITY }).port, lotState({ execution: openExecution(5) })],
  ["no run for its scope", () => lotPort([], { runRef: null }).port, lotState({ execution: openExecution(5) })],
  ["no open execution", () => lotPort([]).port, lotState()]
])("assigning a card of a named lot with %s sends nothing", async (_name, port, state) => {
  const h = lotAssign(port(), NAMED_FIRST, state);
  expect(await h.assign(NAMED_FIRST.id, "lead-1", true)).toEqual({ sent: false, delivery: "not-sent", reason: "lot_execution_not_started" });
  expect(h.calls).toEqual([]);
  expect(h.journal).toHaveLength(1);
});

test.each([null, "default"])("assigning a card of lot %p carries no lot and reads no lot state", async (lot_id) => {
  const { port, posted } = lotPort([(_a, i) => sentOf(i)], { runRef: null });
  const h = lotAssign(port, tokened({ id: A.id, title: "Card A", lot_id }));
  expect(await h.assign(A.id, "worker-9", true)).toMatchObject({ sent: true });
  expect(posted[0]!.intent.lot).toBeUndefined();
  expect(h.states).toEqual([]);
});

// ----- named lots behind their barrier -----

const OTHER_LOT = "lot-other";
const BROKER_ERROR_TEXT = "broker refusal text";
const OLD_SEND = tokened({ id: "ffffffff-0000-0000-0000-00000000000f", title: "Sent earlier", queue: null, lot_id: LOT });
const heldHere = () => ({ ...openExecution(2), held_by_window: true });

/** The real dispatcher, watcher and request poll over one fake broker holding a lot's register, queue and execution. */
function lotWorld(readTimeoutMs?: number) {
  const broker = {
    requests: [lotRequest("r1")] as DispatchRequest[],
    answering: "works" as "works" | "fails" | "hangs",
    execution: heldHere() as RoadmapLotExecutionStateResponse["execution"],
    open: [] as RoadmapLotOpenSend[],
    queue: [rankOf(NAMED_FIRST, 1), rankOf(NAMED_SECOND, 2)],
    cards: [NAMED_FIRST, NAMED_SECOND, OLD_SEND] as RoadmapItem[],
    capable: true,
    branches: undefined as RoadmapLotExecutionStateResponse["branches"],
    doneElsewhere: undefined as RoadmapLotExecutionStateResponse["done_elsewhere"],
    failure: null as Error | null,
    gate: null as Promise<void> | null,
    onRead: () => {}
  };
  const log = { sent: [] as string[], journal: [] as string[], traced: [] as string[], reads: [] as string[] };
  const stateOf = (lotId: string) =>
    lotId === LOT
      ? lotState({
          execution: broker.execution,
          open_sends: [...broker.open],
          queue: [...broker.queue],
          ...(broker.branches ? { branches: broker.branches } : {}),
          ...(broker.doneElsewhere ? { done_elsewhere: broker.doneElsewhere } : {})
        })
      : lotState({ lot_id: lotId, queue: [] });
  const list = async () => broker.cards.map((c) => ({ ...c }));
  const { port } = lotPort([]);
  port.post = async (_action, intent) => {
    for (const { id } of intent.members) {
      log.sent.push(id);
      broker.queue = broker.queue.filter((q) => q.card_id !== id);
      broker.open.push(sendOf(id, { epoch: 2 }));
    }
    return sentOf(intent);
  };
  const source: BarrierSource = {
    capability: async () => (broker.capable ? { ...CAPABILITY, lots: 1 } : CAPABILITY),
    state: async (lotId) => {
      log.reads.push(lotId);
      const snapshot = stateOf(lotId);
      if (lotId === LOT) {
        broker.onRead();
        if (broker.gate) await broker.gate;
        if (broker.failure) throw broker.failure;
      }
      return snapshot;
    },
    list,
    lotName: named
  };
  const dispatcher = createDispatcher({
    openRun: async () => ({
      port,
      list,
      state: async (lotId) => stateOf(lotId),
      lotName: named,
      directives: undefined as never,
      legacy: undefined as never
    }),
    target: () => ({ peerId: "lead-1", kind: "lead" }),
    track: (lotId, members) => watcher.track(lotId, members),
    journal: (l) => log.journal.push(l),
    warn: (l) => log.journal.push(l),
    trace: () => {},
    reportError: () => {},
    traceError: () => {}
  });
  const watcher: DispatchWatcher = createDispatchWatcher({
    openRead: () => source,
    dispatch: (lotId) => dispatcher.dispatch(false, lotId),
    answerRequests: async (lotId, result, failed) => {
      if (broker.answering === "fails") throw new Error(BROKER_TEXT);
      if (broker.answering === "hangs") await never();
      await answerLotRequests(lotId, result, { list: pending, resolve, failed });
    },
    journal: (l) => log.journal.push(l),
    warn: () => {},
    reportError: (m, e) => log.journal.push(journalledError(m, e)),
    traceError: (m, e) => log.traced.push(journalledError(m, e)),
    ...(readTimeoutMs === undefined ? {} : { readTimeoutMs })
  });
  const resolved: [string, string[]][] = [];
  const pending = async () => [...broker.requests];
  const resolve = async (id: string, outcome: DispatchRequestOutcome) => {
    broker.requests = broker.requests.filter((r) => r.id !== id);
    resolved.push([id, outcome.cards.map((c) => c.id)]);
  };
  const poll = () =>
    runDispatchRequestPoll({
      list: pending,
      inFlight: dispatcher.inFlight,
      holds: watcher.holds,
      dispatch: (lotId) => dispatcher.dispatch(false, lotId),
      resolve,
      reportError: (m, e) => log.journal.push(journalledError(m, e))
    });
  const settle = (id: string) => {
    broker.open = broker.open.filter((s) => s.card_id !== id);
    broker.cards = broker.cards.map((c) => (c.id === id ? { ...c, status: "done" as const } : c));
  };
  const gateReads = () => {
    let release!: () => void;
    broker.gate = new Promise<void>((resolve) => (release = resolve));
    const read = new Promise<void>((resolve) => (broker.onRead = resolve));
    return {
      read,
      release: () => {
        broker.gate = null;
        broker.onRead = () => {};
        release();
      }
    };
  };
  return { broker, log, dispatcher, watcher, poll, resolved, settle, gateReads };
}

const [FIRST_ID, SECOND_ID] = [NAMED_FIRST.id, NAMED_SECOND.id];

test("a lot started by hand advances one wave at a time, waiting on a send nobody claimed", async () => {
  const w = lotWorld();
  await w.dispatcher.dispatch(true, LOT);
  await w.watcher.tick();
  await w.watcher.tick();
  expect(w.log.sent).toEqual([FIRST_ID]);
  w.settle(FIRST_ID);
  await w.watcher.tick();
  expect(w.log.sent).toEqual([FIRST_ID, SECOND_ID]);
  await w.watcher.tick();
  expect(w.log.sent).toEqual([FIRST_ID, SECOND_ID]);
});

test.each<[string, "done" | "archived", 0 | 1]>([
  ["its card done", "done", 0],
  ["its card archived", "archived", 0],
  ["another card done", "done", 1]
])("a send still holds the lot until it is settled here when the upstream holds %s", async (_name, status, listed) => {
  const w = lotWorld();
  await w.dispatcher.dispatch(true, LOT);
  await w.watcher.tick();
  w.broker.doneElsewhere = [{ card_id: [FIRST_ID, SECOND_ID][listed]!, status }];
  await w.watcher.tick();
  await w.watcher.tick();
  expect(w.log.sent).toEqual([FIRST_ID]);
  expect(w.broker.open.map((s) => s.card_id)).toEqual([FIRST_ID]);
  w.settle(FIRST_ID);
  await w.watcher.tick();
  expect(w.log.sent).toEqual([FIRST_ID, SECOND_ID]);
});

test("a send of an earlier epoch holds the lot after the last wave is settled", async () => {
  const w = lotWorld();
  await w.dispatcher.dispatch(true, LOT);
  w.broker.open.push(sendOf(OLD_SEND.id, { epoch: 1, claimed_at: "2026-11-27T10:05:00.000Z" }));
  await w.watcher.tick();
  w.settle(FIRST_ID);
  await w.watcher.tick();
  expect(w.log.sent).toEqual([FIRST_ID]);
  w.settle(OLD_SEND.id);
  await w.watcher.tick();
  expect(w.log.sent).toEqual([FIRST_ID, SECOND_ID]);
});

test.each<[string, RoadmapLotExecutionStateResponse["execution"]]>([
  ["is closed", null],
  ["is interrupted", { ...heldHere(), state: "interrupted" }],
  ["is held by another window", { ...heldHere(), held_by_window: false }],
  ["is not said to be held by this window", openExecution(2)]
])("a lot whose execution %s is released without being sent again", async (_name, execution) => {
  const w = lotWorld();
  await w.dispatcher.dispatch(true, LOT);
  await w.watcher.tick();
  w.broker.execution = execution;
  w.settle(FIRST_ID);
  await w.watcher.tick();
  await w.watcher.tick();
  expect(w.log.sent).toEqual([FIRST_ID]);
  expect(w.log.journal).toContain(`${LOT_TAG}: dispatched item done: "Named first"`);
  // The watcher itself holds back: no dispatch is asked, so none is refused.
  expect(w.log.journal.filter((l) => l.includes(" not sent: "))).toEqual([]);
});

test("an execution closed between the watcher's read and its dispatch is not started again", async () => {
  const w = lotWorld();
  await w.dispatcher.dispatch(true, LOT);
  await w.watcher.tick();
  w.settle(FIRST_ID);
  w.broker.onRead = () => (w.broker.execution = null);
  await w.watcher.tick();
  expect(w.log.sent).toEqual([FIRST_ID]);
  expect(w.log.journal).toContain(`${LOT_TAG} not sent: only the operator starts a lot`);
});

const SUSPENSION_LINE = "wave barrier: advance held, the lot also ran on another broker and the operator has not confirmed the branch";

test("a lot whose branches are suspended is not advanced, still releases its settled sends and says why once", async () => {
  const w = lotWorld();
  await w.dispatcher.dispatch(true, LOT);
  await w.watcher.tick();
  w.broker.branches = SUSPENDED;
  w.settle(FIRST_ID);
  await w.watcher.tick();
  await w.watcher.tick();
  await w.watcher.tick();

  expect(w.log.sent).toEqual([FIRST_ID]);
  expect(w.log.journal).toContain(`${LOT_TAG}: dispatched item done: "Named first"`);
  expect(w.log.journal.filter((line) => line.includes(SUSPENSION_LINE))).toHaveLength(1);
  expect(w.log.journal.filter((line) => line.includes(" not sent: "))).toEqual([]);

  w.broker.branches = { ...SUSPENDED, confirmed: true, suspended: false };
  await w.watcher.tick();
  expect(w.log.sent).toEqual([FIRST_ID, SECOND_ID]);
});

test("a lot whose branches are not suspended, or not told, advances as before", async () => {
  for (const branches of [undefined, { ...SUSPENDED, concurrent: [], suspended: false }]) {
    const w = lotWorld();
    w.broker.branches = branches;
    await w.dispatcher.dispatch(true, LOT);
    await w.watcher.tick();
    w.settle(FIRST_ID);
    await w.watcher.tick();
    expect(w.log.sent).toEqual([FIRST_ID, SECOND_ID]);
    expect(w.log.journal.filter((line) => line.includes(SUSPENSION_LINE))).toEqual([]);
  }
});

test("a quarantined lot is not advanced, releases its settled sends, says why once and stops being read", async () => {
  const w = lotWorld();
  await w.dispatcher.dispatch(true, LOT);
  await w.watcher.tick();
  w.broker.branches = { ...SUSPENDED, quarantined: true };
  await w.watcher.tick();
  await w.watcher.tick();
  w.settle(FIRST_ID);
  await w.watcher.tick();
  const reads = w.log.reads.length;
  await w.watcher.tick();
  await w.watcher.tick();

  expect(w.log.sent).toEqual([FIRST_ID]);
  expect(w.log.journal).toContain(`${LOT_TAG}: dispatched item done: "Named first"`);
  expect(w.log.journal.filter((line) => line.includes(`wave barrier: advance stopped, ${QUARANTINE_WORDS}`))).toHaveLength(1);
  expect(w.log.journal.filter((line) => line.includes(SUSPENSION_LINE) || line.includes(" not sent: "))).toEqual([]);
  expect(w.log.reads.slice(reads).filter((lot) => lot === LOT)).toEqual([]);
});

test("a lot never sent nor requested is not read by the watcher, nor started", async () => {
  const w = lotWorld();
  w.broker.execution = null;
  await w.watcher.tick();
  await w.watcher.tick();
  expect([w.log.reads, w.log.sent]).toEqual([["default"], []]);
});

test("a request for a lot with an open send stays parked, and the lot advances once the send is settled", async () => {
  const w = lotWorld();
  w.broker.open = [sendOf(OLD_SEND.id, { epoch: 1 })];
  await w.poll();
  expect([w.log.sent, w.resolved]).toEqual([[], []]);
  w.settle(OLD_SEND.id);
  await w.watcher.tick();
  expect([w.log.sent, w.resolved]).toEqual([[FIRST_ID], [["r1", [FIRST_ID]]]]);
});

test("a parked request is served by the poll once its lot's sends are settled, and only then", async () => {
  const w = lotWorld();
  await w.dispatcher.dispatch(true, LOT);
  await w.poll();
  expect([w.log.sent, w.resolved]).toEqual([[FIRST_ID], []]);
  w.settle(FIRST_ID);
  await w.poll();
  expect([w.log.sent, w.resolved]).toEqual([[FIRST_ID, SECOND_ID], [["r1", [SECOND_ID]]]]);
});

test("an automatic advance answers the request parked on the lot with its wave, which then asks no further one", async () => {
  const w = lotWorld();
  w.broker.queue.push(rankOf(OLD_SEND, 3));
  await w.dispatcher.dispatch(true, LOT);
  await w.poll();
  await w.watcher.tick();
  w.settle(FIRST_ID);
  await w.watcher.tick();
  expect(w.resolved).toEqual([["r1", [SECOND_ID]]]);
  w.settle(SECOND_ID);
  await w.poll();
  expect([w.log.sent, w.resolved]).toEqual([[FIRST_ID, SECOND_ID], [["r1", [SECOND_ID]]]]);
});

test("an automatic advance leaves the requests of the default queue and of another lot pending", async () => {
  const w = lotWorld();
  w.broker.requests = [request("d1"), { ...request("o1"), lot_id: OTHER_LOT }, lotRequest("r1")];
  await w.dispatcher.dispatch(true, LOT);
  await w.watcher.tick();
  w.settle(FIRST_ID);
  await w.watcher.tick();
  expect([w.resolved.map(([id]) => id), w.broker.requests.map((r) => r.id)]).toEqual([["r1"], ["d1", "o1"]]);
});

test.each<["fails" | "hangs", string]>([
  ["fails", BROKER_ERROR_TEXT],
  ["hangs", "answering the lot's requests did not answer within 20 ms"]
])("an advance whose requests cannot be answered (the call %s) is traced, and the lot goes on", async (answering, traced) => {
  const w = lotWorld(20);
  w.broker.queue.push(rankOf(OLD_SEND, 3));
  w.broker.answering = answering;
  await w.dispatcher.dispatch(true, LOT);
  await w.watcher.tick();
  w.settle(FIRST_ID);
  await reachedWithin(w.watcher.tick(), "the advance");
  const what = `the auto-dispatch watcher failed for lot "${LOT}"`;
  expect(w.log.journal).toContain(`error: ${what}, detail in the Deck log file`);
  expect(w.log.journal).toContain(`${LOT_TAG}: auto-dispatched next queued item: "Named second"`);
  expect(w.log.traced.join()).toContain(traced);
  w.settle(SECOND_ID);
  await reachedWithin(w.watcher.tick(), "the next advance");
  expect(w.log.sent).toEqual([FIRST_ID, SECOND_ID, OLD_SEND.id]);
});

test.each<[string, (b: ReturnType<typeof lotWorld>["broker"]) => void, boolean]>([
  ["an own wave nobody claimed", (b) => void (b.open = [sendOf(OLD_SEND.id)]), true],
  ["another operator's wave", (b) => void (b.open = [sendOf(OLD_SEND.id, { own: false })]), false],
  ["an assignment", (b) => void (b.open = [sendOf(OLD_SEND.id, { mode: "assign" })]), false],
  ["a send on a card the roadmap no longer lists", (b) => void (b.open = [sendOf("unlisted")]), false],
  ["a broker with no send register", (b) => void (b.capable = false), false],
  ["a register that cannot be read", (b) => void (b.failure = new Error(BROKER_TEXT)), true]
])("holds: %s answers %p", async (_name, arrange, expected) => {
  const w = lotWorld();
  arrange(w.broker);
  expect(await w.watcher.holds(LOT)).toBe(expected);
});

test("an unreadable lot register parks the request, journals one constant line and traces the broker's text", async () => {
  const w = lotWorld();
  w.broker.failure = new Error(BROKER_TEXT);
  await w.poll();
  await w.poll();
  await w.watcher.tick();
  expect([w.log.sent, w.resolved]).toEqual([[], []]);
  const what = `the auto-dispatch watcher failed for lot "${LOT}"`;
  expect(w.log.journal).toEqual([`error: ${what}, detail in the Deck log file`]);
  expect(w.log.traced).toEqual([`error: ${what}: ${BROKER_TEXT}`]);
});

test("a failure on a lot that recurs after a good read is journalled again", async () => {
  const w = lotWorld();
  w.broker.failure = new Error(BROKER_TEXT);
  await w.watcher.holds(LOT);
  w.broker.failure = null;
  await w.watcher.holds(LOT);
  w.broker.failure = new Error(BROKER_TEXT);
  await w.watcher.holds(LOT);
  expect(w.log.journal).toHaveLength(2);
});

test("a lot send tracked while its register is being read for a request keeps that request parked", async () => {
  const w = lotWorld();
  const held = w.gateReads();
  const answer = w.watcher.holds(LOT);
  await reachedWithin(held.read, "the register snapshot");
  w.watcher.track(LOT, [{ id: FIRST_ID, title: "Named first", kind: "feature" }]);
  held.release();
  expect(await answer).toBe(true);
});

test("a lot send tracked while the watcher reads that lot is not released by the older answer", async () => {
  const w = lotWorld();
  await w.dispatcher.dispatch(true, LOT);
  await w.watcher.tick();
  w.settle(FIRST_ID);
  const held = w.gateReads();
  const reading = w.watcher.tick();
  await reachedWithin(held.read, "the register snapshot");
  w.watcher.track(LOT, [{ id: OLD_SEND.id, title: "Sent earlier", kind: "feature" }]);
  w.broker.open.push(sendOf(OLD_SEND.id));
  held.release();
  await reading;
  expect(w.log.sent).toEqual([FIRST_ID]);
});

test("a send tracked for another queue does not discard a lot's read", async () => {
  const w = lotWorld();
  await w.dispatcher.dispatch(true, LOT);
  await w.watcher.tick();
  w.settle(FIRST_ID);
  const held = w.gateReads();
  const reading = w.watcher.tick();
  await reachedWithin(held.read, "the register snapshot");
  w.watcher.track("default", [{ id: A.id, title: "Card A", kind: "feature" }]);
  held.release();
  await reading;
  expect(w.log.sent).toEqual([FIRST_ID, SECOND_ID]);
});

test("a repeated request for a held lot does not discard the watcher's own read of it", async () => {
  const w = lotWorld();
  await w.dispatcher.dispatch(true, LOT);
  w.broker.open.push(sendOf(OLD_SEND.id));
  await w.watcher.tick();
  w.settle(FIRST_ID);
  const held = w.gateReads();
  const reading = w.watcher.tick();
  await reachedWithin(held.read, "the register snapshot");
  w.broker.onRead = () => {};
  w.broker.gate = null;
  expect(await w.watcher.holds(LOT)).toBe(true);
  held.release();
  await reading;
  expect(w.log.journal).toContain(`${LOT_TAG}: dispatched item done: "Named first"`);
});

test("a lot whose read hangs holds back neither the default queue nor another lot", async () => {
  const w = lotWorld();
  for (const lotId of [LOT, OTHER_LOT]) w.watcher.track(lotId, [{ id: A.id, title: "Card A", kind: "feature" }]);
  const held = w.gateReads();
  const reading = w.watcher.tick();
  await reachedWithin(held.read, "the hung lot read");
  await Bun.sleep(0);
  expect([...w.log.reads].sort()).toEqual(["default", LOT, OTHER_LOT].sort());
  held.release();
  await reachedWithin(reading, "the tick");
});

test("every journal line of a lot's barrier names the lot, stays on one line and points to the lot's own dispatch", async () => {
  const w = lotWorld();
  await w.dispatcher.dispatch(true, LOT);
  w.broker.cards = [
    { ...NAMED_FIRST, title: `Named${BREAKS}first` },
    { ...NAMED_SECOND, depends_on: [`dead${BREAKS}beef`] }
  ];
  w.log.journal.length = 0;
  await w.watcher.tick();
  w.settle(FIRST_ID);
  await w.watcher.tick();
  expect(w.log.journal).toHaveLength(3);
  expect(w.log.journal.filter((l) => CONTROL.test(l))).toEqual([]);
  expect(w.log.journal.filter((l) => l.startsWith(`${LOT_TAG}: `))).toHaveLength(3);
  expect(w.log.journal.at(-1)).toContain("depends on an id that matches no card");
  expect(w.log.journal.at(-1)).toEndWith("(dispatch the lot by hand to override)");
  expect(w.log.sent).toEqual([FIRST_ID]);
});

test.each<[string, { runRef: string; groupId: string } | null, number]>([
  ["the run published for the active group", { runRef: RUN, groupId: "group-1" }, 1],
  ["a run published for another group", { runRef: RUN, groupId: "group-2" }, 0],
  ["no published run", null, 0]
])("windowSigner signs for %s: %p time(s)", (_name, run, times) => {
  const proof = { kind: "session" } as never;
  const signed: unknown[] = [];
  const sign = windowSigner({
    run: () => run,
    groupId: () => "group-1",
    sign: (payload, gate) => {
      signed.push([payload, gate]);
      return proof;
    }
  });
  const answer = sign({ project_key: "k" }, INBOX_GATES.dispatchRequestList);
  expect([answer, signed]).toEqual(
    times === 1 ? [proof, [[{ project_key: "k" }, INBOX_GATES.dispatchRequestList]]] : [null, []]
  );
});

test("windowSigner judges the group and the run as they are when it signs", () => {
  const live = { group: "group-1", run: { runRef: RUN, groupId: "group-1" } };
  const sign = windowSigner({ run: () => live.run, groupId: () => live.group, sign: () => ({}) as never });
  const answers = () => sign({}, INBOX_GATES.lotExecutionState) !== null;
  const before = answers();
  live.group = "group-2";
  const switched = answers();
  live.run = { runRef: RUN, groupId: "group-2" };
  expect([before, switched, answers()]).toEqual([true, false, true]);
});

const lotRequest = (id: string) => ({ ...request(id), lot_id: LOT });

test("runDispatchRequestPoll: a lot request reads that lot's barrier and dispatches that lot", async () => {
  const { calls, deps } = pollDeps({ requests: [lotRequest("r1")] });
  await runDispatchRequestPoll(deps);
  expect(calls).toEqual(["list", `holds:${LOT}`, `dispatch:${LOT}`, "resolve:r1"]);
});

test.each<[string, { held?: string[]; inFlight?: string[] }]>([
  ["waits on its sends", { held: [LOT] }],
  ["has a dispatch in flight", { inFlight: [LOT] }]
])("runDispatchRequestPoll: a request whose lot %s is parked, and the default queue is still served", async (_name, over) => {
  const { calls, deps } = pollDeps({ requests: [lotRequest("r1"), request("r2")], ...over });
  await runDispatchRequestPoll(deps);
  expect(calls).toEqual(["list", `holds:${LOT}`, "dispatch", "resolve:r2"]);
});

test("runDispatchRequestPoll: a default dispatch in flight does not park a lot request", async () => {
  const { calls, deps } = pollDeps({ requests: [request("r1"), lotRequest("r2")], inFlight: ["default"] });
  await runDispatchRequestPoll(deps);
  expect(calls).toEqual(["list", `holds:${LOT}`, `dispatch:${LOT}`, "resolve:r2"]);
});

test("the dispatch request poller runs one poll at a time, and again once it has ended, even in failure", async () => {
  const runs: { end: () => void; fail: (e: Error) => void }[] = [];
  const reported: unknown[] = [];
  const poll = createDispatchRequestPoller({
    run: () => new Promise<void>((end, fail) => runs.push({ end, fail })),
    reportFailure: (e) => reported.push(e)
  });
  const first = poll();
  const second = poll();
  expect([runs.length, second === first]).toEqual([1, true]);
  runs[0]!.fail(new Error("broker down"));
  await reachedWithin(second, "the shared poll");
  const third = poll();
  expect(runs).toHaveLength(2);
  runs[1]!.end();
  await reachedWithin(third, "the next poll");
  void poll();
  expect([runs.length, reported.length]).toEqual([3, 1]);
});

test("an automatic advance that sends nothing answers no request", async () => {
  const w = lotWorld();
  await w.dispatcher.dispatch(true, LOT);
  await w.watcher.tick();
  w.settle(FIRST_ID);
  w.broker.onRead = () => (w.broker.execution = null);
  await w.watcher.tick();
  expect([w.log.sent, w.resolved, w.broker.requests.map((r) => r.id)]).toEqual([[FIRST_ID], [], ["r1"]]);
});

test("a request that cannot be answered is reported, and the lot's other requests are still answered", async () => {
  const boom = new Error("resolve exploded");
  const resolved: string[] = [];
  const failed: unknown[] = [];
  await answerLotRequests(
    LOT,
    { sent: true },
    {
      list: async () => [lotRequest("r1"), lotRequest("r2")],
      resolve: async (id) => {
        if (id === "r1") throw boom;
        resolved.push(id);
      },
      failed: (e) => failed.push(e)
    }
  );
  expect([resolved, failed]).toEqual([["r2"], [boom]]);
});

test.each<[string, boolean, number]>([
  ["an automatic dispatch", false, 0],
  ["the operator's own dispatch", true, 1]
])("%s of an interrupted lot (manual: %p) posts %p order(s)", async (_name, manual, orders) => {
  const { port, posted } = lotPort([(_a, i) => notSentOf(i, "lot_execution_interrupted")]);
  const h = lotDispatch(port, lotState({ execution: { ...openExecution(2), state: "interrupted" } }));
  expect(await h.dispatcher.dispatch(manual, LOT)).toMatchObject({ sent: false, reason: "lot_execution_interrupted" });
  expect(posted).toHaveLength(orders);
});

test("runDispatchRequestPoll: one poll reads a lot's barrier once, whatever the number of its requests", async () => {
  const { calls, deps } = pollDeps({ requests: [lotRequest("r1"), lotRequest("r2")], held: [LOT] });
  await runDispatchRequestPoll(deps);
  expect(calls).toEqual(["list", `holds:${LOT}`]);
  await runDispatchRequestPoll(deps);
  expect(calls).toEqual(["list", `holds:${LOT}`, "list", `holds:${LOT}`]);
});

test("runDispatchRequestPoll: one poll sends at most one wave of a lot", async () => {
  const other = { ...request("r3"), lot_id: OTHER_LOT };
  const { calls, deps } = pollDeps({ requests: [lotRequest("r1"), lotRequest("r2"), other] });
  await runDispatchRequestPoll(deps);
  expect(calls).toEqual([
    "list",
    `holds:${LOT}`,
    `dispatch:${LOT}`,
    "resolve:r1",
    `holds:${OTHER_LOT}`,
    `dispatch:${OTHER_LOT}`,
    "resolve:r3"
  ]);
});

/** A list route that refuses each signed list, then never answers the read that follows. */
function refusingThenSilent() {
  let asked = 0;
  return () => (asked++ % 2 === 0 ? Response.json({ code: "lot_execution_unproven" }, { status: 401 }) : never());
}

test.each<[string, "list" | "resolve", () => Response | Promise<Response>, boolean]>([
  ["a list that never answers", "list", never, false],
  [
    "a list whose body never ends",
    "list",
    () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("{")) })),
    false
  ],
  ["a default list that never answers after a refused proof", "list", refusingThenSilent(), true],
  ["a resolve that never answers", "resolve", never, false]
])("%s frees the request poller at its deadline, and the next poll runs", async (_name, hung, respond, proving) => {
  const asked: string[] = [];
  const stub = Bun.serve({
    port: 0,
    idleTimeout: 30,
    fetch: (req) => {
      const route = new URL(req.url).pathname.split("/").at(-1)!;
      asked.push(route);
      if (route === "health") return Response.json({ dispatch_request_lots: 1 });
      return route === hung ? respond() : Response.json({ requests: [request("r1")] });
    }
  });
  const deps = { endpoint: { url: `http://127.0.0.1:${stub.port}`, token: null }, timeoutMs: 100 };
  const window = proving ? () => ({}) as never : null;
  const reported: string[] = [];
  const poll = createDispatchRequestPoller({
    run: () =>
      runDispatchRequestPoll({
        list: () => fetchDispatchRequests("k", deps, window),
        inFlight: () => false,
        holds: async () => false,
        dispatch: async () => ({ sent: false, reason: "empty-queue" }),
        resolve: (id, outcome) => resolveDispatchRequest(id, outcome, deps),
        reportError: (message) => reported.push(message)
      }),
    reportFailure: (e) => reported.push((e as Error).name)
  });
  try {
    await reachedWithin(poll(), "the first poll", 1000);
    await reachedWithin(poll(), "the next poll", 1000);
    const unresolved = "dispatch request r1 could not be resolved";
    const onePoll = proving ? ["health", "list", "list"] : ["list"];
    expect([asked, reported]).toEqual(
      hung === "list"
        ? [[...onePoll, ...onePoll], ["TimeoutError"]]
        : [["list", "resolve", "list", "resolve"], [unresolved, unresolved]]
    );
  } finally {
    stub.stop(true);
  }
});

test("with no deadline given, a list and a resolve each get more than a second and less than the watch interval", async () => {
  const fetchFn = (async () => Response.json({ requests: [] })) as unknown as typeof fetch;
  const deps = { endpoint: { url: "http://x", token: null }, fetchFn };
  const timers = spyOn(AbortSignal, "timeout");
  try {
    await fetchDispatchRequests("k", deps);
    await resolveDispatchRequest("r1", { cards: [], note: "" }, deps);
    const delays = timers.mock.calls.map((call) => call[0]);
    expect(delays).toHaveLength(2);
    for (const delay of delays) {
      expect(delay).toBeGreaterThan(1_000);
      expect(delay).toBeLessThan(20_000);
    }
  } finally {
    timers.mockRestore();
  }
});

test("runDispatchRequestPoll: a lot found in flight is not dispatched later in the same poll, whatever ends meanwhile", async () => {
  let flying = true;
  const { calls, deps } = pollDeps({
    requests: [lotRequest("r1"), { ...request("r2"), lot_id: OTHER_LOT }, lotRequest("r3")]
  });
  await runDispatchRequestPoll({
    ...deps,
    inFlight: (lotId) => lotId === LOT && flying,
    dispatch: async (lotId) => {
      flying = false;
      return deps.dispatch(lotId);
    }
  });
  expect(calls).toEqual(["list", `holds:${LOT}`, `holds:${OTHER_LOT}`, `dispatch:${OTHER_LOT}`, "resolve:r2"]);
});
