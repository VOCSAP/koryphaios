// Which lot gestures the Workflow lane offers in each execution state, and how
// the picker tells two lots of the same name apart.
import { lotWhen } from "../desktop/src/renderer/src/lot-when.ts";
import { expect, mock, test } from "bun:test";
import type { RoadmapItem, RoadmapLot, RoadmapLotState } from "../desktop/src/shared/types";
import * as workflow from "../desktop/src/shared/workflow.ts";

// bun does not resolve the tsconfig-only `@shared/*` alias from the repo root.
mock.module("@shared/workflow", () => ({ ...workflow }));

const {
  effectiveLotId,
  lotBranchCount,
  lotBranchView,
  lotColorOf,
  lotMobileNotices,
  lotsToRead,
  LOT_MOBILE_READ_CAP,
  lotExec,
  lotGates,
  lotLabels,
  lotRefusalKey,
  lotUnshared,
  lotWavesWithout,
  namedLotOf,
} = await import("../desktop/src/renderer/src/lot-lane");

const NOTHING = { waiting: 0, blocked: 0, unknown: false, unreadable: 0 };
const journal = (over: Record<string, unknown> = {}) =>
  ({ unshared: [{ project_key: "k", lot_id: "L1", waiting: 2, blocked: 1 }], unshared_total: 1, ...over }) as never;

test.each<[string, Parameters<typeof lotUnshared>[0], string, Partial<typeof NOTHING>]>([
  ["a broker without offline lots", undefined, "L1", {}],
  ["an unreadable offline status", "unreadable", "L1", {}],
  ["a broker that tells no count", {} as never, "L1", {}],
  ["a lot with entries", journal(), "L1", { waiting: 2, blocked: 1 }],
  ["a lot with none", journal(), "L2", {}],
  ["a lot a cut list does not name", journal({ unshared_truncated: true }), "L2", { unknown: true }],
  ["a lot a cut list names", journal({ unshared_truncated: true }), "L1", { waiting: 2, blocked: 1 }],
  ["entries no lot counts", journal({ unshared_unreadable: 3 }), "L2", { unreadable: 3 }]
])("what is told of the journal for %s", (_what, offline, lotId, told) => {
  expect(lotUnshared(offline, lotId)).toEqual({ ...NOTHING, ...told });
});

function lot(id: string, over: Partial<RoadmapLot> = {}): RoadmapLot {
  return {
    id,
    project_key: "k",
    name: id,
    created_by: "op",
    created_at: "2026-11-27T10:00:00.000Z",
    closed_at: null,
    color: 0,
    ...over,
  };
}

function state(execution: RoadmapLotState["execution"]): RoadmapLotState {
  return { lot_id: "L", closed_epoch: 0, execution, open_sends: [], queue: [], queue_rev: 1 };
}

function running(over: Partial<NonNullable<RoadmapLotState["execution"]>> = {}): RoadmapLotState["execution"] {
  return {
    epoch: 3,
    state: "running",
    group_id: "g",
    controller_peer_id: "lead-here",
    started_at: "2026-11-29T10:00:00.000Z",
    interrupted_at: null,
    interrupted_reason: null,
    own: true,
    ...over,
  };
}

function card(id: string, over: Partial<RoadmapItem> = {}): RoadmapItem {
  return {
    id,
    project_key: "k",
    kind: "feature",
    title: id,
    description: "",
    rationale: "",
    context: "",
    priority: "could",
    value: "medium",
    effort: "medium",
    status: "planned",
    tags: [],
    depends_on: [],
    created_by: "deck",
    updated_by: "deck",
    created_at: "2026-01-01",
    updated_at: "2026-01-01",
    deleted_at: null,
    queue: null,
    locked: false,
    locked_by: null,
    locked_at: null,
    ...over,
  } as RoadmapItem;
}

const LEADS = ["lead-here"];

// Mutation: `leadPeerIds.includes(...)` replaced by `true` reports another window's execution as held here.
test("an execution held by this operator through another window's lead is 'elsewhere', not 'here'", () => {
  expect(lotExec(state(running()), LEADS)).toBe("here");
  expect(lotExec(state(running({ controller_peer_id: "lead-of-window-2" })), LEADS)).toBe("elsewhere");
  expect(lotExec(state(running({ own: false })), LEADS)).toBe("other");
  expect(lotExec(state(running({ state: "interrupted" })), LEADS)).toBe("interrupted");
  expect(lotExec(state(null), LEADS)).toBe("none");
});

// Mutation: dropping `!foreign` from `order` lets this window reorder another operator's lot.
test("another operator's execution disables ordering, sending and deleting, whatever the replica says", () => {
  const g = lotGates({ state: state(running({ own: false })), leadPeerIds: LEADS, writable: true, hasLead: true });
  expect([g.order, g.dispatch, g.deleteLot, g.closeExecution, g.resume]).toEqual([false, false, false, false, false]);
});

// Mutation: `own` dropped from `resume` offers to take over another operator's interrupted execution.
test("only this operator's interrupted execution can be resumed, and only with a lead to hand it to", () => {
  const mine = state(running({ state: "interrupted" }));
  expect(lotGates({ state: mine, leadPeerIds: LEADS, writable: true, hasLead: true }).resume).toBe(true);
  expect(lotGates({ state: mine, leadPeerIds: LEADS, writable: true, hasLead: false }).resume).toBe(false);
  const theirs = state(running({ state: "interrupted", own: false }));
  expect(lotGates({ state: theirs, leadPeerIds: LEADS, writable: true, hasLead: true }).resume).toBe(false);
  expect(lotGates({ state: mine, leadPeerIds: LEADS, writable: true, hasLead: true }).dispatch).toBe(false);
});

// Mutation: `writable &&` dropped from any gate leaves a write control live on a replica.
test("a read-only replica offers no write gesture at all", () => {
  const g = lotGates({ state: state(running()), leadPeerIds: LEADS, writable: false, hasLead: true });
  const send = { card_id: "c", epoch: 3, mode: "wave" as const, target_peer_id: "p", sent_at: "", claimed_at: null, own: true };
  expect([g.order, g.dispatch, g.closeExecution, g.deleteLot, g.removeSend(send)]).toEqual([false, false, false, false, false]);
});

test("an execution running in another window of this operator can be neither sent nor closed from here", () => {
  const g = lotGates({
    state: state(running({ controller_peer_id: "lead-of-window-2" })),
    leadPeerIds: LEADS,
    writable: true,
    hasLead: true,
  });
  expect([g.dispatch, g.closeExecution, g.order]).toEqual([false, false, true]);
});

test.each([
  ["no execution", null],
  ["its own running execution", running()],
  ["its own interrupted execution", running({ state: "interrupted" })],
])("a quarantined lot with %s takes no send nor resume, every other gesture standing", (_name, execution) => {
  const mine = { card_id: "c", epoch: 3, mode: "wave" as const, target_peer_id: "p", sent_at: "", claimed_at: null, own: true };
  const gatesOf = (s: RoadmapLotState) => {
    const g = lotGates({ state: s, leadPeerIds: LEADS, writable: true, hasLead: true });
    return { dispatch: g.dispatch, resume: g.resume, kept: [g.order, g.closeExecution, g.deleteLot, g.removeSend(mine)] };
  };
  const free = gatesOf(state(execution));
  expect(free.dispatch || free.resume).toBe(true);
  const held = gatesOf({ ...state(execution), branches: branches({ quarantined: true }) });
  expect(held).toEqual({ dispatch: false, resume: false, kept: free.kept });
});

// One row per execution state: each gate's every operand is read by at least one row.
// Mutations: `dispatch` forced false; dispatch limited to 'here' (the first send impossible);
// `writable` dropped from resume; 'interrupted' dropped from closeExecution; `send.own` or
// `!foreign` dropped from removeSend; `foreign` reduced to exec === 'other'.
test("each execution state offers exactly its gestures", () => {
  const mine = { card_id: "c", epoch: 3, mode: "wave" as const, target_peer_id: "p", sent_at: "", claimed_at: null, own: true };
  const theirs = { ...mine, own: false };
  const row = (s: RoadmapLotState, writable = true) => {
    const g = lotGates({ state: s, leadPeerIds: LEADS, writable, hasLead: true });
    return {
      order: g.order,
      dispatch: g.dispatch,
      resume: g.resume,
      close: g.closeExecution,
      del: g.deleteLot,
      removeMine: g.removeSend(mine),
      removeTheirs: g.removeSend(theirs),
    };
  };
  const all = (v: boolean) => ({ order: v, dispatch: v, resume: v, close: v, del: v, removeMine: v, removeTheirs: v });
  expect(row(state(null))).toEqual({ ...all(false), order: true, dispatch: true, del: true, removeMine: true });
  expect(row(state(running()))).toEqual({ ...all(false), order: true, dispatch: true, close: true, del: true, removeMine: true });
  expect(row(state(running({ state: "interrupted" })))).toEqual({ ...all(false), order: true, resume: true, close: true, del: true, removeMine: true });
  expect(row(state(running({ state: "interrupted" })), false)).toEqual(all(false));
  expect(row(state(running({ state: "interrupted", own: false })))).toEqual(all(false));
  expect(row(state(running({ own: false })))).toEqual(all(false));
});

// Mutation: `effectiveLotId` returning `selected` unconditionally keeps a deleted lot in the lane.
test("a selected lot that was closed or vanished falls back to the default queue", () => {
  expect(effectiveLotId("a", [lot("a")])).toBe("a");
  expect(effectiveLotId("a", [lot("a", { closed_at: "2026-11-29T00:00:00Z", color: null })])).toBe("default");
  expect(effectiveLotId("gone", [lot("a")])).toBe("default");
});

// Mutation: the suffix always null renders two indistinguishable entries.
test("two open lots of the same name get a date suffix, a unique name none, a closed homonym does not count", () => {
  const labels = lotLabels(
    [
      lot("a", { name: "Sprint", created_at: "2026-11-01T10:00:00.000Z" }),
      lot("b", { name: "Sprint", created_at: "2026-11-27T10:00:00.000Z" }),
      lot("c", { name: "Solo" }),
      lot("d", { name: "Solo", closed_at: "2026-11-28T00:00:00Z", color: null }),
    ],
    "ja-JP",
  );
  expect(labels.get("a")?.suffix).toMatch(/^11月\d{1,2}日$/);
  expect(labels.get("a")?.suffix).not.toBe(labels.get("b")?.suffix);
  expect(labels.get("c")?.suffix).toBeNull();
  expect(labels.has("d")).toBe(false);
});

test("two homonyms created the same day are told apart by the time", () => {
  const labels = lotLabels(
    [
      lot("a", { name: "X", created_at: "2026-11-27T12:00:00.000Z" }),
      lot("b", { name: "X", created_at: "2026-11-27T12:30:00.000Z" }),
    ],
    "ja-JP",
  );
  expect(labels.get("a")?.suffix).not.toBe(labels.get("b")?.suffix);
  expect(labels.get("a")?.suffix).toMatch(/^11月\d{1,2}日\D*\d{2}:\d{2}$/);
});

// Mutation: dropping the `closed_at === null` check paints a closed lot's cards.
test("a card of a closed lot has no colour, a card of the default queue none either", () => {
  // The closed lot keeps a slot here on purpose: the closure, not the slot, decides.
  const lots = [lot("open", { color: 5 }), lot("shut", { closed_at: "2026-11-29T00:00:00Z", color: 6 })];
  expect(lotColorOf(card("1", { lot_id: "open" }), lots)).toBe(5);
  expect(lotColorOf(card("2", { lot_id: "shut" }), lots)).toBeNull();
  expect(lotColorOf(card("3", { lot_id: "default" }), lots)).toBeNull();
  expect(lotColorOf(card("4", { lot_id: null }), lots)).toBeNull();
  expect(namedLotOf(card("5", { lot_id: "default" }))).toBeNull();
});

test("taking a card out of a lot's queue drops the wave it leaves empty", () => {
  const items = [card("a", { queue: 1 }), card("b", { queue: 2 }), card("c", { queue: 2 }), card("d", { queue: 3 })];
  expect(lotWavesWithout(items, "a")).toEqual([["b", "c"], ["d"]]);
  expect(lotWavesWithout(items, "b")).toEqual([["a"], ["c"], ["d"]]);
});

test("a refusal code reads its own locale key", () => {
  expect(lotRefusalKey("lot_directive")).toBe("roadmap.lot.refused.lot_directive");
  expect(lotRefusalKey("branches_awaiting")).toBe("roadmap.lot.refused.branches_awaiting");
  expect(lotRefusalKey("lot_quarantined")).toBe("roadmap.lot.refused.lot_quarantined");
  expect(lotRefusalKey("lot_executions_full")).toBe("roadmap.lot.refused.lot_executions_full");
});

function branches(over: Partial<NonNullable<RoadmapLotState["branches"]>> = {}): NonNullable<RoadmapLotState["branches"]> {
  return {
    concurrent: ["run-a", "run-b"],
    concurrent_total: 2,
    awaiting: [],
    awaiting_total: 0,
    foreign: [{ execution_ref: "run-b", origin_broker_id: "foreign-broker-01" }],
    foreign_total: 1,
    digest: "ab".repeat(32),
    confirmed: false,
    suspended: true,
    ...over,
  };
}

const awaiting = { awaiting: ["run-c"], awaiting_total: 1 };

test.each<[string, string, string, RoadmapLotState["branches"]]>([
  ["no branches", "none", "none", undefined],
  ["an unconfirmed foreign execution", "confirm", "remote", branches()],
  ["an open foreign execution that suspends nothing yet", "confirm", "remote", branches({ concurrent: [], concurrent_total: 0, suspended: false })],
  ["a concurrent list alone cut", "confirm", "remote", branches({ concurrent_total: 40 })],
  ["confirmed branches", "none", "none", branches({ confirmed: true, suspended: false })],
  ["no foreign execution", "none", "none", branches({ foreign: [], foreign_total: 0 })],
  ["more foreign executions than listed", "truncated", "truncated", branches({ foreign_total: 33 })],
  ["an execution awaiting its facts", "awaiting", "awaiting", branches(awaiting)],
  ["a quarantine over awaiting and unconfirmed executions", "quarantined", "quarantined", branches({ ...awaiting, quarantined: true })],
  ["a quarantine over confirmed branches", "quarantined", "quarantined", branches({ confirmed: true, quarantined: true })],
  ["an execution awaiting its facts beside confirmed ones", "awaiting", "awaiting", branches({ ...awaiting, confirmed: true })],
])("a lot with %s offers %s in the Deck and %s on a remote client", (_name, deck, remote, told) => {
  expect([lotBranchView(told, false), lotBranchView(told, true)] as string[]).toEqual([deck, remote]);
});

test("a branch chip counts the broker's totals, not the length of a list it cut", () => {
  expect(lotBranchCount("truncated", branches({ foreign_total: 33 })), "a cut foreign list").toBe(33);
  expect(lotBranchCount("remote", branches({ foreign_total: 4 })), "foreign executions").toBe(4);
  expect(lotBranchCount("awaiting", branches({ ...awaiting, awaiting_total: 7, foreign_total: 2 })), "awaiting executions").toBe(7);
});

function listCard(id: string, lotId: string | null): RoadmapItem {
  return { id, title: id, status: "planned", lot_id: lotId } as unknown as RoadmapItem;
}

test("the phone reads the open lots holding a card of the list and those a conflict names, in the lot list's order", () => {
  const lots = [lot("A"), lot("B"), lot("C", { closed_at: "2026-12-01T00:00:00.000Z", color: null }), lot("D"), lot("E")];
  const read = lotsToRead(lots, [listCard("c1", "B"), listCard("c2", "C"), listCard("c3", null)], ["E", "C"]);
  expect(read, "a closed lot is never read, even with a card or a conflict").toEqual({ ids: ["B", "E"], more: 0 });
});

test("past the cap the phone reads the first lots and counts the rest for the Deck", () => {
  const lots = Array.from({ length: LOT_MOBILE_READ_CAP + 3 }, (_, i) => lot(`L${i}`));
  const read = lotsToRead(lots, lots.map((l) => listCard(`c-${l.id}`, l.id)), []);
  expect(read.ids).toEqual(lots.slice(0, LOT_MOBILE_READ_CAP).map((l) => l.id));
  expect(read.more).toBe(3);
});

function lotState(over: Partial<RoadmapLotState>): RoadmapLotState {
  return { lot_id: "L", closed_epoch: 0, execution: null, open_sends: [], queue: [], queue_rev: 1, ...over };
}

test("a quiet lot and a lot still loading tell nothing; branches, cards done elsewhere and a failed read are told", () => {
  const reads = new Map([
    ["quiet", lotState({ branches: branches({ confirmed: true }), done_elsewhere: [] })],
    ["branched", lotState({ branches: branches() })],
    ["finished", lotState({ done_elsewhere: [{ card_id: "c9", status: "archived" }] })],
    ["failed", "unreadable" as const],
  ]);
  const notices = lotMobileNotices(["quiet", "loading", "branched", "finished", "failed"], reads, true);
  expect(notices.map((n) => [n.lotId, n.read, n.view])).toEqual([
    ["branched", "ok", "remote"],
    ["finished", "ok", "none"],
    ["failed", "unreadable", "none"],
  ]);
  expect(notices[1]!.doneElsewhere).toEqual([{ card_id: "c9", status: "archived" }]);
});

test("a lot instant reads as a day and a time, not as the ISO text", () => {
  const iso = "2026-12-15T09:05:00.000Z";
  const at = new Date(iso);
  const part = (n: number) => String(n).padStart(2, "0");
  const expected = new RegExp(`^${at.getDate()}\\D+Dec(?![a-z])\\D+${part(at.getHours())}\\D+${part(at.getMinutes())}$`);
  expect(lotWhen(iso, "en-GB")).toMatch(expected);
  expect(lotWhen("not a date", "en-GB")).toBe("not a date");
});
