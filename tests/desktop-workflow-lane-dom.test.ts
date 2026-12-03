// A card whose depends_on matches no single item is held back by the
// dispatcher; the lane must say so on the card itself.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Root } from "../desktop/tests-support/react-test-harness"; // type-only: erased, no runtime resolution
import type { RoadmapItem } from "../desktop/src/shared/types";
import { mockStore, storeMockStubs } from "./_store-mock";
import * as workflow from "../desktop/src/shared/workflow.ts";

// bun does not resolve the tsconfig-only `@shared/*` alias from the repo root.
mock.module("@shared/workflow", () => ({ ...workflow }));
const { queueSourceOf } = workflow;

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const { act, React, createRoot, create } = await import(
  "../desktop/tests-support/react-test-harness"
);

interface FakeDeckState {
  dict: Record<string, string>;
  config: null;
  showToast(): void;
  updateConfig(): void;
}

function initialFakeState(): FakeDeckState {
  return {
    dict: { "roadmap.wf.unknownDep": "unknown dependency {id}" },
    config: null,
    showToast: () => {},
    updateConfig: () => {},
  };
}

const fakeUseDeck = create<FakeDeckState>(() => initialFakeState());

mockStore({ useDeck: fakeUseDeck, ...storeMockStubs });

const { WorkflowLane } = await import(
  "../desktop/src/renderer/src/components/WorkflowLane"
);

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
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  fakeUseDeck.setState(initialFakeState(), true);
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

async function mountLane(
  items: RoadmapItem[],
  handlers: {
    onReorder?: (ids: string[], waves: string[][]) => void;
    onStack?: (...a: unknown[]) => void;
    onCreateAt?: (...a: unknown[]) => void;
    source?: workflow.QueueSource;
    canOrder?: boolean;
    canCreate?: boolean;
    canDispatch?: boolean;
    hasLead?: boolean;
    elsewhereBadge?: (cardId: string) => ReturnType<typeof React.createElement> | null;
  } = {},
): Promise<void> {
  const noop = (): void => {};
  await act(async () => {
    root.render(
      React.createElement(WorkflowLane, {
        hasLead: false,
        onToggleFull: noop,
        onDispatch: noop,
        onOpen: noop,
        onMenu: noop,
        onReorder: noop,
        onCreateAt: noop,
        onAddDep: noop,
        onRemoveDep: noop,
        onStack: noop,
        ...handlers,
        source: handlers.source ?? queueSourceOf(items),
      }),
    );
  });
}

function unknownBadges(): string[] {
  return [...container.querySelectorAll<HTMLElement>(".wf-badge-unknown")].map(
    (b) => b.textContent ?? "",
  );
}

const DONE_ID = "dddddddd-1111-4000-8000-000000000001";

test("a card depending on an unknown id shows the badge with the id8", async () => {
  await mountLane([
    card("head", { queue: 1, depends_on: ["0123456789abcdef"] }),
  ]);
  expect(unknownBadges()).toEqual(["unknown dependency 01234567"]);
});

test("a card whose dependencies all resolve shows no unknown-dependency badge", async () => {
  await mountLane([
    card("head", { queue: 1, depends_on: [DONE_ID.slice(0, 8)] }),
    card(DONE_ID, { status: "done" }),
  ]);
  expect(unknownBadges()).toEqual([]);
});

function nodeOf(id: string): HTMLElement {
  const title = [...container.querySelectorAll<HTMLElement>(".wf-node-title")].find(
    (el) => el.textContent === id,
  );
  return title!.closest<HTMLElement>(".wf-node")!;
}

test("a card's badge row opens with what the view says of that card, locked or not", async () => {
  await mountLane(
    [card("free", { queue: 1 }), card("held", { queue: 2, locked: true, locked_by: "a-long-peer-id" }), card("quiet", { queue: 3 })],
    { elsewhereBadge: (id) => (id === "quiet" ? null : React.createElement("em", { className: "probe" }, id)) },
  );
  const first = (id: string): string[] => {
    const el = nodeOf(id).querySelector(".wf-node-badges")!.firstElementChild!;
    return [el.className, el.textContent ?? ""];
  };
  expect(first("free")).toEqual(["probe", "free"]);
  expect(first("held")).toEqual(["probe", "held"]);
  expect(first("quiet")[0]).toContain("rm-badge-queue");
});

function worldZoom(): number {
  const transform = container.querySelector<HTMLElement>(".wf-world")!.style.transform;
  return Number(/scale\(([\d.]+)\)/.exec(transform)![1]);
}

async function stackBelow(id: string, targetId: string): Promise<void> {
  const from = nodeOf(id);
  const to = nodeOf(targetId);
  const zoom = worldZoom();
  const dx = (parseFloat(to.style.left) - parseFloat(from.style.left)) * zoom;
  const dy = (parseFloat(to.style.top) + workflow.WF_NODE_H - parseFloat(from.style.top)) * zoom;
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
}

function recorder(): {
  reorders: [string[], string[][]][];
  stacks: unknown[][];
  onReorder: (ids: string[], waves: string[][]) => void;
  onStack: (...a: unknown[]) => void;
} {
  const reorders: [string[], string[][]][] = [];
  const stacks: unknown[][] = [];
  return {
    reorders,
    stacks,
    onReorder: (ids, waves) => void reorders.push([ids, waves]),
    onStack: (...a) => void stacks.push(a),
  };
}

test("dropping a card below a dependency-free card commits the card into that wave", async () => {
  const rec = recorder();
  await mountLane(
    [card("a", { queue: 1 }), card("b", { queue: 2 }), card("c", { queue: 3 })],
    rec,
  );
  await stackBelow("c", "a");
  expect(rec.stacks).toEqual([]);
  expect(rec.reorders).toEqual([[["a", "c", "b"], [["a", "c"], ["b"]]]]);
});

test("dropping a card below a card of its own wave commits nothing", async () => {
  const rec = recorder();
  await mountLane([card("a", { queue: 1 }), card("c", { queue: 1 })], rec);
  await stackBelow("c", "a");
  expect(rec.reorders).toEqual([]);
  expect(rec.stacks).toEqual([]);
});

test("dropping the first card of a wave below a card of its own wave commits nothing", async () => {
  const rec = recorder();
  await mountLane([card("a", { queue: 1 }), card("c", { queue: 1 })], rec);
  await stackBelow("a", "c");
  expect(rec.reorders).toEqual([]);
  expect(rec.stacks).toEqual([]);
});

test("dropping a card below a card with dependencies hands them to onStack and commits no reorder itself", async () => {
  const rec = recorder();
  await mountLane(
    [
      card("p", { queue: 1 }),
      card("a", { queue: 2, depends_on: ["p"] }),
      card("c", { queue: 3 }),
    ],
    rec,
  );
  await stackBelow("c", "a");
  expect(rec.stacks).toEqual([["c", "a", ["p"]]]);
  expect(rec.reorders).toEqual([]);
});

test("dropping a queued card with the same dependencies below a card still reaches onStack", async () => {
  const rec = recorder();
  await mountLane(
    [
      card("p", { queue: 1 }),
      card("a", { queue: 2, depends_on: ["p"] }),
      card("c", { queue: 3, depends_on: ["p"] }),
    ],
    rec,
  );
  await stackBelow("c", "a");
  expect(rec.stacks).toEqual([["c", "a", ["p"]]]);
});

test("a directive card dropped below a card keeps a wave of its own", async () => {
  const rec = recorder();
  await mountLane(
    [card("a", { queue: 1 }), card("b", { queue: 2 }), card("d", { queue: 3, kind: "directive", target_peer_ids: [] })],
    rec,
  );
  await stackBelow("d", "a");
  expect(rec.reorders).toEqual([[["a", "d", "b"], [["a"], ["d"], ["b"]]]]);
});

test("a card with an unqueued dependency pulls it in before the target wave and joins that wave", async () => {
  const rec = recorder();
  await mountLane(
    [
      card("a", { queue: 1 }),
      card("b", { queue: 2 }),
      card("c", { queue: 3, depends_on: ["q"] }),
      card("q"),
    ],
    rec,
  );
  await stackBelow("c", "a");
  expect(rec.stacks).toEqual([]);
  expect(rec.reorders).toEqual([[["q", "a", "c", "b"], [["q"], ["a", "c"], ["b"]]]]);
});

test("a card with a two-level unqueued closure pulls it in dependency-first before the target wave", async () => {
  const rec = recorder();
  await mountLane(
    [
      card("a", { queue: 1 }),
      card("b", { queue: 2 }),
      card("c", { queue: 3, depends_on: ["q"] }),
      card("q", { depends_on: ["r"] }),
      card("r"),
    ],
    rec,
  );
  await stackBelow("c", "a");
  expect(rec.reorders).toEqual([[["r", "q", "a", "c", "b"], [["r"], ["q"], ["a", "c"], ["b"]]]]);
});

async function dragSideways(id: string, dxWorld: number): Promise<void> {
  const from = nodeOf(id);
  const dx = dxWorld * worldZoom();
  const canvas = container.querySelector<HTMLElement>(".wf-canvas")!;
  const at = (type: string, x: number): MouseEvent =>
    new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 1000 });
  await act(async () => {
    from.dispatchEvent(at("mousedown", 1000));
  });
  await act(async () => {
    canvas.dispatchEvent(at("mousemove", 1000 + dx));
  });
  await act(async () => {
    canvas.dispatchEvent(at("mouseup", 1000 + dx));
  });
}

test("a stacked card dragged sideways into the gap after its column leaves the wave although the flat order is unchanged", async () => {
  const rec = recorder();
  await mountLane([card("a", { queue: 1 }), card("c", { queue: 1 }), card("b", { queue: 2 })], rec);
  // Card centre starts at WF_NODE_W / 2; the gap between column 0 and 1 spans WF_NODE_W..WF_PITCH_X.
  await dragSideways("c", (workflow.WF_NODE_W + workflow.WF_PITCH_X) / 2 - workflow.WF_NODE_W / 2);
  expect(rec.stacks).toEqual([]);
  expect(rec.reorders).toEqual([[["a", "c", "b"], [["a"], ["c"], ["b"]]]]);
});

const columnCentre = (col: number): number => col * workflow.WF_PITCH_X + workflow.WF_NODE_W / 2;
const gapAfter = (col: number): number => col * workflow.WF_PITCH_X + (workflow.WF_NODE_W + workflow.WF_PITCH_X) / 2;

test("a singleton card dropped back into its own gap commits nothing", async () => {
  const rec = recorder();
  await mountLane([card("a", { queue: 1 }), card("b", { queue: 2 }), card("c", { queue: 3 })], rec);
  await dragSideways("b", gapAfter(0) - columnCentre(1));
  expect(rec.stacks).toEqual([]);
  expect(rec.reorders).toEqual([]);
});

test("a singleton card dragged into another gap commits its new order as solo waves", async () => {
  const rec = recorder();
  await mountLane([card("a", { queue: 1 }), card("b", { queue: 2 }), card("c", { queue: 3 })], rec);
  await dragSideways("a", gapAfter(1) - columnCentre(0));
  expect(rec.reorders).toEqual([[["b", "a", "c"], [["b"], ["a"], ["c"]]]]);
});

function ranked(...ids: string[][]): { card_id: string; queue: number; content_rev: number; dispatch_state_tag: string }[] {
  return ids.flatMap((wave, i) => wave.map((card_id) => ({ card_id, queue: i + 1, content_rev: 1, dispatch_state_tag: "t" })));
}

function shownTitles(): string[] {
  return [...container.querySelectorAll<HTMLElement>(".wf-node-title")].map((el) => el.textContent ?? "");
}

// Mutation: `laneItems(items, source.lotId)` back to `laneItems(items)` empties a named lot's lane.
test("a named lot's lane shows its own queue and no card of the default queue", async () => {
  const items = [card("d", { queue: 1 }), card("x", { lot_id: "L1" }), card("y", { lot_id: "L1" })];
  await mountLane(items, { source: workflow.lotQueueSource(queueSourceOf(items), "L1", ranked(["x"], ["y"])) });
  expect(shownTitles()).toEqual(["x", "y"]);
});

test("the default lane hides a card of a named lot", async () => {
  await mountLane([card("d", { queue: 1 }), card("x", { lot_id: "L1" })]);
  expect(shownTitles()).toEqual(["d"]);
});

test("a card stacked in a named lot pulls its unqueued dependency of the same lot, never one of another lot", async () => {
  const rec = recorder();
  const items = [
    card("a", { lot_id: "L1" }),
    card("b", { lot_id: "L1" }),
    card("c", { lot_id: "L1", depends_on: ["q", "z"] }),
    card("q", { lot_id: "L1" }),
    card("z", { lot_id: "L2" }),
  ];
  await mountLane(items, {
    ...rec,
    source: workflow.lotQueueSource(queueSourceOf(items), "L1", ranked(["a"], ["b"], ["c"])),
  });
  await stackBelow("c", "a");
  expect(rec.reorders).toEqual([[["q", "a", "c", "b"], [["q"], ["a", "c"], ["b"]]]]);
});

// Mutation: `enqueueClosure(items, id, source.lotId)` back to two arguments leaves the lot's own
// unqueued dependency behind, while the other lot's dependency must stay out either way.
test("a card moved to a gap of a named lot pulls its unqueued dependency of the same lot, never one of another lot", async () => {
  const rec = recorder();
  const items = [
    card("a", { lot_id: "L1" }),
    card("b", { lot_id: "L1" }),
    card("c", { lot_id: "L1", depends_on: ["q", "z"] }),
    card("q", { lot_id: "L1" }),
    card("z", { lot_id: "L2" }),
  ];
  await mountLane(items, {
    ...rec,
    source: workflow.lotQueueSource(queueSourceOf(items), "L1", ranked(["a"], ["b"], ["c"])),
  });
  await dragSideways("c", gapAfter(0) - columnCentre(2));
  expect(rec.reorders).toEqual([[["a", "q", "c", "b"], [["a"], ["q"], ["c"], ["b"]]]]);
});

async function dropFromBoard(id: string): Promise<void> {
  const canvas = container.querySelector<HTMLElement>(".wf-canvas")!;
  const ev = new MouseEvent("drop", { bubbles: true, cancelable: true, clientX: 5000, clientY: 1000 });
  Object.defineProperty(ev, "dataTransfer", { value: { getData: () => id, dropEffect: "" } });
  await act(async () => {
    canvas.dispatchEvent(ev);
  });
}

test("a board card dropped on a lane that takes it joins the queue", async () => {
  const rec = recorder();
  await mountLane([card("a", { queue: 1 }), card("c")], rec);
  await dropFromBoard("c");
  expect(rec.reorders.length).toBe(1);
});

// Mutation: dropping the lot check of `droppable` lets a drop move a card across lots.
test("a board card of another lot dropped on a named lane is refused and points to the move entry", async () => {
  const rec = recorder();
  const toasts: string[] = [];
  fakeUseDeck.setState({ showToast: ((key: string) => void toasts.push(key)) as () => void });
  const items = [card("a", { lot_id: "L1" }), card("c")];
  await mountLane(items, { ...rec, source: workflow.lotQueueSource(queueSourceOf(items), "L1", ranked(["a"])) });
  await dropFromBoard("c");
  expect(rec.reorders).toEqual([]);
  expect(toasts).toEqual(["roadmap.lot.dropOtherLot"]);
});

// Mutation: dropping `!canOrder ||` from `droppable` lets a read-only lane take a board card.
test("a lane that may not be ordered from here takes no board card", async () => {
  const rec = recorder();
  await mountLane([card("a", { queue: 1 }), card("c")], { ...rec, canOrder: false });
  await dropFromBoard("c");
  expect(rec.reorders).toEqual([]);
});

test("a lane that may not be ordered from here commits no drag and keeps Clear disabled", async () => {
  const rec = recorder();
  await mountLane([card("a", { queue: 1 }), card("b", { queue: 2 }), card("c", { queue: 3 })], { ...rec, canOrder: false });
  await dragSideways("a", gapAfter(1) - columnCentre(0));
  expect(rec.reorders).toEqual([]);
  const clear = [...container.querySelectorAll<HTMLButtonElement>(".wf-head .btn")].find((b) =>
    (b.textContent ?? "").includes("roadmap.wf.clearQueue"),
  );
  expect(clear?.disabled).toBe(true);
});

async function releaseLinkInTheVoid(fromId: string): Promise<void> {
  const port = nodeOf(fromId).querySelector<HTMLElement>(".wf-port")!;
  const canvas = container.querySelector<HTMLElement>(".wf-canvas")!;
  const at = (type: string, x: number, y: number): MouseEvent =>
    new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
  await act(async () => {
    port.dispatchEvent(at("mousedown", 1000, 1000));
  });
  await act(async () => {
    canvas.dispatchEvent(at("mousemove", 1600, 1400));
  });
  await act(async () => {
    canvas.dispatchEvent(at("mouseup", 1600, 1400));
  });
}

test("a lane that creates offers its right-click entry and turns a link released in the void into a draft", async () => {
  const created: unknown[][] = [];
  await mountLane([card("a", { queue: 1 })], { onCreateAt: (...a) => void created.push(a) });
  await releaseLinkInTheVoid("a");
  expect(created.length).toBe(1);
  await act(async () => {
    container.querySelector(".wf-canvas")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 50 }));
  });
  expect(document.querySelectorAll(".context-menu-item").length).toBe(1);
});

// Mutations: `canCreate` dropped from the right-click handler or from the link release lets a
// creation land in the default queue from a named lot's lane.
test("a lane that may not create offers no right-click entry and creates nothing from a link released in the void", async () => {
  const created: unknown[][] = [];
  await mountLane([card("a", { queue: 1 })], { canCreate: false, onCreateAt: (...a) => void created.push(a) });
  await releaseLinkInTheVoid("a");
  await act(async () => {
    container.querySelector(".wf-canvas")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 50 }));
  });
  expect(created).toEqual([]);
  expect(document.querySelectorAll(".context-menu-item").length).toBe(0);
});

// Mutation: dropping `!canDispatch ||` from the send button leaves it live while the lot is held elsewhere.
test("the send button follows canDispatch even with a lead and a queued card", async () => {
  const send = (): HTMLButtonElement => container.querySelector<HTMLButtonElement>(".rm-dispatch-btn")!;
  await mountLane([card("a", { queue: 1 })], { hasLead: true });
  expect(send().disabled).toBe(false);
  await mountLane([card("a", { queue: 1 })], { hasLead: true, canDispatch: false });
  expect(send().disabled).toBe(true);
});
