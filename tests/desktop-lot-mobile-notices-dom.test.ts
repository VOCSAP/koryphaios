import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Root } from "../desktop/tests-support/react-test-harness";
import type { RoadmapItem, RoadmapLot, RoadmapLotState } from "../desktop/src/shared/types";
import { mockStore, storeMockStubs } from "./_store-mock";
import * as workflow from "../desktop/src/shared/workflow.ts";

mock.module("@shared/workflow", () => ({ ...workflow }));

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const { act, React, createRoot, create } = await import("../desktop/tests-support/react-test-harness");

interface FakeDeckState {
  dict: Record<string, string>;
  config: { locale: string } | null;
  remote: boolean;
  roadmapSync: { status: { mode: string; lot_offline?: unknown }; conflicts: never[] };
}

const WORDS: Record<string, string> = {
  "roadmap.lot.branches.inDeck": "confirm in the Deck ({count})",
  "roadmap.lot.branches.unconfirmed": "run elsewhere, unconfirmed ({count})",
  "roadmap.lot.branches.entry": "{execution} by {origin}",
  "roadmap.lot.branches.entryStarted": "{execution} by {origin} since {date}",
  "roadmap.lot.doneElsewhere.done": "done elsewhere",
  "roadmap.lot.doneElsewhere.archived": "archived elsewhere",
  "roadmap.lot.mobileStateFailed": "state unreadable",
  "roadmap.lot.mobileDoneElsewhere": "finished elsewhere ({count})",
};

const fakeUseDeck = create<FakeDeckState>(() => ({
  dict: WORDS,
  config: null,
  remote: true,
  roadmapSync: { status: { mode: "replica" }, conflicts: [] },
}));
mockStore({ useDeck: fakeUseDeck, ...storeMockStubs });

const { LotMobileNotices, useLotMobileReads } = await import("../desktop/src/renderer/src/components/LotMobileNotices");

function lot(id: string): RoadmapLot {
  return { id, project_key: "k", name: `lot ${id}`, created_by: "op", created_at: "2026-12-01T10:00:00.000Z", closed_at: null, color: 1 };
}

function card(id: string, lotId: string): RoadmapItem {
  return { id, title: `${id} title`, status: "planned", lot_id: lotId, kind: "feature", priority: "should", tags: [] } as unknown as RoadmapItem;
}

function lotState(lotId: string, over: Partial<RoadmapLotState> = {}): RoadmapLotState {
  return { lot_id: lotId, closed_epoch: 0, execution: null, open_sends: [], queue: [], queue_rev: 1, ...over };
}

const UNCONFIRMED: RoadmapLotState["branches"] = {
  concurrent: [],
  concurrent_total: 0,
  awaiting: [],
  awaiting_total: 0,
  foreign: [
    { execution_ref: "run-a", origin_broker_id: "brokerAAAA-1111", started_at: "2026-12-04T08:00:00.000Z" },
    { execution_ref: "run-b", origin_broker_id: "brokerBBBB-2222" },
  ],
  foreign_total: 2,
  digest: "ab".repeat(32),
  confirmed: false,
  suspended: true,
};

let stateImpl: (lotId: string) => Promise<unknown>;
let confirmCalls: unknown[];
let listCalls: number;
let container: HTMLDivElement;
let root: Root;
const ITEMS = [card("c1", "L1"), card("c2", "L1")];

beforeEach(() => {
  confirmCalls = [];
  listCalls = 0;
  stateImpl = (lotId) => Promise.resolve({ ok: true, state: lotState(lotId) });
  fakeUseDeck.setState({ dict: WORDS, config: null, remote: true, roadmapSync: { status: { mode: "replica" }, conflicts: [] } });
  (window as unknown as { api: object }).api = {
    roadmapLotList: () => {
      listCalls++;
      return Promise.resolve({ ok: true, lots: [lot("L1"), lot("L2")], writable: true });
    },
    roadmapLotState: (lotId: string) => stateImpl(lotId),
    roadmapLotConfirmBranch: (...args: unknown[]) => {
      confirmCalls.push(args);
      return Promise.resolve({ ok: true });
    },
    reportError: () => undefined,
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function Host({ items }: { items: RoadmapItem[] }): React.JSX.Element {
  const data = useLotMobileReads(items);
  return React.createElement(LotMobileNotices, { data, items });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function mount(items: RoadmapItem[] = ITEMS): Promise<void> {
  await act(async () => {
    root.render(React.createElement(Host, { items }));
  });
  await settle();
}

const text = (el: Element): string => (el.textContent ?? "").replace(/\s+/g, " ").trim();
const rows = (): HTMLButtonElement[] => [...container.querySelectorAll<HTMLButtonElement>("button.mrm-lot-row")];

async function openRow(): Promise<HTMLElement> {
  await act(async () => {
    rows()[0]!.click();
  });
  const sheet = container.querySelector<HTMLElement>(".msheet");
  if (!sheet) throw new Error("the lot sheet did not open");
  return sheet;
}

test("an unconfirmed branch reads 'confirm in the Deck' on the phone, and nothing there can confirm it", async () => {
  stateImpl = (lotId) => Promise.resolve({ ok: true, state: lotState(lotId, { branches: UNCONFIRMED }) });
  await mount();
  expect(rows().map(text)).toEqual(["lot L1 confirm in the Deck (2)"]);
  const sheet = await openRow();
  const controls = [...sheet.querySelectorAll("button, input, select, textarea")];
  expect(controls.map((c) => c.textContent), "the sheet only reads; it offers no control").toEqual([]);
  expect(confirmCalls).toEqual([]);
});

test("each branch names the broker that declares it, with its declared start only when it has one", async () => {
  fakeUseDeck.setState({ config: { locale: "ja-JP" } });
  stateImpl = (lotId) => Promise.resolve({ ok: true, state: lotState(lotId, { branches: UNCONFIRMED }) });
  await mount();
  const sheet = await openRow();
  const entries = [...sheet.querySelectorAll(".mrm-lot-entry")].map(text);
  expect(entries[0]).toMatch(/^run-a by brokerAA since 12月\d{1,2}日\D*\d{2}:\d{2}$/);
  expect(entries.slice(1)).toEqual(["run-b by brokerBB"]);
});

test("a lot whose state read is refused is told as unreadable, never as quiet", async () => {
  stateImpl = () => Promise.resolve({ ok: false, code: "failed" });
  await mount();
  expect(rows().map(text)).toEqual(["lot L1 state unreadable"]);
});

test("a refresh that fails keeps the state last read instead of turning it unreadable", async () => {
  stateImpl = (lotId) => Promise.resolve({ ok: true, state: lotState(lotId, { branches: UNCONFIRMED }) });
  await mount();
  stateImpl = () => Promise.reject(new Error("companion dropped"));
  fakeUseDeck.setState({ roadmapSync: { status: { mode: "replica" }, conflicts: [] } });
  await settle();
  expect(rows().map(text)).toEqual(["lot L1 confirm in the Deck (2)"]);
});

test("an answer overtaken by a newer read is dropped", async () => {
  let releaseFirst: (v: unknown) => void = () => undefined;
  stateImpl = (lotId) =>
    new Promise((resolve) => {
      releaseFirst = () => resolve({ ok: true, state: lotState(lotId, { branches: UNCONFIRMED }) });
    });
  await mount();
  stateImpl = (lotId) => Promise.resolve({ ok: true, state: lotState(lotId, { done_elsewhere: [{ card_id: "c2", status: "done" }] }) });
  fakeUseDeck.setState({ roadmapSync: { status: { mode: "replica" }, conflicts: [] } });
  await settle();
  releaseFirst(undefined);
  await settle();
  expect(rows().map(text), "the older answer must not land over the newer one").toEqual(["lot L1 finished elsewhere (1)"]);
});

test("the cards finished elsewhere are listed with the status the upstream holds", async () => {
  stateImpl = (lotId) =>
    Promise.resolve({
      ok: true,
      state: lotState(lotId, {
        done_elsewhere: [
          { card_id: "c1", status: "done" },
          { card_id: "c2", status: "archived" },
        ],
      }),
    });
  await mount();
  expect(rows().map(text)).toEqual(["lot L1 finished elsewhere (2)"]);
  const sheet = await openRow();
  expect([...sheet.querySelectorAll(".mrm-lot-entry")].map(text)).toEqual([
    "c1 title done elsewhere",
    "c2 title archived elsewhere",
  ]);
});

test("a reorder or a status change of the cards reads nothing again, a card moving to another lot does", async () => {
  await mount();
  expect(listCalls).toBe(1);
  const reordered = [{ ...ITEMS[1]!, status: "in_progress" }, { ...ITEMS[0]!, status: "done" }] as RoadmapItem[];
  await mount(reordered);
  expect(listCalls, "same cards in the same lots: no read").toBe(1);
  await mount([ITEMS[0]!, card("c2", "L2")]);
  expect(listCalls, "a card changed lot: one read").toBe(2);
});

test("the lots are read again when the page comes back into view, never while it is hidden", async () => {
  let visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  try {
    await mount();
    expect(listCalls).toBe(1);
    visibility = "hidden";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await settle();
    expect(listCalls, "hidden: no read").toBe(1);
    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await settle();
    expect(listCalls, "back in view: one read").toBe(2);
  } finally {
    delete (document as unknown as { visibilityState?: string }).visibilityState;
  }
});

test("a quiet lot shows no row at all", async () => {
  await mount();
  expect(container.querySelector(".mrm-lots")).toBeNull();
});
