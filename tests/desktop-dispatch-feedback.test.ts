import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { Root } from "../desktop/tests-support/react-test-harness";
import type {
  AssignResult,
  DispatchResult,
  RoadmapItem,
  RoadmapSyncStatus,
  StopResult,
} from "../desktop/src/shared/types.ts";
import { assignFeedback, dispatchFeedback, stopFeedback } from "../desktop/src/renderer/src/dispatch-feedback.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EN_DEFAULTS } from "../desktop/src/main/i18n.ts";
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
import * as sharedHoldGesture from "../desktop/src/shared/hold-gesture.ts";
import * as roadmapAppend from "../shared/roadmap-append.ts";

const LOCALES = join(import.meta.dir, "..", "desktop", "locales");
const member = (id: string) => ({ id, title: id, kind: "feature" });
const LOT_REFUSALS = [
  "lot_execution_held",
  "lot_execution_interrupted",
  "lot_execution_not_started",
  "lot_execution_unproven",
  "lot_execution_grantee",
  "lot_execution_controller",
  "lot_execution_stale",
  "lot_execution_replica",
  "lot_frontier_too_wide",
];

describe("selection", () => {
  const dispatchCases: Array<[string, DispatchResult, string, string, Record<string, number>?]> = [
    ["whole wave sent", { sent: true, delivery: "sent", dispatched: [member("a"), member("b")] }, "toast.dispatched", "success"],
    [
      "sent with cards left out",
      { sent: true, delivery: "sent", dispatched: [member("a"), member("b")], notSent: [member("c")] },
      "toast.dispatchPartial",
      "info",
      { sent: 2, n: 1 },
    ],
    ["pre-atomic single send", { sent: true, title: "a" }, "toast.dispatched", "success"],
    [
      "pre-atomic partial falls back on count",
      { sent: true, count: 3, notSent: [member("d")] },
      "toast.dispatchPartial",
      "info",
      { sent: 3, n: 1 },
    ],
    ["unknown", { sent: false, delivery: "unknown", reason: "unconfirmed", unconfirmed: [member("a")] }, "toast.orderUnconfirmed", "info"],
    [
      "unknown with cards left out",
      { sent: false, delivery: "unknown", reason: "unconfirmed", notSent: [member("c")] },
      "toast.orderUnconfirmed",
      "info",
    ],
    ["card-changed", { sent: false, delivery: "not-sent", reason: "card-changed", notSent: [member("a")] }, "toast.orderCardChanged", "info"],
    ["queue-changed", { sent: false, delivery: "not-sent", reason: "queue-changed" }, "toast.orderCardChanged", "info"],
    ["ineligible", { sent: false, delivery: "not-sent", reason: "ineligible" }, "toast.orderCardChanged", "info"],
    [
      "pre-atomic wave with cards announced then closed",
      { sent: true, count: 2, titles: ["a", "b"], dispatched: [member("a"), member("b")], skipped: [member("c")] },
      "toast.dispatchSkipped",
      "info",
      { sent: 2, n: 1 },
    ],
    [
      "pre-atomic wave whose every announced card closed",
      { sent: true, skipped: [member("a"), member("b")] },
      "toast.dispatchSkipped",
      "info",
      { sent: 0, n: 2 },
    ],
    ["write-failed", { sent: false, delivery: "not-sent", reason: "write-failed" }, "toast.orderNotSent", "info"],
    ["cancelled-before-execution", { sent: false, delivery: "not-sent", reason: "cancelled-before-execution" }, "toast.orderNotSent", "info"],
    ...LOT_REFUSALS.map(
      (reason): [string, DispatchResult, string, string] => [reason, { sent: false, delivery: "not-sent", reason }, "toast.orderNotSent", "info"]
    ),
    ["error", { sent: false, reason: "error" }, "toast.dispatchFailed", "info"],
    ["empty-queue", { sent: false, reason: "empty-queue" }, "toast.dispatchFailed", "info"],
    ["no-lead", { sent: false, reason: "no-lead" }, "toast.dispatchNoLead", "info"],
    ["a directive in a lot wave", { sent: false, delivery: "not-sent", reason: "lot_directive" }, "toast.lotDirective", "info"],
    ["a card another session holds", { sent: false, delivery: "not-sent", reason: "card-locked" }, "toast.orderCardLocked", "info"],
    ["a lot card from a paired companion", { sent: false, delivery: "not-sent", reason: "lot_remote" }, "toast.orderNotSent", "info"],
    ["a quarantined lot", { sent: false, delivery: "not-sent", reason: "lot_quarantined" }, "roadmap.lot.refused.lot_quarantined", "info"],
    ["a lot at its execution limit", { sent: false, delivery: "not-sent", reason: "lot_executions_full" }, "roadmap.lot.refused.lot_executions_full", "info"],
  ];
  for (const [name, result, key, level, params] of dispatchCases) {
    test(`dispatch, ${name} -> ${key} (${level})`, () => {
      expect(dispatchFeedback(result)).toEqual({ key, level, ...(params ? { params } : {}) } as never);
    });
  }

  const assignCases: Array<[string, AssignResult, string, string]> = [
    ["sent", { sent: true, delivery: "sent" }, "toast.assignSent", "success"],
    ["unknown", { sent: false, delivery: "unknown", reason: "unconfirmed" }, "toast.orderUnconfirmed", "info"],
    ["card-changed", { sent: false, delivery: "not-sent", reason: "card-changed" }, "toast.orderCardChanged", "info"],
    ["ineligible", { sent: false, delivery: "not-sent", reason: "ineligible" }, "toast.orderCardChanged", "info"],
    ["a card another session holds", { sent: false, delivery: "not-sent", reason: "card-locked" }, "toast.orderCardLocked", "info"],
    ["pre-atomic, card closed after the announce", { sent: true, writeSkipped: true }, "toast.assignSkipped", "info"],
    ["write-failed", { sent: false, delivery: "not-sent", reason: "write-failed" }, "toast.orderNotSent", "info"],
    ["cancelled-before-execution", { sent: false, delivery: "not-sent", reason: "cancelled-before-execution" }, "toast.orderNotSent", "info"],
    ...LOT_REFUSALS.map(
      (reason): [string, AssignResult, string, string] => [reason, { sent: false, delivery: "not-sent", reason }, "toast.orderNotSent", "info"]
    ),
    ["error", { sent: false, reason: "error" }, "toast.assignFailed", "info"],
    ["a card of a quarantined lot", { sent: false, delivery: "not-sent", reason: "lot_quarantined" }, "roadmap.lot.refused.lot_quarantined", "info"],
    ["a card of a lot at its execution limit", { sent: false, delivery: "not-sent", reason: "lot_executions_full" }, "roadmap.lot.refused.lot_executions_full", "info"],
  ];
  for (const [name, result, key, level] of assignCases) {
    test(`assign, ${name} -> ${key} (${level})`, () => {
      expect(assignFeedback(result)).toEqual({ key, level } as never);
    });
  }

  test("assign, a click that only confirmed an earlier assignment to another peer names that peer and is not a success", () => {
    expect(
      assignFeedback({ sent: false, delivery: "not-sent", reason: "earlier-assignment-sent", earlierTo: "peer-a" })
    ).toEqual({ key: "toast.assignEarlierSent", level: "info", params: { peer: "peer-a" } });
  });

  const stopCases: Array<[string, StopResult, string, string]> = [
    ["card-changed", { stopped: false, via: "none", reason: "card-changed" }, "toast.stopCardChanged", "info"],
    ["not-found", { stopped: false, via: "none", reason: "not-found" }, "toast.stopNotFound", "info"],
    ["no reason", { stopped: false, via: "none" }, "toast.stopFailed", "info"],
    ["supervisor", { stopped: true, via: "supervisor" }, "toast.stopSupervisor", "success"],
    ["broadcast", { stopped: true, via: "broadcast" }, "toast.stopBroadcast", "success"],
    ["no peer", { stopped: true, via: "none" }, "toast.stopNoPeers", "info"],
  ];
  for (const [name, result, key, level] of stopCases) {
    test(`stop, ${name} -> ${key} (${level})`, () => {
      expect(stopFeedback(result)).toEqual({ key, level } as never);
    });
  }

  test("every selected key exists in the main-process fallback dictionary", () => {
    const keys = new Set(
      [
        ...dispatchCases.map((c) => c[2]),
        ...assignCases.map((c) => c[2]),
        ...stopCases.map((c) => c[2]),
      ]
    );
    expect([...keys].filter((k) => EN_DEFAULTS[k] === undefined)).toEqual([]);
  });

  test("each locale carries exactly the placeholders the selection fills, for every selected key", () => {
    const placeholders = (s: string | undefined): string[] => [...(s ?? "").matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
    const en = JSON.parse(readFileSync(join(LOCALES, "en.json"), "utf8")) as Record<string, string>;
    const fr = JSON.parse(readFileSync(join(LOCALES, "fr.json"), "utf8")) as Record<string, string>;
    const selected = [
      ...dispatchCases.map((c) => [c[2], c[4]] as const),
      ...assignCases.map((c) => [c[2], undefined] as const),
      ...stopCases.map((c) => [c[2], undefined] as const),
    ];
    const dicts: Array<[string, Record<string, string>]> = [["en.json", en], ["fr.json", fr], ["EN_DEFAULTS", EN_DEFAULTS]];
    const mismatches = selected.flatMap(([key, params]) => {
      const filled = Object.keys(params ?? {}).sort().join(",");
      return dicts
        .filter(([, dict]) => placeholders(dict[key]).join(",") !== filled)
        .map(([name, dict]) => `${name} ${key}: has {${placeholders(dict[key]).join(",")}}, selection fills {${filled}}`);
    });
    expect(mismatches).toEqual([]);
  });
});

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
mock.module("@shared/hold-gesture", () => sharedHoldGesture);
mock.module("@roadmap-append", () => roadmapAppend);

type ToastCall = { key: string; level: string | undefined; params: unknown };

interface FakeState {
  dict: Record<string, string>;
  view: string;
  mobile: boolean;
  sessions: unknown[];
  brokerStatus: { up: boolean; since: number; lastError: string | null };
  roadmapSync: { status: RoadmapSyncStatus; conflicts: Array<{ local: { id: string } }> };
  showToast: (key: string, level?: string, opts?: { params?: unknown }) => boolean;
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

let toasts: ToastCall[] = [];

const AGENT = { id: "tile-1", name: "Worker", peerId: "peer-worker", status: "running", supervisor: false, lead: true, color: "#888" };

function initialFakeState(): FakeState {
  return {
    dict: {},
    view: "roadmap",
    mobile: false,
    sessions: [AGENT],
    brokerStatus: { up: true, since: 0, lastError: null },
    roadmapSync: { status: { mode: "local" }, conflicts: [] },
    showToast: (key, level, opts) => {
      toasts.push({ key, level, params: opts?.params });
      return true;
    },
    setView: () => {},
    roadmapFiltersCollapsed: false,
    setRoadmapFiltersCollapsed: () => {},
    roadmapSeed: null,
    clearRoadmapSeed: () => {},
    openRoadmapConflict: () => {},
    roadmapConflictsSeed: false,
    openRoadmapConflictsFilter: () => {},
    clearRoadmapConflictsSeed: () => {},
  };
}

const fakeUseDeck = create<FakeState>(() => initialFakeState());
mockStore({
  useDeck: fakeUseDeck,
  ...storeMockStubs,
  roadmapConflictCount: (s: FakeState): number => s.roadmapSync.conflicts.length,
});

const { RoadmapView } = await import("../desktop/src/renderer/src/components/RoadmapView");
const { RoadmapList } = await import("../desktop/src/renderer/src/components/RoadmapList");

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
    ...patch,
  };
}

const QUEUED = card("queued-card", { queue: 1 });
const FREE = card("free-card", {});
const LOCKED = card("locked-card", {
  status: "planned",
  locked: true,
  locked_by: "peer-worker",
  locked_at: "2026-09-01T00:00:00.000Z",
});

let container: HTMLDivElement;
let root: Root;
let cards: RoadmapItem[];
let dispatchResult: DispatchResult;
let assignResult: AssignResult;
let stopResult: StopResult;

beforeEach(() => {
  cards = [QUEUED, FREE, LOCKED];
  toasts = [];
  fakeUseDeck.setState(initialFakeState(), true);
  (window as unknown as { api: object }).api = {
    roadmapSearch: () => Promise.resolve({ items: cards, facets: null }),
    roadmapList: () => Promise.resolve(cards),
    roadmapDispatch: () => Promise.resolve(dispatchResult),
    roadmapAssign: () => Promise.resolve(assignResult),
    roadmapStop: () => Promise.resolve(stopResult),
    notesForCard: () => Promise.resolve([]),
    reportError: () => undefined,
  };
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

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount(view: unknown): Promise<void> {
  await act(async () => {
    root.render(React.createElement(view as never));
  });
  await settle();
}

function buttonByText(scope: ParentNode, text: string, selector = "button"): HTMLElement {
  const all = [...scope.querySelectorAll<HTMLElement>(selector)].filter((b) => b.textContent?.includes(text));
  const last = all[all.length - 1];
  if (!last) throw new Error(`no ${selector} with "${text}"`);
  return last;
}

async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click();
  });
  await settle();
}

async function openCard(cardSelector: string, id: string): Promise<void> {
  const el = [...container.querySelectorAll<HTMLElement>(cardSelector)].find((c) => c.textContent?.includes(id));
  if (!el) throw new Error(`card ${id} is not rendered`);
  await click(el);
}

describe("RoadmapView", () => {
  test("a partial dispatch reads as partial, with its counts, never as the success toast", async () => {
    dispatchResult = { sent: true, delivery: "sent", dispatched: [member("queued-card")], notSent: [member("gone")] };
    await mount(RoadmapView);
    await click(buttonByText(container, "roadmap.dispatchFirst"));
    expect(toasts).toEqual([{ key: "toast.dispatchPartial", level: "info", params: { sent: 1, n: 1 } }]);
  });

  test("a stop refused because the card changed names that reason", async () => {
    stopResult = { stopped: false, via: "none", reason: "card-changed" };
    await mount(RoadmapView);
    await openCard(".rm-card", "locked-card");
    await click(buttonByText(document, "roadmap.stop", ".rm-detail-actions button"));
    await click(buttonByText(document, "roadmap.stop"));
    expect(toasts).toEqual([{ key: "toast.stopCardChanged", level: "info", params: undefined }]);
  });

  test("an unconfirmed assignment is never shown as nothing sent", async () => {
    assignResult = { sent: false, delivery: "unknown", reason: "unconfirmed" };
    await mount(RoadmapView);
    const target = [...container.querySelectorAll<HTMLElement>(".rm-card")].find((c) => c.textContent?.includes("free-card"));
    await act(async () => {
      target!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    await click(buttonByText(document, "roadmap.menuAssign", '.context-menu [role="menuitem"]'));
    await click(buttonByText(document, "peer-worker", ".rm-assign-row"));
    expect(toasts).toEqual([{ key: "toast.orderUnconfirmed", level: "info", params: undefined }]);
  });

  test("an assignment that only confirmed an earlier one to another peer names that peer", async () => {
    assignResult = { sent: false, delivery: "not-sent", reason: "earlier-assignment-sent", earlierTo: "peer-a" };
    await mount(RoadmapView);
    const target = [...container.querySelectorAll<HTMLElement>(".rm-card")].find((c) => c.textContent?.includes("free-card"));
    await act(async () => {
      target!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    await click(buttonByText(document, "roadmap.menuAssign", '.context-menu [role="menuitem"]'));
    await click(buttonByText(document, "peer-worker", ".rm-assign-row"));
    expect(toasts).toEqual([{ key: "toast.assignEarlierSent", level: "info", params: { peer: "peer-a" } }]);
  });
});

describe("RoadmapList", () => {
  test("the mobile list opens the lot conflicts it knows, naming their cards", async () => {
    const lot = "10717171-aaaa-bbbb-cccc-dddddddddddd";
    const snapshot = { name: "Release", color: 2, closed_at: null, created_by: "deck", created_at: "", members: [FREE.id], waves: [], execution_refs: [] };
    Object.assign((window as unknown as { api: object }).api, {
      onRoadmapLotProposals: () => () => undefined,
      roadmapLotProposals: () => Promise.resolve([]),
      roadmapLotConflict: (id: string) =>
        Promise.resolve({
          kind: "read",
          broker_id: "principal",
          effects: { kind: "unsupported" },
          input: {
            conflict_id: id, project_key: "p", revision: 1, lot_ids: [lot], card_ids: [FREE.id], reasons: ["name"],
            state: "open", merged_into: null, resolution_id: null, bases: [], branches: [], unreadable: 0,
            current: [{ lot_id: lot, upstream_rev: 1, queue_rev: 1, snapshot, purged: null }], default_queue_rev: 1,
          },
        }),
    });
    const lot_list = { conflicts: [{ conflict_id: "lot-conflict-1", revision: 1 }], complete: true };
    fakeUseDeck.setState({ roadmapSync: { status: { mode: "local" }, conflicts: [], lot_list } as FakeState["roadmapSync"] });
    cards = [{ ...FREE, title: "Named on the board" }];
    await mount(RoadmapList);
    await click(container.querySelector<HTMLElement>(".mrm > .rm-lc-open")!);
    expect(container.querySelector(".rm-lc-modal")?.textContent).toContain("Named on the board");
  });

  test("a stop refused because the card is gone names that reason", async () => {
    stopResult = { stopped: false, via: "none", reason: "not-found" };
    await mount(RoadmapList);
    await openCard(".mrm-card", "locked-card");
    await click(buttonByText(document, "roadmap.stop", ".rm-detail-actions button"));
    expect(toasts).toEqual([{ key: "toast.stopNotFound", level: "info", params: undefined }]);
  });

  test("a stop that reached no peer says nobody was notified, not that it was broadcast", async () => {
    stopResult = { stopped: true, via: "none" };
    await mount(RoadmapList);
    await openCard(".mrm-card", "locked-card");
    await click(buttonByText(document, "roadmap.stop", ".rm-detail-actions button"));
    expect(toasts).toEqual([{ key: "toast.stopNoPeers", level: "info", params: undefined }]);
  });

  test("an assignment refused because the card changed says no order was sent", async () => {
    assignResult = { sent: false, delivery: "not-sent", reason: "card-changed" };
    await mount(RoadmapList);
    await openCard(".mrm-card", "free-card");
    await click(buttonByText(document, "roadmap.launchAgent", ".rm-detail-actions button"));
    await click(buttonByText(document, "peer-worker", ".msheet-item"));
    expect(toasts).toEqual([{ key: "toast.orderCardChanged", level: "info", params: undefined }]);
  });

  // Mutation: the mobile detail without its queueHint offers Add for a card of a named lot,
  // a lot gesture the phone may not make.
  test("the mobile detail of a named lot's card disables Add and says the lot gestures live on the Deck", async () => {
    cards = [card("lot-card", { lot_id: "L1" }), card("plain-card", {})];
    await mount(RoadmapList);
    await openCard(".mrm-card", "lot-card");
    const add = buttonByText(document, "roadmap.queueAdd", ".rm-detail-actions button") as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    expect(document.querySelector(".rm-detail-queue-hint")?.textContent).toBe("roadmap.lot.mobileHint");
  });

  test("a mobile card row of a lot carries the status its upstream holds, as the Deck lane shows it", async () => {
    cards = [card("lot-card", { lot_id: "L1" }), card("plain-card", {})];
    Object.assign((window as unknown as { api: object }).api, {
      roadmapLotList: () =>
        Promise.resolve({
          ok: true,
          writable: true,
          lots: [{ id: "L1", project_key: "p", name: "Release", created_by: "deck", created_at: "", closed_at: null, color: 2 }],
        }),
      roadmapLotState: (lotId: string) =>
        Promise.resolve({
          ok: true,
          state: {
            lot_id: lotId, closed_epoch: 0, execution: null, open_sends: [], queue: [], queue_rev: 1,
            done_elsewhere: [{ card_id: "lot-card", status: "archived" }],
          },
        }),
    });
    await mount(RoadmapList);
    const row = (id: string) => [...container.querySelectorAll<HTMLElement>(".mrm-card")].find((c) => c.textContent?.includes(id));
    expect(row("lot-card")?.querySelector(".wf-elsewhere")?.textContent?.trim()).toBe("roadmap.lot.doneElsewhere.archived");
    expect(row("plain-card")?.querySelector(".wf-elsewhere")).toBeNull();
  });

  test("the mobile detail of a default card keeps Add live and shows no lot hint", async () => {
    cards = [card("plain-card", {})];
    await mount(RoadmapList);
    await openCard(".mrm-card", "plain-card");
    const add = buttonByText(document, "roadmap.queueAdd", ".rm-detail-actions button") as HTMLButtonElement;
    expect(add.disabled).toBe(false);
    expect(document.querySelector(".rm-detail-queue-hint")).toBeNull();
  });

  test("an assignment that only confirmed an earlier one to another peer names that peer", async () => {
    assignResult = { sent: false, delivery: "not-sent", reason: "earlier-assignment-sent", earlierTo: "peer-a" };
    await mount(RoadmapList);
    await openCard(".mrm-card", "free-card");
    await click(buttonByText(document, "roadmap.launchAgent", ".rm-detail-actions button"));
    await click(buttonByText(document, "peer-worker", ".msheet-item"));
    expect(toasts).toEqual([{ key: "toast.assignEarlierSent", level: "info", params: { peer: "peer-a" } }]);
  });
});
