// Card 143acd26: the conflict banner narrows the Roadmap view to the cards in
// replication conflict. A narrowed board with no sign of the narrowing lies
// (the empty-board precedent of card 442084b7), so the filter must render as a
// removable chip, and clear-all must take it too.

import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Root } from "../desktop/tests-support/react-test-harness"; // type-only: erased, no runtime resolution
import type { OperatorTrustStatusEvent, RoadmapItem, RoadmapQuery, RoadmapSyncStatus } from "../desktop/src/shared/types.ts";
import { mockStore, storeMockStubs } from "./_store-mock";
import * as sharedWorkflow from "../desktop/src/shared/workflow.ts";
import * as sharedTypes from "../desktop/src/shared/types.ts";
import * as sharedModels from "../desktop/src/shared/models.ts";
import * as sharedGraph from "../desktop/src/shared/graph.ts";
import * as sharedAnnounce from "../desktop/src/shared/announce.ts";
import * as sharedRoadmapSync from "../desktop/src/shared/roadmap-sync.ts";
import * as sharedRole from "../desktop/src/shared/role.ts";
import * as sharedTemplateApply from "../desktop/src/shared/template-apply-outcome.ts";
import * as sharedWorkspaceRestore from "../desktop/src/shared/workspace-restore-outcome.ts";
import * as sharedStatusBanner from "../desktop/src/shared/status-banner.ts";
import * as roadmapAppend from "../shared/roadmap-append.ts";

const { act, React, createRoot, create } = await import("../desktop/tests-support/react-test-harness");

mock.module("@shared/workflow", () => sharedWorkflow);
mock.module("@shared/types", () => sharedTypes);
mock.module("@shared/models", () => sharedModels);
mock.module("@shared/graph", () => sharedGraph);
mock.module("@shared/announce", () => sharedAnnounce);
mock.module("@shared/roadmap-sync", () => sharedRoadmapSync);
mock.module("@shared/role", () => sharedRole);
mock.module("@shared/template-apply-outcome", () => sharedTemplateApply);
mock.module("@shared/workspace-restore-outcome", () => sharedWorkspaceRestore);
mock.module("@shared/status-banner", () => sharedStatusBanner);
mock.module("@roadmap-append", () => roadmapAppend);

// One fake store serves the banner and the view together, so the banner's
// action and the view's consumption of it meet in the same state.
interface FakeState {
  dict: Record<string, string>;
  view: string;
  mobile: boolean;
  sessions: unknown[];
  brokerStatus: { up: boolean; since: number; lastError: string | null };
  offlineBannerDismissed: number | null;
  operatorTrustStatus: OperatorTrustStatusEvent;
  dismissOfflineBanner: () => void;
  roadmapSync: { status: RoadmapSyncStatus; conflicts: Array<{ local: { id: string } }> };
  showToast: () => boolean;
  setView: (v: string) => void;
  roadmapFiltersCollapsed: boolean;
  setRoadmapFiltersCollapsed: (v: boolean) => void;
  roadmapSeed: null;
  clearRoadmapSeed: () => void;
  openRoadmapConflict: (id: string) => void;
  roadmapConflictsSeed: boolean;
  openRoadmapConflictsFilter: () => void;
  clearRoadmapConflictsSeed: () => void;
}

function initialFakeState(): FakeState {
  return {
    dict: {},
    view: "agents",
    mobile: false,
    sessions: [],
    brokerStatus: { up: true, since: 0, lastError: null },
    offlineBannerDismissed: null,
    operatorTrustStatus: { state: "unknown" },
    dismissOfflineBanner: () => {},
    roadmapSync: { status: { mode: "local" }, conflicts: [] },
    showToast: () => true,
    setView: (v) => fakeUseDeck.setState({ view: v }),
    roadmapFiltersCollapsed: false,
    setRoadmapFiltersCollapsed: () => {},
    roadmapSeed: null,
    clearRoadmapSeed: () => {},
    openRoadmapConflict: () => {},
    roadmapConflictsSeed: false,
    openRoadmapConflictsFilter: () => fakeUseDeck.setState({ roadmapConflictsSeed: true, view: "roadmap" }),
    clearRoadmapConflictsSeed: () => fakeUseDeck.setState({ roadmapConflictsSeed: false })
  };
}

const fakeUseDeck = create<FakeState>(() => initialFakeState());
mockStore({
  useDeck: fakeUseDeck,
  ...storeMockStubs,
  roadmapConflictCount: (s: FakeState): number => s.roadmapSync.conflicts.length
});

const { RoadmapFilterChips } = await import(
  "../desktop/src/renderer/src/components/RoadmapFilterChips"
);
const { RoadmapBoard } = await import("../desktop/src/renderer/src/components/RoadmapBoard");
const { RoadmapView } = await import("../desktop/src/renderer/src/components/RoadmapView");
const { StatusBanner } = await import("../desktop/src/renderer/src/components/StatusBanner");

function t(key: string, params?: Record<string, string | number>): string {
  return params ? `${key}${JSON.stringify(params)}` : key;
}

let container: HTMLDivElement;
let root: Root;
let calls: string[];
let cards: RoadmapItem[];
let searches: Array<{ include_archived?: boolean }>;
let upserts: Array<{ id: string; depends_on?: string[] }>;
let reorders: Array<{ ids: string[]; waves: string[][] }>;

// The board's stop controls probe window.api and fall back to "unavailable"
// when a channel is missing, so only the roadmap channels are provided.
function installApi(): void {
  (window as unknown as { api: object }).api = {
    roadmapSearch: (q: { include_archived?: boolean }) => {
      searches.push({ include_archived: q.include_archived });
      const items = cards.filter((c) => q.include_archived || c.status !== "archived");
      return Promise.resolve({ items, facets: null });
    },
    roadmapList: () => Promise.resolve(cards),
    roadmapUpsert: (patch: { id: string; depends_on?: string[] }) => {
      upserts.push(patch);
      return Promise.resolve({});
    },
    roadmapReorder: (ids: string[], waves: string[][]) => {
      reorders.push({ ids, waves });
      return Promise.resolve({});
    },
    roadmapLotList: () => Promise.resolve({ ok: true, lots: lotFake.lots, writable: lotFake.writable }),
    roadmapLotState: (lotId: string) =>
      lotFake.statePending
        ? new Promise(() => {})
        : Promise.resolve({
            ok: true,
            state: { lot_id: lotId, closed_epoch: 0, execution: null, open_sends: [], queue: lotFake.queue, queue_rev: 4, done_elsewhere: lotFake.doneElsewhere }
          }),
    roadmapLotOrder: (lotId: string, waves: string[][], rev: number) => {
      lotOrders.push({ lotId, waves, rev });
      return Promise.resolve({ ok: true, queueRev: 5, items: [] });
    },
    notesForCard: () => Promise.resolve([]),
    reportError: () => undefined
  };
}

let lotFake: {
  lots: { id: string; project_key: string; name: string; created_by: string; created_at: string; closed_at: string | null; color: number | null }[];
  writable: boolean;
  queue: { card_id: string; queue: number; content_rev: number; dispatch_state_tag: string }[];
  statePending?: boolean;
  doneElsewhere?: { card_id: string; status: "done" | "archived" }[];
};
let lotOrders: Array<{ lotId: string; waves: string[][]; rev: number }>;

beforeEach(() => {
  lotFake = { lots: [], writable: true, queue: [] };
  lotOrders = [];
  upserts = [];
  reorders = [];
  calls = [];
  cards = [];
  searches = [];
  fakeUseDeck.setState(initialFakeState(), true);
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

function mount(conflictsOnly: boolean, conflictCount = 0): void {
  act(() => {
    root.render(
      React.createElement(RoadmapFilterChips, {
        criteria: {},
        setCriteria: (next: RoadmapQuery) => calls.push(`setCriteria:${JSON.stringify(next)}`),
        includeArchived: conflictsOnly,
        setIncludeArchived: (v: boolean) => calls.push(`setIncludeArchived:${v}`),
        hideInactive: false,
        setHideInactive: (v: boolean) => calls.push(`setHideInactive:${v}`),
        hiddenInactiveCount: 0,
        conflictsOnly,
        conflictCount,
        onClearConflicts: () => calls.push("onClearConflicts"),
        t
      })
    );
  });
}

function conflictChip(): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>(".rm-filter-chip")].find((el) =>
    (el.querySelector(".rm-filter-chip-label")?.textContent ?? "").startsWith(
      "roadmap.filter.conflictsOnly"
    )
  );
}

test("the conflict filter renders as a chip carrying its count, so a narrowed board says it is narrowed", () => {
  mount(true, 2);
  const chip = conflictChip();
  expect(chip, "an active conflict filter must be visible without opening the panel").toBeDefined();
  expect(chip!.querySelector(".rm-filter-chip-label")!.textContent).toBe(
    'roadmap.filter.conflictsOnly{"count":2}'
  );
  expect(chip!.querySelector("svg"), "the chip echoes the banner's scales glyph").not.toBeNull();
});

test("no conflict chip while the filter is off", () => {
  mount(false);
  expect(conflictChip()).toBeUndefined();
});

test("clicking the conflict chip lifts the filter through the view's own restore path", () => {
  mount(true, 1);
  act(() => {
    conflictChip()!.click();
  });
  expect(
    calls,
    "the chip must hand the removal to the view, which restores the archive toggle it forced"
  ).toEqual(["onClearConflicts"]);
});

test("clear-all takes the conflict filter with it", () => {
  mount(true, 1);
  const clear = container.querySelector<HTMLButtonElement>(".rm-filter-chip-clear");
  if (!clear) throw new Error("no clear-all chip rendered while the conflict filter was active");
  act(() => {
    clear.click();
  });
  expect(
    calls,
    "a clear-all that forgot the conflict filter would leave the board narrowed with no chip left to say so"
  ).toContain("onClearConflicts");
  expect(calls).toContain("setIncludeArchived:false");
});

function mountEmptyBoard(emptyFilteredText?: string): void {
  const noop = (): void => undefined;
  act(() => {
    root.render(
      React.createElement(RoadmapBoard, {
        items: [],
        showArchived: true,
        hasActiveFilters: true,
        onClearFilters: () => calls.push("onClearFilters"),
        emptyFilteredText,
        loaded: true,
        error: null,
        dragId: null,
        dropCol: null,
        onDragStartItem: noop,
        onDragEndItem: noop,
        onDragOverCol: noop,
        onDragLeaveCol: noop,
        onDropCol: noop,
        onOpen: noop,
        onMenu: noop,
        onPrio: noop,
        onArchiveAll: noop,
        archiveAllBusy: false,
        t
      })
    );
  });
}

test("a conflict filter that shows nothing says why in the board's ONE empty state, clear action kept", () => {
  mountEmptyBoard('roadmap.filter.conflictsNoneVisible{"count":1}');
  const empties = container.querySelectorAll(".roadmap-empty");
  expect(empties.length, "two stacked empty states is the defect this prop exists to prevent").toBe(1);
  expect(empties[0]!.textContent).toContain('roadmap.filter.conflictsNoneVisible{"count":1}');
  expect(empties[0]!.textContent).not.toContain("roadmap.emptyFiltered");
  const clear = empties[0]!.querySelector<HTMLButtonElement>(".rm-empty-clear-filters");
  if (!clear) throw new Error("the specific empty text must not drop the clear-filters action");
  act(() => {
    clear.click();
  });
  expect(calls).toEqual(["onClearFilters"]);
});

function card(id: string, patch: Partial<RoadmapItem>): RoadmapItem {
  return {
    id,
    project_key: "github.com/vocsap/x",
    kind: "feature",
    title: id,
    description: "",
    rationale: "",
    context: "",
    priority: "should",
    value: "medium",
    effort: "medium",
    status: "planned",
    triage: null,
    tags: [],
    depends_on: [],
    created_by: "agent-a",
    updated_by: "agent-a",
    created_at: "2026-09-01T00:00:00.000Z",
    updated_at: "2026-09-01T00:00:00.000Z",
    deleted_at: null,
    queue: null,
    directive: null,
    target_peer_ids: [],
    locked: false,
    locked_by: null,
    locked_at: null,
    locked_group: null,
    inactive: false,
    sync_state: "clean",
    lock_scope: null,
    lock_contested_by: [],
    ...patch
  };
}

function Shell(): React.JSX.Element {
  const view = fakeUseDeck((s) => s.view);
  return React.createElement(
    React.Fragment,
    null,
    React.createElement(StatusBanner),
    view === "roadmap" ? React.createElement(RoadmapView) : null
  );
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function shownTitles(): string[] {
  return [...container.querySelectorAll(".rm-card")]
    .map((el) =>
      ["clean-card", "open-conflict", "archived-conflict", "archived-clean"].find((id) => el.textContent?.includes(id))
    )
    .filter((id): id is string => id !== undefined)
    .sort();
}

test("banner click opens the roadmap narrowed to the conflicted cards, the archived one included, and lifting the chip restores the board", async () => {
  cards = [
    card("clean-card", {}),
    card("open-conflict", { sync_state: "conflict" }),
    card("archived-conflict", { status: "archived", deleted_at: "2026-09-02T00:00:00.000Z", sync_state: "conflict" })
  ];
  fakeUseDeck.setState({
    dict: { "roadmap.filter.conflictsOnly": "conflicts ({count})" },
    roadmapSync: {
      status: { mode: "replica", online: true, pending_push: 0, last_error: null } as RoadmapSyncStatus,
      conflicts: [{ local: { id: "open-conflict" } }, { local: { id: "archived-conflict" } }]
    }
  });
  await act(async () => {
    root.render(React.createElement(Shell));
  });

  const open = [...container.querySelectorAll("button")].find((b) => b.textContent === "banner.openRoadmap");
  if (!open) throw new Error("the conflicts banner rendered no open-the-roadmap button");
  await act(async () => {
    open.click();
  });
  await settle();

  expect(fakeUseDeck.getState().roadmapConflictsSeed, "the view must consume the banner's one-shot request").toBe(false);
  expect(
    shownTitles(),
    "only the conflicted cards may show, the archived one included -- it is invisible on a default board"
  ).toEqual(["archived-conflict", "open-conflict"]);
  const chip = [...container.querySelectorAll(".rm-filter-chip-label")].find((el) =>
    (el.textContent ?? "").startsWith("conflicts (")
  );
  expect(chip?.textContent, "the narrowing must be visible as a chip carrying its count").toBe("conflicts (2)");

  await act(async () => {
    (chip!.closest("button") as HTMLButtonElement).click();
  });
  await settle();

  expect(
    shownTitles(),
    "lifting the chip must restore the archive toggle the operator had (off), not keep the forced one"
  ).toEqual(["clean-card", "open-conflict"]);
  expect(searches.at(-1)?.include_archived).toBe(false);
  expect(container.querySelector(".rm-col-head-archived")).toBeNull();
});

function replicaWithConflicts(ids: string[]): void {
  fakeUseDeck.setState({
    dict: {
      "roadmap.filter.conflictsOnly": "conflicts ({count})",
      "roadmap.filter.conflictsNoneVisible": "none visible ({count})"
    },
    roadmapSync: {
      status: { mode: "replica", online: true, pending_push: 0, last_error: null } as RoadmapSyncStatus,
      conflicts: ids.map((id) => ({ local: { id } }))
    }
  });
}

async function clickBanner(): Promise<void> {
  const open = [...container.querySelectorAll("button")].find((b) => b.textContent === "banner.openRoadmap");
  if (!open) throw new Error("the conflicts banner rendered no open-the-roadmap button");
  await act(async () => {
    open.click();
  });
  await settle();
}

function conflictChipLabel(): Element | undefined {
  return [...container.querySelectorAll(".rm-filter-chip-label")].find((el) =>
    (el.textContent ?? "").startsWith("conflicts (")
  );
}

test("conflicts counted by the banner but none on the board: the ONE empty state says so, and its clear action lifts the conflict filter", async () => {
  cards = [card("clean-card", {})];
  replicaWithConflicts(["gone-elsewhere"]);
  fakeUseDeck.setState({ view: "roadmap" });
  await act(async () => {
    root.render(React.createElement(Shell));
  });
  await settle();
  await clickBanner();

  expect(fakeUseDeck.getState().roadmapConflictsSeed).toBe(false);
  expect(shownTitles()).toEqual([]);
  const empties = container.querySelectorAll(".roadmap-empty");
  expect(empties.length, "a narrowed board showing nothing must never be silent, nor say twice").toBe(1);
  expect(
    empties[0]!.textContent,
    "the empty state must name the conflicts it cannot show, with the banner's count"
  ).toContain("none visible (1)");

  const clear = empties[0]!.querySelector<HTMLButtonElement>(".rm-empty-clear-filters");
  if (!clear) throw new Error("the conflict empty state lost its clear-filters action");
  await act(async () => {
    clear.click();
  });
  await settle();
  expect(conflictChipLabel(), "clearing from the empty state must lift the conflict filter too").toBeUndefined();
  expect(shownTitles()).toEqual(["clean-card"]);
});

test("the roadmap view opens the lot conflict dialog on a conflict it knows", async () => {
  const asked: string[] = [];
  Object.assign((window as unknown as { api: object }).api, {
    roadmapLotConflict: async (id: string) => {
      asked.push(id);
      return { kind: "unknown" };
    }
  });
  const lot_list = { conflicts: [{ conflict_id: "lot-conflict-1", revision: 1 }], complete: true };
  fakeUseDeck.setState({ view: "roadmap", roadmapSync: { status: { mode: "local" }, conflicts: [], lot_list } as FakeState["roadmapSync"] });
  await act(async () => {
    root.render(React.createElement(Shell));
  });
  await settle();
  await act(async () => {
    container.querySelector<HTMLButtonElement>(".roadmap-head .rm-lc-open")!.click();
  });
  await settle();
  expect(container.querySelector(".rm-lc-modal")).not.toBeNull();
  expect(asked).toEqual(["lot-conflict-1"]);
});

test("the banner replaces the operator's search and keeps their archive toggle to restore it", async () => {
  cards = [
    card("clean-card", {}),
    card("open-conflict", { sync_state: "conflict" }),
    card("archived-clean", { status: "archived", deleted_at: "2026-09-02T00:00:00.000Z" })
  ];
  replicaWithConflicts(["open-conflict"]);
  fakeUseDeck.setState({ view: "roadmap" });
  await act(async () => {
    root.render(React.createElement(Shell));
  });
  await settle();

  await act(async () => {
    (container.querySelector(".rm-filter-archived-toggle") as HTMLButtonElement).click();
  });
  const search = container.querySelector(".rm-filter-search-input") as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (!setter) throw new Error("input has no native value setter");
  await act(async () => {
    setter.call(search, "needle");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
  expect(searches.at(-1)?.include_archived, "precondition: the operator had archives on").toBe(true);
  expect(search.value).toBe("needle");

  await clickBanner();
  expect(
    (container.querySelector(".rm-filter-search-input") as HTMLInputElement).value,
    "a leftover search would hide conflicted cards behind an unrelated criterion"
  ).toBe("");
  expect(shownTitles()).toEqual(["open-conflict"]);

  await act(async () => {
    (conflictChipLabel()!.closest("button") as HTMLButtonElement).click();
  });
  await settle();
  expect(
    shownTitles(),
    "lifting the chip must hand back the archive toggle the operator had (on)"
  ).toEqual(["archived-clean", "clean-card", "open-conflict"]);
  expect(searches.at(-1)?.include_archived).toBe(true);
});

test("without a specific text the filtered empty state keeps its generic line", () => {
  mountEmptyBoard();
  const empties = container.querySelectorAll(".roadmap-empty");
  expect(empties.length).toBe(1);
  expect(empties[0]!.textContent).toContain("roadmap.emptyFiltered");
});

async function stackBelow(id: string, targetId: string): Promise<void> {
  const node = (cardId: string): HTMLElement =>
    [...container.querySelectorAll<HTMLElement>(".wf-node-title")]
      .find((el) => el.textContent === cardId)!
      .closest<HTMLElement>(".wf-node")!;
  const from = node(id);
  const to = node(targetId);
  const transform = container.querySelector<HTMLElement>(".wf-world")!.style.transform;
  const zoom = Number(/scale\(([\d.]+)\)/.exec(transform)![1]);
  const dx = (parseFloat(to.style.left) - parseFloat(from.style.left)) * zoom;
  const dy = (parseFloat(to.style.top) + sharedWorkflow.WF_NODE_H - parseFloat(from.style.top)) * zoom;
  const canvas = container.querySelector<HTMLElement>(".wf-canvas")!;
  const at = (type: string, x: number, y: number): MouseEvent =>
    new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
  await act(async () => {
    from.dispatchEvent(at("mousedown", 1000, 1000));
  });
  await act(async () => {
    canvas.dispatchEvent(at("mousemove", 1000 + dx, 1000 + dy));
  });
  await act(async () => {
    canvas.dispatchEvent(at("mouseup", 1000 + dx, 1000 + dy));
  });
  await settle();
}

async function mountRoadmap(): Promise<void> {
  fakeUseDeck.setState({ view: "roadmap" });
  await act(async () => {
    root.render(React.createElement(Shell));
  });
  await settle();
}

test("stacking a queued card below a card with other dependencies adopts them and joins the target wave", async () => {
  cards = [
    card("p", { queue: 1 }),
    card("a", { queue: 2, depends_on: ["p"] }),
    card("c", { queue: 3 })
  ];
  await mountRoadmap();
  await stackBelow("c", "a");
  expect(upserts).toEqual([{ id: "c", depends_on: ["p"] }]);
  expect(reorders).toEqual([{ ids: ["p", "a", "c"], waves: [["p"], ["a", "c"]] }]);
});

test("stacking a queued card with the same dependencies below a card joins the target wave without rewriting the dependencies", async () => {
  cards = [
    card("p", { queue: 1 }),
    card("a", { queue: 2, depends_on: ["p"] }),
    card("c", { queue: 3, depends_on: ["p"] })
  ];
  await mountRoadmap();
  await stackBelow("c", "a");
  expect(upserts).toEqual([]);
  expect(reorders).toEqual([{ ids: ["p", "a", "c"], waves: [["p"], ["a", "c"]] }]);
});

test("stacking a card already in the target wave with the same dependencies writes nothing", async () => {
  cards = [
    card("p", { queue: 1 }),
    card("a", { queue: 2, depends_on: ["p"] }),
    card("c", { queue: 2, depends_on: ["p"] })
  ];
  await mountRoadmap();
  await stackBelow("c", "a");
  expect(upserts).toEqual([]);
  expect(reorders).toEqual([]);
});

test("stacking the first card of a wave below a card of its own wave writes nothing although the merge reorders the wave", async () => {
  cards = [
    card("p", { queue: 1 }),
    card("a", { queue: 2, depends_on: ["p"] }),
    card("c", { queue: 2, depends_on: ["p"] })
  ];
  await mountRoadmap();
  await stackBelow("a", "c");
  expect(upserts).toEqual([]);
  expect(reorders).toEqual([]);
});

test("stacking a card adopts the target dependencies and queues none of the dependencies it gave up", async () => {
  cards = [
    card("p", { queue: 1 }),
    card("a", { queue: 2, depends_on: ["p"] }),
    card("c", { queue: 3, depends_on: ["q"] }),
    card("q", {})
  ];
  await mountRoadmap();
  await stackBelow("c", "a");
  expect(upserts).toEqual([{ id: "c", depends_on: ["p"] }]);
  expect(reorders).toEqual([{ ids: ["p", "a", "c"], waves: [["p"], ["a", "c"]] }]);
});

test("stacking a card queues the unqueued dependencies it adopts, as solo waves before the target wave", async () => {
  cards = [card("a", { queue: 1, depends_on: ["t"] }), card("b", { queue: 2 }), card("c", { queue: 3 }), card("t", {})];
  await mountRoadmap();
  await stackBelow("c", "a");
  expect(upserts).toEqual([{ id: "c", depends_on: ["t"] }]);
  expect(reorders).toEqual([{ ids: ["t", "a", "c", "b"], waves: [["t"], ["a", "c"], ["b"]] }]);
});

function boardCardOf(id: string): HTMLElement {
  const title = [...container.querySelectorAll<HTMLElement>(".rm-card .rm-title")].find((el) => el.textContent === id);
  return title!.closest<HTMLElement>(".rm-card")!;
}

// Mutation: dropping the closed-lot check of `lotColorOf` paints the cards of a closed lot.
test("a card of an open lot wears its stripe and name, a closed lot keeps the name alone, the default queue neither", () => {
  const noop = (): void => undefined;
  const lots = [
    { id: "L1", project_key: "k", name: "Sprint A", created_by: "op", created_at: "2026-11-27T10:00:00Z", closed_at: null, color: 3 },
    { id: "L2", project_key: "k", name: "Old lot", created_by: "op", created_at: "2026-11-01T10:00:00Z", closed_at: "2026-11-20T10:00:00Z", color: null }
  ];
  act(() => {
    root.render(
      React.createElement(RoadmapBoard, {
        items: [card("in-open", { lot_id: "L1" }), card("in-closed", { lot_id: "L2" }), card("plain", { lot_id: "default" })],
        lots,
        showArchived: false,
        hasActiveFilters: false,
        onClearFilters: noop,
        loaded: true,
        error: null,
        dragId: null,
        dropCol: null,
        onDragStartItem: noop,
        onDragEndItem: noop,
        onDragOverCol: noop,
        onDragLeaveCol: noop,
        onDropCol: noop,
        onOpen: noop,
        onMenu: noop,
        onPrio: noop,
        onArchiveAll: noop,
        archiveAllBusy: false,
        t
      })
    );
  });
  const open = boardCardOf("in-open");
  expect(open.classList.contains("rm-card-lot")).toBe(true);
  expect(open.style.getPropertyValue("--lot-color")).toBe("var(--lot-3)");
  expect(open.querySelector(".rm-badge-lot")?.textContent).toBe("Sprint A");
  const closed = boardCardOf("in-closed");
  expect(closed.classList.contains("rm-card-lot")).toBe(false);
  expect(closed.querySelector(".rm-badge-lot")?.textContent).toBe("Old lot");
  const plain = boardCardOf("plain");
  expect(plain.classList.contains("rm-card-lot")).toBe(false);
  expect(plain.querySelector(".rm-badge-lot")).toBeNull();
});

const TAG = "a".repeat(64);
const LOT_L1 = { id: "L1", project_key: "k", name: "Lot one", created_by: "op", created_at: "2026-11-27T10:00:00Z", closed_at: null, color: 1 };

async function selectLot(name: string): Promise<void> {
  await act(async () => {
    container.querySelector<HTMLElement>(".wf-lot-trigger")!.click();
  });
  const entry = [...document.querySelectorAll<HTMLElement>(".context-menu-item")].find(
    (b) => b.querySelector(".wf-lot-name")?.textContent === name
  );
  await act(async () => {
    entry!.click();
  });
  await settle();
}

async function openBoardMenu(id: string): Promise<HTMLButtonElement[]> {
  await act(async () => {
    boardCardOf(id).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  });
  return [...document.querySelectorAll<HTMLButtonElement>('.context-menu [role="menuitem"]')];
}

const menuEntry = (entries: HTMLButtonElement[], key: string): HTMLButtonElement | undefined =>
  entries.find((b) => (b.textContent ?? "").includes(key));

// Mutation: `lot.appendToQueue(item)` back to the view's `queueItem(item)` sends a named lot's card
// to the default queue, which the broker refuses.
test("adding a named lot's card to the queue from the board menu orders its own lot, never the default queue", async () => {
  lotFake = { lots: [LOT_L1], writable: true, queue: [] };
  cards = [card("x", { lot_id: "L1" })];
  await mountRoadmap();
  await selectLot("Lot one");
  const entries = await openBoardMenu("x");
  await act(async () => {
    menuEntry(entries, "roadmap.menuQueue")!.click();
  });
  await settle();
  expect(lotOrders).toEqual([{ lotId: "L1", waves: [["x"]], rev: 4 }]);
  expect(reorders).toEqual([]);
});

// Mutation: the menu choosing on `item.queue` alone offers Add for a card its lot already queues,
// since the card list serves a named lot's rank as null.
test("a named lot's card queued in the lot shown below reads Remove in its board menu, though the list serves no rank", async () => {
  lotFake = { lots: [LOT_L1], writable: true, queue: [{ card_id: "x", queue: 1, content_rev: 1, dispatch_state_tag: TAG }] };
  cards = [card("x", { lot_id: "L1" })];
  await mountRoadmap();
  await selectLot("Lot one");
  const entries = await openBoardMenu("x");
  expect(menuEntry(entries, "roadmap.queueRemove")).toBeDefined();
  expect(menuEntry(entries, "roadmap.menuQueue")).toBeUndefined();
});

// Mutation: dropping `lot.readOnlyFor(item)` leaves the queue entry live on a read-only replica.
test("on a read-only replica the queue entry of a named lot's card is disabled, a default card's is not", async () => {
  lotFake = { lots: [LOT_L1], writable: false, queue: [] };
  cards = [card("x", { lot_id: "L1" }), card("d", {})];
  await mountRoadmap();
  expect(menuEntry(await openBoardMenu("x"), "roadmap.menuQueue")?.disabled).toBe(true);
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  expect(menuEntry(await openBoardMenu("d"), "roadmap.menuQueue")?.disabled).toBe(false);
});

// Mutation: `buildStackIntoQueue(lot.source, ...)` back to the default `queue` builds the order
// from ranks the card list hides, and drops the lot's own head from the waves.
test("a stack in a named lot's lane orders that lot from its own ranks", async () => {
  lotFake = {
    lots: [LOT_L1],
    writable: true,
    queue: [
      { card_id: "a", queue: 1, content_rev: 1, dispatch_state_tag: TAG },
      { card_id: "b", queue: 2, content_rev: 1, dispatch_state_tag: TAG },
      { card_id: "c", queue: 3, content_rev: 1, dispatch_state_tag: TAG }
    ]
  };
  cards = [
    card("p", { lot_id: "L1" }),
    card("a", { lot_id: "L1", depends_on: ["p"] }),
    card("b", { lot_id: "L1" }),
    card("c", { lot_id: "L1" })
  ];
  await mountRoadmap();
  await selectLot("Lot one");
  await stackBelow("c", "a");
  expect(upserts).toEqual([{ id: "c", depends_on: ["p"] }]);
  expect(reorders).toEqual([]);
  expect(lotOrders).toEqual([{ lotId: "L1", waves: [["p"], ["a", "c"], ["b"]], rev: 4 }]);
});

async function rightClickCanvas(scope: ParentNode): Promise<string[]> {
  await act(async () => {
    scope
      .querySelector(".wf-canvas")!
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
  });
  const labels = [...document.querySelectorAll(".context-menu-item")].map((b) => b.textContent ?? "");
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  return labels;
}

// Mutation: `canCreate={lot.canCreate}` dropped from either lane (inline or fullscreen) offers
// a creation that lands in the default queue from a named lot.
test("neither the inline nor the fullscreen lane of a named lot offers a creation, while the default lane does", async () => {
  lotFake = { lots: [LOT_L1], writable: true, queue: [] };
  cards = [card("x", { lot_id: "L1" })];
  await mountRoadmap();
  expect(await rightClickCanvas(container)).toEqual(["roadmap.wf.createHere"]);
  await selectLot("Lot one");
  expect(await rightClickCanvas(container)).toEqual([]);
  await act(async () => {
    container.querySelector<HTMLElement>('.wf-head .icon-btn[title="roadmap.wf.fullscreen"]')!.click();
  });
  const full = document.querySelector(".wf-modal")!;
  expect(full).not.toBeNull();
  expect(await rightClickCanvas(full)).toEqual([]);
});

test("the inline and the fullscreen lane of a named lot badge a queued card done elsewhere", async () => {
  lotFake = {
    lots: [LOT_L1],
    writable: true,
    queue: [{ card_id: "x", queue: 1, content_rev: 1, dispatch_state_tag: TAG }],
    doneElsewhere: [{ card_id: "x", status: "done" }]
  };
  cards = [card("x", { lot_id: "L1" })];
  await mountRoadmap();
  await selectLot("Lot one");
  const nodeBadge = (scope: string): string => document.querySelector(`${scope} .wf-node .wf-elsewhere`)?.textContent ?? "";
  expect(nodeBadge(".wf-lane")).toContain("roadmap.lot.doneElsewhere.done");
  await act(async () => {
    container.querySelector<HTMLElement>('.wf-head .icon-btn[title="roadmap.wf.fullscreen"]')!.click();
  });
  expect(nodeBadge(".wf-modal")).toContain("roadmap.lot.doneElsewhere.done");
});

// Mutation: dropping `lot.readOnlyFor(item)` from Remove leaves it live on a read-only replica.
test("on a read-only replica Remove of a queued named lot's card is disabled too", async () => {
  lotFake = { lots: [LOT_L1], writable: false, queue: [{ card_id: "x", queue: 1, content_rev: 1, dispatch_state_tag: TAG }] };
  cards = [card("x", { lot_id: "L1" })];
  await mountRoadmap();
  await selectLot("Lot one");
  expect(menuEntry(await openBoardMenu("x"), "roadmap.queueRemove")?.disabled).toBe(true);
});

// Mutation: the detail modal given the card as listed (rank null) offers Add for a card its lot queues.
test("the detail of a card queued in the lot shown below reads Remove", async () => {
  lotFake = { lots: [LOT_L1], writable: true, queue: [{ card_id: "x", queue: 1, content_rev: 1, dispatch_state_tag: TAG }] };
  cards = [card("x", { lot_id: "L1" })];
  await mountRoadmap();
  await selectLot("Lot one");
  await act(async () => {
    boardCardOf("x").click();
  });
  const actions = [...document.querySelectorAll(".rm-detail-actions button")].map((b) => b.textContent ?? "");
  expect(actions.some((a) => a.includes("roadmap.queueRemove"))).toBe(true);
  expect(actions.some((a) => a.includes("roadmap.queueAdd"))).toBe(false);
});

// Mutation: without `queueHintFor`, a card of a lot other than the one shown offers Add although
// its rank is unknown here, so it may be queued already.
test("a card of another named lot offers its queue entry disabled, with a hint to show its lot, in menu and detail", async () => {
  lotFake = { lots: [LOT_L1], writable: true, queue: [] };
  cards = [card("x", { lot_id: "L1" })];
  await mountRoadmap();
  const entry = menuEntry(await openBoardMenu("x"), "roadmap.menuQueue");
  expect(entry?.disabled).toBe(true);
  expect(entry?.querySelector(".context-menu-hint")?.textContent).toBe("roadmap.lot.showLotHint");
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  await act(async () => {
    boardCardOf("x").click();
  });
  const add = [...document.querySelectorAll<HTMLButtonElement>(".rm-detail-actions button")].find((b) =>
    (b.textContent ?? "").includes("roadmap.queueAdd")
  );
  expect(add?.disabled).toBe(true);
  expect(document.querySelector(".rm-detail-queue-hint")?.textContent).toBe("roadmap.lot.showLotHint");
});

// Mutation: the stack guard moved after the dependency write lets a stack rewrite depends_on
// while the lot cannot be ordered yet.
test("a stack in a named lot whose state is still loading writes nothing, not even the dependencies", async () => {
  lotFake = { lots: [LOT_L1], writable: true, queue: [], statePending: true };
  cards = [
    // The target has a dependency to share, so the drop is a stack that adopts it (siblingDeps).
    card("h", { lot_id: "L1", status: "in_progress", locked: true, locked_by: "peer-1", locked_at: "2026-11-29T10:00:00Z", depends_on: ["p"] }),
    card("c", { lot_id: "L1" }),
    card("p", { lot_id: "L1" })
  ];
  await mountRoadmap();
  await selectLot("Lot one");
  const head = [...container.querySelectorAll<HTMLElement>(".wf-node")].find((n) => n.textContent?.includes("h"))!;
  const transform = container.querySelector<HTMLElement>(".wf-world")!.style.transform;
  const [, tx, ty, z] = /translate\(([-\d.]+)px, ([-\d.]+)px\) scale\(([\d.]+)\)/.exec(transform)!.map(Number);
  const wx = parseFloat(head.style.left) + sharedWorkflow.WF_NODE_W / 2;
  const wy = parseFloat(head.style.top) + sharedWorkflow.WF_NODE_H * 1.5;
  const drop = new MouseEvent("drop", { bubbles: true, cancelable: true, clientX: wx * z! + tx!, clientY: wy * z! + ty! });
  Object.defineProperty(drop, "dataTransfer", { value: { getData: () => "c", dropEffect: "" } });
  await act(async () => {
    container.querySelector(".wf-canvas")!.dispatchEvent(drop);
  });
  await settle();
  expect(upserts).toEqual([]);
  expect(lotOrders).toEqual([]);
});

