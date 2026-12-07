// The Workflow view of a named lot: every write of a named lot goes through the
// lot gestures with the lane's own lot, and each refusal reads its own message.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Root } from "../desktop/tests-support/react-test-harness"; // type-only: erased, no runtime resolution
import type { RoadmapItem, RoadmapLot, RoadmapLotState } from "../desktop/src/shared/types";
import { mockStore, storeMockStubs } from "./_store-mock";
import * as workflow from "../desktop/src/shared/workflow.ts";
import en from "../desktop/locales/en.json";
import fr from "../desktop/locales/fr.json";

// bun does not resolve the tsconfig-only `@shared/*` alias from the repo root.
mock.module("@shared/workflow", () => ({ ...workflow }));
const { queueSourceOf } = workflow;

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const { act, React, createRoot, create } = await import("../desktop/tests-support/react-test-harness");

interface FakeDeckState {
  dict: Record<string, string>;
  config: { locale: string } | null;
  remote: boolean;
  toasts: [string, string | undefined, unknown][];
  showToast(key: string, variant?: string, opts?: unknown): boolean;
  roadmapSync: { status: { mode: string; lot_offline?: unknown }; host?: string };
}

const fakeUseDeck = create<FakeDeckState>((set) => ({
  dict: {},
  config: null,
  remote: false,
  toasts: [],
  roadmapSync: { status: { mode: "local" } },
  showToast: (key, variant, opts) => {
    set((s) => ({ toasts: [...s.toasts, [key, variant, opts]] }));
    return true;
  },
}));

mockStore({ useDeck: fakeUseDeck, ...storeMockStubs });

const { useLotLane } = await import("../desktop/src/renderer/src/components/WorkflowLot");
const { GLYPH_BADGES } = await import("../desktop/src/renderer/src/components/icons");

function card(id: string, over: Partial<RoadmapItem> = {}): RoadmapItem {
  return {
    id,
    project_key: "k",
    kind: "feature",
    title: `${id} title`,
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

function lot(id: string, over: Partial<RoadmapLot> = {}): RoadmapLot {
  return {
    id,
    project_key: "k",
    name: `${id} name`,
    created_by: "op",
    created_at: "2026-11-27T10:00:00.000Z",
    closed_at: null,
    color: 2,
    ...over,
  };
}

const EXECUTION_HERE: RoadmapLotState["execution"] = {
  epoch: 5,
  state: "running",
  group_id: "g",
  controller_peer_id: "lead-1",
  started_at: "2026-11-29T10:00:00.000Z",
  interrupted_at: null,
  interrupted_reason: null,
  own: true,
};

type Call = [string, ...unknown[]];

interface Fake {
  lots: RoadmapLot[];
  writable: boolean;
  state: RoadmapLotState;
  calls: Call[];
  answers: Record<string, unknown[]>;
}

let fake: Fake;

function answer(name: string, fallback: unknown): unknown {
  const queued = fake.answers[name];
  return queued && queued.length > 0 ? queued.shift() : fallback;
}

function installApi(): void {
  const rec =
    (name: string, fallback: () => unknown) =>
    async (...args: unknown[]): Promise<unknown> => {
      fake.calls.push([name, ...args]);
      return answer(name, fallback());
    };
  (window as unknown as { api: unknown }).api = {
    roadmapLotList: async () => answer("roadmapLotList", { ok: true, lots: fake.lots, writable: fake.writable }),
    roadmapLotState: rec("roadmapLotState", () => ({ ok: true, state: fake.state })),
    roadmapLotOrder: rec("roadmapLotOrder", () => ({ ok: true, queueRev: 9, items: [] })),
    roadmapLotMove: rec("roadmapLotMove", () => ({ ok: true, items: [] })),
    roadmapLotDelete: rec("roadmapLotDelete", () => ({ ok: true, lot: fake.lots[0], released: ["a", "b"] })),
    roadmapLotCloseExecution: rec("roadmapLotCloseExecution", () => ({ ok: true, settled: [] })),
    roadmapLotResume: rec("roadmapLotResume", () => ({ ok: true, epoch: 6 })),
    roadmapLotRemoveSend: rec("roadmapLotRemoveSend", () => ({ ok: true, settled: 1 })),
    roadmapLotConfirmBranch: rec("roadmapLotConfirmBranch", () => ({ ok: true, digest: DIGEST })),
    roadmapLotCreate: rec("roadmapLotCreate", () => {
      const created = lot("new", { name: "Fresh" });
      fake.lots = [...fake.lots, created];
      return { ok: true, lot: created };
    }),
    roadmapLotRename: rec("roadmapLotRename", () => ({ ok: true, lot: fake.lots[0] })),
    roadmapLotDispatch: rec("roadmapLotDispatch", () => ({ sent: true, delivery: "sent", dispatched: [], notSent: [] })),
    reportError: () => {},
  };
}

let container: HTMLDivElement;
let root: Root;
let lane: ReturnType<typeof useLotLane>;
const defaults: Call[] = [];

let onCommit: (() => void) | null = null;

function Harness({ items }: { items: RoadmapItem[] }): React.JSX.Element {
  React.useLayoutEffect(() => onCommit?.());
  lane = useLotLane({
    queue: queueSourceOf(items),
    refresh: async () => {},
    hasLead: true,
    leadPeerIds: ["lead-1"],
    defaultReorder: async (ids, waves) => void defaults.push(["reorder", ids, waves]),
    defaultDispatch: async () => void defaults.push(["dispatch"]),
    defaultAppend: async (item) => void defaults.push(["append", item.id]),
    defaultRemove: async (item) => void defaults.push(["remove", item.id]),
  });
  return React.createElement(
    "div",
    null,
    React.createElement("div", { className: "h-start" }, lane.headStart),
    React.createElement("div", { className: "h-actions" }, lane.headActions),
    React.createElement("div", { className: "h-band" }, lane.band),
    React.createElement("div", { className: "h-node-y" }, lane.elsewhereBadge("y")),
    React.createElement(
      "div",
      { className: "h-glyphs" },
      React.createElement("span", null, GLYPH_BADGES.checkboxOn),
      React.createElement("span", null, GLYPH_BADGES.archive),
    ),
    lane.overlays,
  );
}

const ITEMS = [card("a", { queue: 1 }), card("x", { lot_id: "L1" }), card("y", { lot_id: "L1" })];

async function mount(items: RoadmapItem[] = ITEMS): Promise<void> {
  await act(async () => {
    root.render(React.createElement(Harness, { items }));
  });
}

async function click(el: Element | null | undefined): Promise<void> {
  if (!el) throw new Error("nothing to click");
  await act(async () => {
    (el as HTMLElement).click();
  });
}

function buttonWith(text: string, scope: ParentNode = document): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.textContent ?? "").includes(text));
}

async function selectLot(name: string): Promise<void> {
  await click(container.querySelector(".wf-lot-trigger"));
  await click(buttonWith(name));
}

beforeEach(() => {
  fake = {
    lots: [lot("L1"), lot("L2", { color: 4 })],
    writable: true,
    state: { lot_id: "L1", closed_epoch: 0, execution: null, open_sends: [], queue: [], queue_rev: 7 },
    calls: [],
    answers: {},
  };
  defaults.length = 0;
  onCommit = null;
  fakeUseDeck.setState({ toasts: [], dict: {}, config: null, remote: false, roadmapSync: { status: { mode: "local" } } });
  installApi();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

const toastKeys = (): string[] => fakeUseDeck.getState().toasts.map((t) => t[0]);

const JOURNAL_WORDS = {
  "roadmap.lot.unshared.waiting": "waiting {count}",
  "roadmap.lot.unshared.waitingHint": "written on {host}",
  "roadmap.lot.unshared.blocked": "blocked {count}",
  "roadmap.lot.unshared.blockedHint": "held on {host}",
  "roadmap.lot.unshared.unknown": "unknown",
  "roadmap.lot.unshared.unknownHint": "cut by {host}",
  "roadmap.lot.unshared.unreadable": "unreadable {count}",
  "roadmap.lot.unshared.unreadableHint": "unread on {host}",
};
const line = (lot_id: string, waiting: number, blocked: number) => ({ project_key: "k", lot_id, waiting, blocked });
const counted = (over: Record<string, unknown>): void =>
  fakeUseDeck.setState({ dict: JOURNAL_WORDS, roadmapSync: { status: { mode: "replica", lot_offline: over }, host: "DESK-1" } });
const journalBadges = (): [string, string, boolean][] =>
  [...container.querySelectorAll(".h-actions .wf-lot-state")].map((el) => [
    (el.textContent ?? "").trim(),
    el.getAttribute("title") ?? "",
    el.classList.contains("is-interrupted"),
  ]);

test("the lane header counts the journal entries of the shown lot, the default queue included", async () => {
  counted({ unshared: [line("L1", 0, 1), line("default", 2, 0)] });
  await mount();
  expect(journalBadges()).toEqual([["waiting 2", "written on DESK-1", false]]);
  await selectLot("L1 name");
  expect(journalBadges()).toEqual([["blocked 1", "held on DESK-1", true]]);
  await selectLot("L2 name");
  expect(journalBadges()).toEqual([]);
});

test("a lot with both kinds says both, and what a cut list and unreadable entries leave untold is said", async () => {
  counted({ unshared: [line("L1", 3, 2)], unshared_truncated: true, unshared_unreadable: 4 });
  await mount();
  await selectLot("L1 name");
  expect(journalBadges().map(([text]) => text)).toEqual(["waiting 3", "blocked 2", "unreadable 4"]);
  await selectLot("L2 name");
  expect(journalBadges()).toEqual([
    ["unknown", "cut by DESK-1", false],
    ["unreadable 4", "unread on DESK-1", true],
  ]);
});

// Mutation: `if (!named) return defaultReorder(...)` turned into an unconditional default path
// sends a named lot's order to the default queue, which the broker refuses.
test("a reorder of a named lot goes to that lot's order under the queue_rev just read", async () => {
  await mount();
  await selectLot("L1 name");
  await act(async () => {
    await lane.reorder(["x", "y"], [["x"], ["y"]]);
  });
  expect(fake.calls.filter((c) => c[0] === "roadmapLotOrder")).toEqual([["roadmapLotOrder", "L1", [["x"], ["y"]], 7]]);
  expect(defaults).toEqual([]);
});

// Mutation: the lot of `reorder` read from the selection instead of the lane's effective lot
// writes into a closed lot hidden from the operator.
test("once the selected lot is closed the lane is the default queue again, and so is its reorder", async () => {
  await mount();
  await selectLot("L1 name");
  fake.lots = [lot("L1", { closed_at: "2026-11-29T12:00:00Z", color: null }), lot("L2")];
  await mount([...ITEMS]);
  expect(lane.lotId).toBe("default");
  await act(async () => {
    await lane.reorder(["a"], [["a"]]);
  });
  expect(fake.calls.some((c) => c[0] === "roadmapLotOrder")).toBe(false);
  expect(defaults).toEqual([["reorder", ["a"], [["a"]]]]);
});

// Mutation: the send branch testing the selection (`selected === WF_DEFAULT_LOT_ID`) instead of
// the lane's effective lot sends a lot the operator has just closed.
test("once the selected lot is closed the lane's send goes through the default queue", async () => {
  await mount();
  await selectLot("L1 name");
  fake.lots = [lot("L1", { closed_at: "2026-11-29T12:00:00Z", color: null }), lot("L2")];
  await mount([...ITEMS]);
  expect(lane.lotId).toBe("default");
  await act(async () => {
    await lane.dispatch();
  });
  expect(fake.calls.some((c) => c[0] === "roadmapLotDispatch")).toBe(false);
  expect(defaults).toEqual([["dispatch"]]);
});

// Mutation: `defaultAppend(item)` called for every card puts a named lot's card in the default queue.
test("adding a card of a named lot to the queue appends it to its own lot", async () => {
  await mount();
  await act(async () => {
    await lane.appendToQueue(ITEMS[1]!);
  });
  expect(fake.calls).toContainEqual(["roadmapLotOrder", "L1", [["x"]], 7]);
  expect(defaults).toEqual([]);
});

test("adding a card already queued in its lot writes nothing and says so", async () => {
  fake.state = { ...fake.state, queue: [{ card_id: "x", queue: 1, content_rev: 1, dispatch_state_tag: "t" }] };
  await mount();
  await act(async () => {
    await lane.appendToQueue(ITEMS[1]!);
  });
  expect(fake.calls.some((c) => c[0] === "roadmapLotOrder")).toBe(false);
  expect(toastKeys()).toContain("roadmap.lot.alreadyQueued");
});

// Mutation: a generic toast key in place of `lotRefusalKey(r.code)` shows a misleading
// "modified meanwhile" message on a directive.
test("a directive refused by a lot reads the directive refusal, not a generic failure", async () => {
  fake.answers.roadmapLotMove = [{ ok: false, code: "lot_directive" }];
  await mount();
  const entry = lane.moveEntry(card("d", { kind: "directive" }), 10, 10, false);
  await act(async () => {
    entry!.onSelect();
  });
  await click(buttonWith("L1 name"));
  expect(fake.calls.filter((c) => c[0] === "roadmapLotMove")).toEqual([["roadmapLotMove", ["d"], null, "L1"]]);
  expect(toastKeys()).toContain("roadmap.lot.refused.lot_directive");
});

// Mutation: `closeExecution(ids)` replaced by `closeExecution()` on "Close anyway" loops on the refusal.
test("a close refused for open sends lists their titles and 'close anyway' confirms exactly those cards", async () => {
  fake.state = { ...fake.state, execution: EXECUTION_HERE };
  fake.answers.roadmapLotCloseExecution = [{ ok: false, code: "lot_execution_open_sends", openCardIds: ["x", "gone-card-id"] }];
  await mount();
  await selectLot("L1 name");
  await click(buttonWith("roadmap.lot.closeExecution", container.querySelector(".h-actions")!));
  const details = [...document.querySelectorAll(".confirm-details li")].map((li) => li.textContent);
  expect(details).toEqual(["x title", "gone-car"]);
  await click(buttonWith("roadmap.lot.closeAnyway"));
  expect(fake.calls.filter((c) => c[0] === "roadmapLotCloseExecution")).toEqual([
    ["roadmapLotCloseExecution", "L1", 5, undefined],
    ["roadmapLotCloseExecution", "L1", 5, ["x", "gone-card-id"]],
  ]);
});

test("deleting a lot asks first, closes it, and puts the lane back on the default queue", async () => {
  await mount();
  await selectLot("L1 name");
  await click(buttonWith("roadmap.lot.delete", container.querySelector(".h-actions")!));
  expect(fake.calls.some((c) => c[0] === "roadmapLotDelete")).toBe(false);
  await click(buttonWith("roadmap.lot.deleteConfirm"));
  expect(fake.calls.filter((c) => c[0] === "roadmapLotDelete")).toEqual([["roadmapLotDelete", "L1"]]);
  expect(lane.lotId).toBe("default");
  expect(toastKeys()).toContain("roadmap.lot.deleted");
});

// Mutation: dropping `writable &&` from the delete gate leaves Delete live on a replica.
test("on a read-only replica Delete and New lot are disabled", async () => {
  fake.writable = false;
  await mount();
  await selectLot("L1 name");
  expect(buttonWith("roadmap.lot.delete", container.querySelector(".h-actions")!)?.disabled).toBe(true);
  await click(container.querySelector(".wf-lot-trigger"));
  expect(buttonWith("roadmap.lot.create")?.disabled).toBe(true);
});

test("an open send lists its card with a Remove that sets aside exactly that send", async () => {
  fake.state = {
    ...fake.state,
    execution: EXECUTION_HERE,
    open_sends: [{ card_id: "x", epoch: 5, mode: "wave", target_peer_id: "peer-7", sent_at: "2026-11-29T10:05:00Z", claimed_at: null, own: true }],
  };
  await mount();
  await selectLot("L1 name");
  const band = container.querySelector(".h-band")!;
  expect(band.querySelector(".wf-send-title")?.textContent).toBe("x title");
  await click(buttonWith("roadmap.lot.removeSend", band));
  expect(fake.calls.filter((c) => c[0] === "roadmapLotRemoveSend")).toEqual([["roadmapLotRemoveSend", "L1", 5, "x"]]);
});

test("an open send reads its sending time in the digits of the configured locale", async () => {
  fakeUseDeck.setState({ config: { locale: "ar-EG" } });
  fake.state = {
    ...fake.state,
    execution: EXECUTION_HERE,
    open_sends: [{ card_id: "x", epoch: 5, mode: "wave", target_peer_id: "peer-ar", sent_at: "2026-11-29T10:05:00Z", claimed_at: null, own: true }],
  };
  await mount();
  await selectLot("L1 name");
  const said = (container.querySelector(".h-band .wf-send-meta")?.textContent ?? "").replace("peer-ar", "");
  expect([/[0-9]/.test(said), /\p{Nd}{2}\D+\p{Nd}{2}/u.test(said)]).toEqual([false, true]);
});

const sendTo = (card_id: string, own: boolean) => ({
  card_id,
  epoch: 5,
  mode: "wave" as const,
  target_peer_id: "peer-7",
  sent_at: "2026-11-29T10:05:00Z",
  claimed_at: null,
  own,
});

test("the line of a send whose card is done elsewhere says which way, and keeps the Remove it had", async () => {
  fake.state = {
    ...fake.state,
    execution: EXECUTION_HERE,
    open_sends: [sendTo("x", true), sendTo("y", false), sendTo("a", true)],
    done_elsewhere: [
      { card_id: "x", status: "done" },
      { card_id: "y", status: "archived" },
    ],
  };
  await mount();
  await selectLot("L1 name");
  const lines = [...container.querySelectorAll(".h-band .wf-send")];
  const said = lines.map((line) => {
    const chip = line.querySelector(".wf-elsewhere");
    return [chip?.textContent?.trim(), chip?.getAttribute("title"), chip?.classList.contains("rm-badge-status-done")];
  });
  expect(said).toEqual([
    ["roadmap.lot.doneElsewhere.done", "roadmap.lot.doneElsewhere.doneHint", true],
    ["roadmap.lot.doneElsewhere.archived", "roadmap.lot.doneElsewhere.archivedHint", false],
    [undefined, undefined, undefined],
  ]);
  const registry = [...container.querySelectorAll(".h-glyphs > span")].map((s) => s.innerHTML);
  expect(lines.slice(0, 2).map((line) => line.querySelector(".wf-elsewhere svg")!.outerHTML)).toEqual(registry);
  expect(lines.map((line) => buttonWith("roadmap.lot.removeSend", line)!.disabled)).toEqual([false, true, false]);
  expect(fake.calls.filter((c) => c[0] !== "roadmapLotState")).toEqual([]);
  await click(buttonWith("roadmap.lot.removeSend", lines[0]!));
  expect(fake.calls.filter((c) => c[0] === "roadmapLotRemoveSend")).toEqual([["roadmapLotRemoveSend", "L1", 5, "x"]]);
});

const offLaneLines = (): [string | null | undefined, string | undefined][] =>
  [...container.querySelectorAll(".h-band .wf-elsewhere-list .wf-send")].map((line) => [
    line.querySelector(".wf-send-title")!.textContent,
    line.querySelector(".wf-elsewhere")?.textContent?.trim(),
  ]);

test("a card finished upstream that is neither queued nor sent is listed in the shown lot's band, with nothing to do", async () => {
  fake.state = { ...fake.state, done_elsewhere: [{ card_id: "y", status: "archived" }] };
  fakeUseDeck.setState({ dict: { "roadmap.lot.doneElsewhere.offLane": "off lane {count}" } });
  await mount();
  expect(offLaneLines()).toEqual([]);
  await selectLot("L1 name");
  expect(offLaneLines()).toEqual([["y title", "roadmap.lot.doneElsewhere.archived"]]);
  expect(container.querySelector(".h-band .wf-sends-head")!.textContent).toBe("off lane 1");
  expect(container.querySelectorAll(".h-band button")).toHaveLength(0);
  expect(fake.calls.filter((c) => c[0] !== "roadmapLotState")).toEqual([]);
});

test("a card finished upstream that the lane draws or an open send names is not listed a second time", async () => {
  const items = [
    card("x", { lot_id: "L1" }),
    card("y", { lot_id: "L1" }),
    card("held", { lot_id: "L1", status: "in_progress", locked: true }),
    card("sent", { lot_id: "L1" }),
    card("stale", { lot_id: "L1", queue: 4 }),
  ];
  fake.state = {
    ...fake.state,
    execution: EXECUTION_HERE,
    queue: [{ card_id: "x", queue: 1, content_rev: 1, dispatch_state_tag: "t" }],
    open_sends: [sendTo("sent", true)],
    done_elsewhere: ["x", "y", "held", "sent", "stale"].map((card_id) => ({ card_id, status: "done" as const })),
  };
  await mount(items);
  await selectLot("L1 name");
  expect(offLaneLines().map((line) => line[0])).toEqual(["y title", "stale title"]);
  expect(container.querySelectorAll(".h-band .wf-elsewhere")).toHaveLength(3);
});

test("a card finished upstream shows at the next board refresh, though no card changed here", async () => {
  await mount();
  await selectLot("L1 name");
  expect(container.querySelector(".h-node-y .wf-elsewhere")).toBeNull();
  fake.state = { ...fake.state, done_elsewhere: [{ card_id: "y", status: "done" }] };
  await mount([...ITEMS]);
  expect(container.querySelector(".h-node-y .wf-elsewhere")).not.toBeNull();
});

test("the picker lists open lots only, a closed lot never", async () => {
  fake.lots = [lot("L1"), lot("L3", { name: "shut lot", closed_at: "2026-11-29T00:00:00Z", color: null })];
  await mount();
  await click(container.querySelector(".wf-lot-trigger"));
  expect(buttonWith("L1 name")).toBeDefined();
  expect(buttonWith("shut lot")).toBeUndefined();
});

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const QUEUED_XY = [
  { card_id: "x", queue: 1, content_rev: 1, dispatch_state_tag: "t" },
  { card_id: "y", queue: 2, content_rev: 1, dispatch_state_tag: "t" },
];

// Mutation: `if (!named) return defaultDispatch()` made unconditional sends a named lot through the default queue.
test("sending a named lot hands that lot to the lead, not the default queue", async () => {
  await mount();
  await selectLot("L1 name");
  await act(async () => {
    await lane.dispatch();
  });
  expect(fake.calls.filter((c) => c[0] === "roadmapLotDispatch")).toEqual([["roadmapLotDispatch", "L1"]]);
  expect(defaults).toEqual([]);
});

// Mutations: `return defaultRemove(item)` made unconditional, or the card id lost when the
// waves are rebuilt, leave the card queued in its lot.
test("taking a named lot's card out of the queue orders its lot without that card", async () => {
  fake.state = { ...fake.state, queue: QUEUED_XY };
  await mount();
  await act(async () => {
    await lane.removeFromQueue(ITEMS[1]!);
  });
  expect(fake.calls.filter((c) => c[0] === "roadmapLotOrder")).toEqual([["roadmapLotOrder", "L1", [["y"]], 7]]);
  expect(defaults).toEqual([]);
});

// Mutation: the move's `from` forced to null makes the broker refuse a card leaving a named lot.
test("moving a card out of a named lot names the lot it leaves", async () => {
  await mount();
  const entry = lane.moveEntry(ITEMS[1]!, 10, 10, false);
  await act(async () => {
    entry!.onSelect();
  });
  await click(buttonWith("L2 name"));
  expect(fake.calls.filter((c) => c[0] === "roadmapLotMove")).toEqual([["roadmapLotMove", ["x"], "L1", "L2"]]);
});

// Mutations: `!writable` dropped from the move entry or from Rename leaves them live on a replica.
test("on a read-only replica the move entry and Rename are disabled too", async () => {
  fake.writable = false;
  await mount();
  await selectLot("L1 name");
  expect(lane.moveEntry(ITEMS[1]!, 0, 0, false)?.disabled).toBe(true);
  await click(container.querySelector(".wf-lot-trigger"));
  expect(buttonWith("roadmap.lot.rename")?.disabled).toBe(true);
});

// Mutation: `setSelected(r.lot.id)` dropped after a creation leaves the lane on the previous lot.
test("a created lot is created under the typed name and becomes the lane's lot", async () => {
  await mount();
  await click(container.querySelector(".wf-lot-trigger"));
  await click(buttonWith("roadmap.lot.create"));
  await typeInto(document.querySelector<HTMLInputElement>(".modal input")!, "  Fresh  ");
  await click(buttonWith("roadmap.lot.createConfirm"));
  expect(fake.calls.filter((c) => c[0] === "roadmapLotCreate")).toEqual([["roadmapLotCreate", "Fresh"]]);
  expect(lane.lotId).toBe("new");
});

test("renaming the lane's lot starts from its name and sends the new one for that lot", async () => {
  await mount();
  await selectLot("L1 name");
  await click(container.querySelector(".wf-lot-trigger"));
  await click(buttonWith("roadmap.lot.rename"));
  const input = document.querySelector<HTMLInputElement>(".modal input")!;
  expect(input.value).toBe("L1 name");
  await typeInto(input, "Renamed");
  await click(buttonWith("roadmap.lot.renameConfirm"));
  expect(fake.calls.filter((c) => c[0] === "roadmapLotRename")).toEqual([["roadmapLotRename", "L1", "Renamed"]]);
});

// Mutation: Resume sent with another epoch than the one read is refused by the broker as stale.
test("resuming an interrupted execution signs the epoch it read", async () => {
  fake.state = { ...fake.state, execution: { ...EXECUTION_HERE!, state: "interrupted" } };
  await mount();
  await selectLot("L1 name");
  await click(buttonWith("roadmap.lot.resume", container.querySelector(".h-actions")!));
  expect(fake.calls.filter((c) => c[0] === "roadmapLotResume")).toEqual([["roadmapLotResume", "L1", 5]]);
});

// Mutation: dropping the `seq` check lets an older answer overwrite a newer one.
test("of two state reads answering out of order, only the latest lands", async () => {
  await mount();
  const older = deferred<unknown>();
  fake.answers.roadmapLotState = [older.promise];
  await selectLot("L1 name");
  const newer = { ...fake.state, open_sends: [{ card_id: "y", epoch: 5, mode: "wave", target_peer_id: "p", sent_at: "2026-11-29T10:05:00Z", claimed_at: null, own: true }] };
  fake.answers.roadmapLotState = [{ ok: true, state: newer }];
  await mount([...ITEMS]);
  const stale = { ...fake.state, open_sends: [{ card_id: "x", epoch: 5, mode: "wave", target_peer_id: "p", sent_at: "2026-11-29T10:05:00Z", claimed_at: null, own: true }] };
  await act(async () => {
    older.resolve({ ok: true, state: stale });
    await older.promise;
  });
  expect([...container.querySelectorAll(".wf-send-title")].map((e) => e.textContent)).toEqual(["y title"]);
});

// Mutation: the unsupported-broker toast shown for a reorder made while the lot's state loads.
test("a reorder before the lot's state arrives writes nothing and says the lot is loading", async () => {
  await mount();
  fake.answers.roadmapLotState = [deferred<unknown>().promise];
  await selectLot("L1 name");
  await act(async () => {
    await lane.reorder(["x"], [["x"]]);
  });
  expect(fake.calls.some((c) => c[0] === "roadmapLotOrder")).toBe(false);
  expect(toastKeys()).toEqual(["roadmap.lot.stateLoading"]);
});

// Mutation: `canOrder` / `canDispatch` handed to the lane as true whatever the gates say.
test("another operator's execution reaches the lane as no ordering and no sending", async () => {
  fake.state = { ...fake.state, execution: { ...EXECUTION_HERE!, own: false } };
  await mount();
  await selectLot("L1 name");
  expect([lane.canOrder, lane.canDispatch, lane.canCreate]).toEqual([false, false, false]);
});

// Mutation: dialogs kept across a lot change confirm a deletion of a lot the lane has left.
test("a delete confirmation open on a lot is dropped when the lane changes lot", async () => {
  await mount();
  await selectLot("L1 name");
  await click(buttonWith("roadmap.lot.delete", container.querySelector(".h-actions")!));
  expect(document.querySelector(".modal-confirm")).not.toBeNull();
  await selectLot("L2 name");
  expect(document.querySelector(".modal-confirm")).toBeNull();
});

// Mutation: `setCloseRefused(null)` dropped from the lot-change reset closes the other lot's sends.
test("a refused close listing open sends is dropped when the lane changes lot", async () => {
  fake.state = { ...fake.state, execution: EXECUTION_HERE };
  fake.answers.roadmapLotCloseExecution = [{ ok: false, code: "lot_execution_open_sends", openCardIds: ["x"] }];
  await mount();
  await selectLot("L1 name");
  await click(buttonWith("roadmap.lot.closeExecution", container.querySelector(".h-actions")!));
  expect(document.querySelector(".confirm-details")).not.toBeNull();
  await selectLot("L2 name");
  expect(document.querySelector(".confirm-details")).toBeNull();
});

// Mutation: `setNameDialog(null)` dropped from the lot-change reset renames the lot the lane has left.
test("a rename dialog open on a lot is dropped when the lane changes lot", async () => {
  await mount();
  await selectLot("L1 name");
  await click(container.querySelector(".wf-lot-trigger"));
  await click(buttonWith("roadmap.lot.rename"));
  expect(document.querySelector(".modal input")).not.toBeNull();
  await selectLot("L2 name");
  expect(document.querySelector(".modal input")).toBeNull();
});

// Mutation: `canCreate: !named || gates.order` lets a writable named lot with no execution create from its lane.
test("a writable named lot with no execution still offers no creation from its lane", async () => {
  await mount();
  await selectLot("L1 name");
  expect([lane.canOrder, lane.canCreate]).toEqual([true, false]);
});

// Mutation: dropping the `seq` check after the lot list lets an older list overwrite a newer one.
test("of two lot lists answering out of order, only the latest lands", async () => {
  const older = deferred<unknown>();
  fake.answers.roadmapLotList = [older.promise, { ok: true, lots: [lot("L1"), lot("L2"), lot("L9", { name: "newest lot" })], writable: true }];
  await mount();
  await mount([...ITEMS]);
  await act(async () => {
    older.resolve({ ok: true, lots: [lot("L1")], writable: true });
    await older.promise;
  });
  await click(container.querySelector(".wf-lot-trigger"));
  expect(buttonWith("newest lot")).toBeDefined();
});

// Mutation: a refused state read left as "loading" keeps every later reorder on the loading hint
// and hides why the lot cannot be read.
test("a refused state read reaches the operator: the lane says why and a reorder shows the refusal", async () => {
  fake.answers.roadmapLotState = [{ ok: false, code: "lot_unauthorized" }];
  await mount();
  await selectLot("L1 name");
  expect(lane.emptyText).toBe("roadmap.lot.refused.lot_unauthorized");
  await act(async () => {
    await lane.reorder(["x"], [["x"]]);
  });
  expect(fake.calls.some((c) => c[0] === "roadmapLotOrder")).toBe(false);
  expect(toastKeys()).toEqual(["roadmap.lot.refused.lot_unauthorized"]);
});

const DIGEST = "ab".repeat(32);
type Branches = NonNullable<RoadmapLotState["branches"]>;

/** One open execution of another broker, beside none of this one: nothing is suspended yet. */
function branches(over: Partial<Branches> = {}): Branches {
  return {
    concurrent: [],
    concurrent_total: 0,
    awaiting: [],
    awaiting_total: 0,
    foreign: [{ execution_ref: "run-beside-ours", origin_broker_id: "foreign-broker-01" }],
    foreign_total: 1,
    digest: DIGEST,
    confirmed: false,
    suspended: false,
    ...over,
  };
}

const headActions = (): Element => container.querySelector(".h-actions")!;
const confirmCalls = (): Call[] => fake.calls.filter((c) => c[0] === "roadmapLotConfirmBranch");
const dialog = (): Element | null => container.querySelector(".modal-confirm");

async function openBranchLot(dict: Record<string, string>, told: Branches): Promise<void> {
  fakeUseDeck.setState({ dict });
  fake.state = { ...fake.state, branches: told };
  await mount();
  await selectLot("L1 name");
}

test.each<[string, Record<string, string>, string]>([
  ["English", en, "run-beside-ours, declared by broker foreign-"],
  ["French", fr, "run-beside-ours, origine déclarée : broker foreign-"],
])("in %s the dialog presents an origin as declared, and signs the digest and list read when it opened", async (_name, dict, entry) => {
  await openBranchLot(dict, branches());
  await click(buttonWith(dict["roadmap.lot.branches.confirm"]!, headActions()));
  const later = { execution_ref: "later-run", origin_broker_id: "other-broker-02" };
  fake.state = { ...fake.state, branches: branches({ digest: "cd".repeat(32), foreign: [later] }) };
  await mount([...ITEMS]);
  expect([...dialog()!.querySelectorAll("li")].map((li) => li.textContent)).toEqual([entry]);
  await click(buttonWith(dict["roadmap.lot.branches.confirm"]!, dialog()!));
  expect(confirmCalls()).toEqual([["roadmapLotConfirmBranch", "L1", DIGEST]]);
  expect(toastKeys()).toEqual(["roadmap.lot.branches.confirmed"]);
});

test.each<[string, Record<string, string>, RegExp, string]>([
  ["English", en, /^run-dated, declared by broker foreign-, declared start 12月\d{1,2}日\D*\d{2}:\d{2}$/, "run-undated, declared by broker foreign-"],
  ["French", fr, /^run-dated, origine déclarée : broker foreign-, début déclaré : 12月\d{1,2}日\D*\d{2}:\d{2}$/, "run-undated, origine déclarée : broker foreign-"],
])("in %s the dialog shows a declared start as a date of the configured locale, and an undated branch without one", async (_name, dict, dated, undated) => {
  const foreign = [
    { execution_ref: "run-dated", origin_broker_id: "foreign-broker-01", started_at: "2026-12-04T12:00:00.000Z" },
    { execution_ref: "run-undated", origin_broker_id: "foreign-broker-01" },
  ];
  fakeUseDeck.setState({ config: { locale: "ja-JP" } });
  await openBranchLot(dict, branches({ foreign, foreign_total: 2 }));
  await click(buttonWith(dict["roadmap.lot.branches.confirm"]!, headActions()));
  const lines = [...dialog()!.querySelectorAll("li")].map((li) => li.textContent ?? "");
  expect(lines[0]).toMatch(dated);
  expect(lines.slice(1)).toEqual([undated]);
});

test("two lots of one name opened the same day are told apart by a time of the configured locale", async () => {
  fakeUseDeck.setState({ config: { locale: "ja-JP" } });
  fake.lots = [
    lot("L1", { name: "Sprint", created_at: "2026-11-27T12:00:00.000Z" }),
    lot("L2", { name: "Sprint", created_at: "2026-11-27T12:30:00.000Z" }),
  ];
  await mount();
  await click(container.querySelector(".wf-lot-trigger"));
  const suffixes = [...container.querySelectorAll(".wf-lot-suffix")].map((el) => el.textContent ?? "");
  expect(suffixes.length).toBeGreaterThan(1);
  expect(suffixes.map((said) => /^11月\d{1,2}日\D*\d{2}:\d{2}$/.test(said))).toEqual(suffixes.map(() => true));
});

test("the dialog writes each signed reference whole, so two sharing a long prefix read apart", async () => {
  const refs = [`aaaaaaaa${"1".repeat(56)}`, `aaaaaaaa${"2".repeat(56)}`];
  const foreign = refs.map((execution_ref) => ({ execution_ref, origin_broker_id: "foreign-broker-01" }));
  await openBranchLot(en, branches({ foreign, foreign_total: 2 }));
  await click(buttonWith(en["roadmap.lot.branches.confirm"], headActions()));
  expect([...dialog()!.querySelectorAll("li")].map((li) => li.textContent)).toEqual(
    refs.map((ref) => `${ref}, declared by broker foreign-`),
  );
});

test("a confirmation clicked as the lane turns to another lot still names the lot that was read", async () => {
  await openBranchLot({}, branches());
  await click(buttonWith("roadmap.lot.branches.confirm", headActions()));
  let clicked = false;
  // A layout effect runs after the other lot is committed and before the effect that closes the dialog.
  onCommit = () => {
    const confirm = dialog()?.querySelector<HTMLButtonElement>("button.primary");
    if (clicked || lane.lotId !== "L2" || !confirm) return;
    clicked = true;
    confirm.click();
  };
  await selectLot("L2 name");
  expect(clicked).toBe(true);
  expect(confirmCalls()).toEqual([["roadmapLotConfirmBranch", "L1", DIGEST]]);
});

test("a confirmation activated twice while the first is unanswered is sent and announced once", async () => {
  const pending = deferred<unknown>();
  fake.answers.roadmapLotConfirmBranch = [pending.promise];
  await openBranchLot({}, branches());
  await click(buttonWith("roadmap.lot.branches.confirm", headActions()));
  const confirm = buttonWith("roadmap.lot.branches.confirm", dialog()!);
  await click(confirm);
  await click(confirm);
  await act(async () => {
    pending.resolve({ ok: true, digest: DIGEST });
    await pending.promise;
  });
  expect(confirmCalls()).toHaveLength(1);
  expect(toastKeys()).toEqual(["roadmap.lot.branches.confirmed"]);
});

test.each<[string, Partial<Branches>]>([
  ["branches_awaiting", { awaiting: ["run-c"], awaiting_total: 1 }],
  ["branches_truncated", { foreign_total: 40 }],
  ["branches_unread", { unread_fields: true }],
])("a confirmation main refuses as %s under an open dialog announces the refusal alone", async (code, moved) => {
  fake.answers.roadmapLotConfirmBranch = [{ ok: false, code }];
  await openBranchLot({}, branches());
  await click(buttonWith("roadmap.lot.branches.confirm", headActions()));
  fake.state = { ...fake.state, branches: branches(moved) };
  await mount([...ITEMS]);
  await click(buttonWith("roadmap.lot.branches.confirm", dialog()!));
  expect(confirmCalls()).toEqual([["roadmapLotConfirmBranch", "L1", DIGEST]]);
  expect(toastKeys()).toEqual([`roadmap.lot.refused.${code}`]);
});

test.each<[string, Partial<Branches>, boolean, string]>([
  ["an execution awaiting its facts", { awaiting: ["run-c"], awaiting_total: 1 }, false, "Waiting on facts (1)"],
  ["more foreign executions than the broker lists", { foreign_total: 40 }, false, "Too many to confirm (40)"],
  ["an unconfirmed execution, on a remote client", {}, true, "Confirm in the Deck (1)"],
  ["a quarantine over an unconfirmed execution", { quarantined: true }, false, "Quarantined"],
])("a lot with %s says so and offers no confirmation", async (_name, told, remote, chip) => {
  fakeUseDeck.setState({ remote });
  await openBranchLot(en, branches(told));
  expect(headActions().textContent).toContain(chip);
  expect(buttonWith(en["roadmap.lot.branches.confirm"]!, headActions())).toBeUndefined();
});

test("a lot whose branches are confirmed shows neither a branch badge nor a confirmation", async () => {
  await openBranchLot({}, branches({ confirmed: true }));
  expect(headActions().textContent).not.toContain("roadmap.lot.branches.");
});

test("showing another lot closes the confirmation of the previous one", async () => {
  await openBranchLot({}, branches());
  await click(buttonWith("roadmap.lot.branches.confirm", headActions()));
  expect(dialog()).not.toBeNull();
  await selectLot("L2 name");
  expect(dialog()).toBeNull();
});

// Mutation: the empty-lot text shown while the lot's state is still loading.
test("a named lot's lane reads loading until its state arrives, then empty", async () => {
  const pending = deferred<unknown>();
  fake.answers.roadmapLotState = [pending.promise];
  await mount();
  await selectLot("L1 name");
  expect(lane.emptyText).toBe("roadmap.lot.loading");
  await act(async () => {
    pending.resolve({ ok: true, state: fake.state });
    await pending.promise;
  });
  expect(lane.emptyText).toBe("roadmap.lot.empty");
});
