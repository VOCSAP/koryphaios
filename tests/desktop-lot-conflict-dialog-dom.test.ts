// Mounted without App. Untranslated keys resolve to the key itself, so the
// assertions read the literal key of each sentence.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import type { Root } from "../desktop/tests-support/react-test-harness"; // type-only: erased, no runtime resolution
import { mockStore, storeMockStubs } from "./_store-mock";
import type {
  LotConflictBranch,
  LotConflictExecution,
  LotConflictInput,
  LotConflictSnapshot,
  LotEffectsReading,
} from "../desktop/src/shared/roadmap-lot-conflict.ts";
import type { LotConflictDetailRead, RoadmapItem, RoadmapSyncEvent } from "../desktop/src/shared/types.ts";
import english from "../desktop/locales/en.json";

const { act, React, createRoot, create } = await import("../desktop/tests-support/react-test-harness");

interface FakeDeckState {
  dict: Record<string, string>;
  config: { locale: string } | null;
  roadmapSync: RoadmapSyncEvent;
}

const A = "lot:aaaaaaaa-1111-2222-3333-444444444444";
const B = "lot:bbbbbbbb-1111-2222-3333-444444444444";
const C = "lot:cccccccc-1111-2222-3333-444444444444";
const LOT = "10717171-aaaa-bbbb-cccc-dddddddddddd";
const REPLICA = "replica-0123456789abcdef0123456789abcdef";
const MUTATION = "mutation-fedcba9876543210fedcba9876543210";
const ORIGIN = "origin-broker-00112233445566778899aabbccddeeff";
const KNOWN_CARD = "ca4d0001-aaaa-bbbb-cccc-dddddddddddd";
const UNKNOWN_CARD = "ca4d0002-aaaa-bbbb-cccc-dddddddddddd";
const FOREIGN_LOCALE = "ja-JP";

function sync(
  list: [string, number][],
  patch: { complete?: boolean; offline?: string[] } = {},
): RoadmapSyncEvent {
  return {
    status: {
      mode: "replica",
      ...(patch.offline
        ? {
            lot_offline: {
              conflicts: patch.offline.map((conflict_id) => ({ project_key: "p", lot_id: LOT, conflict_id })),
              conflicts_total: patch.offline.length,
              resolutions: [],
              resolutions_total: 0,
            },
          }
        : {}),
    },
    conflicts: [],
    lot_list: {
      conflicts: list.map(([conflict_id, revision]) => ({ conflict_id, revision })),
      complete: patch.complete ?? true,
    },
  } as unknown as RoadmapSyncEvent;
}

const fakeUseDeck = create<FakeDeckState>(() => ({ dict: {}, config: null, roadmapSync: sync([]) }));

mockStore({
  useDeck: fakeUseDeck,
  ...storeMockStubs,
  errorText: (e: unknown): string => (e instanceof Error ? e.message : String(e)),
});

const { LotConflictEntry } = await import("../desktop/src/renderer/src/components/LotConflictDialog");

function snapshot(patch: Partial<LotConflictSnapshot> = {}): LotConflictSnapshot {
  return {
    name: "release train",
    color: 2,
    closed_at: null,
    created_by: "agent-a",
    created_at: "2026-09-01T00:00:00.000Z",
    members: [KNOWN_CARD, UNKNOWN_CARD],
    waves: [[KNOWN_CARD]],
    execution_refs: [],
    ...patch,
  };
}

function mutationBranch(patch: Partial<Extract<LotConflictBranch, { kind: "mutation" }>> = {}): LotConflictBranch {
  return {
    kind: "mutation",
    replica_id: REPLICA,
    mutation_id: MUTATION,
    proposal: "replayed",
    lots: [
      {
        lot_id: LOT,
        base: { kind: "known", upstream_rev: 4, snapshot: snapshot() },
        proposed: snapshot({ name: "proposed train" }),
      },
    ],
    ...patch,
  };
}

function input(conflict_id: string, patch: Partial<LotConflictInput> = {}): LotConflictInput {
  return {
    conflict_id,
    project_key: "p",
    revision: 1,
    lot_ids: [LOT],
    card_ids: [KNOWN_CARD],
    reasons: ["name"],
    state: "open",
    merged_into: null,
    resolution_id: null,
    bases: [{ lot_id: LOT, base: { kind: "known", upstream_rev: 4, snapshot: snapshot() } }],
    branches: [mutationBranch()],
    unreadable: 0,
    current: [{ lot_id: LOT, upstream_rev: 5, queue_rev: 1, snapshot: snapshot(), purged: null }],
    default_queue_rev: 1,
    ...patch,
  };
}

function execution(patch: Partial<LotConflictExecution> = {}): LotConflictExecution {
  return {
    lot_id: LOT,
    execution_ref: "execution-1",
    origin_broker_id: ORIGIN,
    relayed_by: null,
    controller: null,
    state: "running",
    interrupt_reason: null,
    sends_total: 1,
    sends: [{ card_id: KNOWN_CARD, operation_id: "operation-1", claimed: true, settled: false }],
    last_fact: { kind: "send", seq: 7, received_at: null },
    ...patch,
  };
}

function effects(executions: LotConflictExecution[], patch: { unreadable?: number; executions_total?: number } = {}): LotEffectsReading {
  return {
    kind: "read",
    effects: { facts_seq: 1, unreadable: 0, executions_total: executions.length, executions, ...patch },
  };
}

function read(
  conflict_id: string,
  patch: Partial<LotConflictInput> = {},
  reading: LotEffectsReading = effects([execution()]),
): LotConflictDetailRead {
  return { kind: "read", input: input(conflict_id, patch), effects: reading, broker_id: "principal" };
}

let calls: string[] = [];
let reported: [string, string][] = [];
let answer: (id: string) => Promise<LotConflictDetailRead> = async (id) => read(id);

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  calls = [];
  reported = [];
  answer = async (id) => read(id);
  fakeUseDeck.setState({ dict: {}, config: null, roadmapSync: sync([[A, 1]]) });
  (window as unknown as { api: unknown }).api = {
    roadmapLotConflict: (id: string) => {
      calls.push(id);
      return answer(id);
    },
    onRoadmapLotProposals: () => () => undefined,
    roadmapLotProposals: async () => [],
    reportError: (scope: string, message: string) => reported.push([scope, message]),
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

const ITEMS = [{ id: KNOWN_CARD, title: "Known card" }] as unknown as RoadmapItem[];

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function mount(items: RoadmapItem[] = ITEMS): Promise<void> {
  await act(async () => {
    root.render(React.createElement(LotConflictEntry, { items }));
  });
}

async function click(el: Element | null | undefined): Promise<void> {
  if (!el) throw new Error("nothing to click");
  await act(async () => {
    (el as HTMLElement).click();
  });
  await settle();
}

const openButton = (): Element | null => container.querySelector(".rm-lc-open");

async function openDialog(items?: RoadmapItem[]): Promise<void> {
  await mount(items);
  await click(openButton());
}

const button = (label: string): Element | undefined =>
  [...container.querySelectorAll("button")].find((el) => el.textContent?.includes(label));

const body = (): string => container.querySelector(".rm-lc-body")?.textContent ?? "";

const text = (selector: string): string =>
  [...container.querySelectorAll(selector)].map((el) => el.textContent ?? "").join(" | ");

async function list(next: RoadmapSyncEvent): Promise<void> {
  await act(async () => {
    fakeUseDeck.setState({ roadmapSync: next });
  });
  await settle();
}

function deferred(): { promise: Promise<LotConflictDetailRead>; resolve: (value: LotConflictDetailRead) => void } {
  let resolve!: (value: LotConflictDetailRead) => void;
  const promise = new Promise<LotConflictDetailRead>((r) => (resolve = r));
  return { promise, resolve };
}

test("no button while the lot reading is complete and holds no conflict", async () => {
  fakeUseDeck.setState({ roadmapSync: sync([]) });
  await mount();
  expect(openButton()).toBeNull();
});

test("the button counts the lot list and the offline lots, each conflict once", async () => {
  fakeUseDeck.setState({ roadmapSync: sync([[A, 1], [B, 1]], { offline: [B, C] }) });
  await mount();
  expect(openButton()?.querySelector(".rm-badge")?.textContent).toBe("3");
});

test("a partial lot reading with no known conflict keeps the button and says the list is partial", async () => {
  fakeUseDeck.setState({ roadmapSync: sync([], { complete: false }) });
  await openDialog();
  expect(openButton()?.querySelector(".rm-badge")?.textContent).toBe("!");
  expect(container.textContent).toContain("roadmap.lotConflict.listPartial");
  expect(calls).toEqual([]);
});

test("the conflict picked is the one read, and a list that moves does not change it", async () => {
  fakeUseDeck.setState({ roadmapSync: sync([[A, 1], [B, 1]]) });
  await openDialog();
  expect(calls).toEqual([A]);
  await list(sync([[B, 1], [A, 1]]));
  expect(calls).toEqual([A]);
  await click(button(B));
  expect(calls).toEqual([A, B]);
  expect(body()).toContain(B);
  expect(body()).not.toContain(A);
});

test("a new listed revision rereads, and the older detail is not shown under the new read", async () => {
  await openDialog();
  const next = deferred();
  answer = () => next.promise;
  await list(sync([[A, 1]]));
  expect(calls).toEqual([A]);
  await list(sync([[A, 2]]));
  expect(calls).toEqual([A, A]);
  expect(body()).toBe("roadmap.lotConflict.loading");
  await act(async () => next.resolve({ kind: "unknown" }));
  expect(body()).toBe("roadmap.lotConflict.detail.unknown");
});

test("a conflict that leaves the list is read again and the dialog stays", async () => {
  await openDialog();
  await list(sync([]));
  expect(calls).toEqual([A, A]);
  expect(openButton()).toBeNull();
  expect(body()).toContain(A);
});

test("a conflict listed with no revision that leaves the list is read again", async () => {
  fakeUseDeck.setState({ roadmapSync: sync([], { offline: [A] }) });
  await openDialog();
  expect(calls).toEqual([A]);
  await list(sync([]));
  expect(calls).toEqual([A, A]);
});

test("the late answer of an earlier read is dropped", async () => {
  const first = deferred();
  const second = deferred();
  answer = (id) => (id === A ? first.promise : second.promise);
  fakeUseDeck.setState({ roadmapSync: sync([[A, 1], [B, 1]]) });
  await openDialog();
  await click(button(B));
  await act(async () => second.resolve({ kind: "too_wide" }));
  await act(async () => first.resolve({ kind: "unavailable" }));
  expect(body()).toBe("roadmap.lotConflict.detail.too_wide");
});

test("one conflict being read offers Reread, Close, its choices and Show the result, and no other control", async () => {
  await openDialog();
  const controls = [...container.querySelectorAll(".rm-lc-modal :is(button, input, select, textarea, a[href], [role='button'])")];
  expect(controls.map((el) => el.getAttribute("aria-label") ?? el.getAttribute("value") ?? el.textContent?.trim())).toEqual([
    "roadmap.lotConflict.reread",
    "common.close",
    "keep",
    "adopt:0",
    "roadmap.lotConflict.resolve.compose",
  ]);
});

test("the late failure of an earlier read changes neither the detail nor the journal", async () => {
  let fail!: (error: Error) => void;
  const first = new Promise<LotConflictDetailRead>((_resolve, reject) => (fail = reject));
  answer = (id) => (id === A ? first : Promise.resolve({ kind: "too_wide" }));
  fakeUseDeck.setState({ roadmapSync: sync([[A, 1], [B, 1]]) });
  await openDialog();
  await click(button(B));
  await act(async () => fail(new Error("an earlier read failed")));
  await settle();
  expect(body()).toBe("roadmap.lotConflict.detail.too_wide");
  expect(reported).toEqual([]);
});

test("a rejected read shows the failure with what it hides, traces it without its words, and Reread reads again", async () => {
  const hidden = "‮";
  answer = async () => {
    throw new Error(`broker${hidden}unreachable`);
  };
  await openDialog();
  expect(body()).toContain("roadmap.lotConflict.readFailed");
  expect(body()).toContain("broker<U+202E>unreachable");
  expect(body()).not.toContain(hidden);
  expect(reported).toEqual([["roadmap", "a lot conflict could not be read"]]);
  answer = async (id) => read(id);
  await click(button("roadmap.lotConflict.reread"));
  expect(calls).toEqual([A, A]);
  expect(body()).toContain("proposed train");
});

test.each(["unavailable", "unknown", "too_wide"] as const)("a %s answer is told as itself", async (kind) => {
  answer = async () => ({ kind });
  await openDialog();
  expect(body()).toBe(`roadmap.lotConflict.detail.${kind}`);
});

test("a side that cannot be compared is never told as unchanged", async () => {
  answer = async (id) =>
    read(id, {
      bases: [{ lot_id: LOT, base: null }],
      branches: [mutationBranch({ proposal: "unknown_base", lots: [{ lot_id: LOT, base: null, proposed: null }] })],
    });
  await openDialog();
  expect(text(".rm-lc-lot")).toContain("roadmap.lotConflict.change.unknown");
  expect(text(".rm-lc-branch")).toContain("roadmap.lotConflict.change.unknown");
  expect(body()).not.toContain("roadmap.lotConflict.change.none");
});

test("a branch written over another base than the conflict's says so", async () => {
  const over = (upstream_rev: number) =>
    mutationBranch({
      lots: [{ lot_id: LOT, base: { kind: "known", upstream_rev, snapshot: snapshot() }, proposed: snapshot() }],
    });
  answer = async (id) => read(id, { branches: [over(4), over(3)] });
  await openDialog();
  const branches = [...container.querySelectorAll(".rm-lc-branch")].map((el) => el.textContent ?? "");
  expect(branches[0]).not.toContain("roadmap.lotConflict.branch.otherBase");
  expect(branches[1]).toContain("roadmap.lotConflict.branch.otherBase");
});

test("origin identifiers are shown entire, and a card on no board by its whole id", async () => {
  answer = async (id) =>
    read(id, {
      merged_into: B,
      state: "merged",
      branches: [mutationBranch(), { kind: "fact", fingerprint: "f".repeat(64), origin_broker_id: `${ORIGIN}-fact` }],
    });
  await openDialog();
  for (const whole of [A, B, REPLICA, MUTATION, `${ORIGIN}-fact`, "f".repeat(64)]) expect(body()).toContain(whole);
  expect(text(".rm-lc-execution")).toContain(ORIGIN);
  expect(text(".rm-lc-lot")).toContain(`Known card ${KNOWN_CARD.slice(0, 8)}`);
  expect(text(".rm-lc-lot")).not.toContain(KNOWN_CARD);
  expect(text(".rm-lc-lot")).toContain(UNKNOWN_CARD);
});

test("what a string of the wire hides is shown", async () => {
  const hidden = "‮";
  answer = async (id) =>
    read(
      id,
      {
        current: [{ lot_id: LOT, upstream_rev: 5, queue_rev: 1, snapshot: snapshot({ name: `lot${hidden}name` }), purged: null }],
        branches: [mutationBranch({ replica_id: `replica${hidden}id` })],
      },
      effects([execution({ controller: `peer${hidden}id` })]),
    );
  await openDialog([{ id: KNOWN_CARD, title: `card${hidden}title` }] as unknown as RoadmapItem[]);
  for (const shown of ["lot<U+202E>name", "replica<U+202E>id", "peer<U+202E>id", "card<U+202E>title"]) {
    expect(body()).toContain(shown);
  }
  expect(body()).not.toContain(hidden);
});

const EFFECT_STATES: [string, LotEffectsReading, string[]][] = [
  ["unsupported", { kind: "unsupported" }, ["roadmap.lotConflict.effects.unsupported"]],
  ["unreadable", { kind: "unreadable" }, ["roadmap.lotConflict.effects.unreadable"]],
  ["omitted", { kind: "omitted" }, ["roadmap.lotConflict.effects.omitted"]],
  ["read without execution", effects([]), ["roadmap.lotConflict.effects.none"]],
  ["cut", effects([execution()], { executions_total: 3 }), ["roadmap.lotConflict.effects.truncated 1/3"]],
  ["cut sends", effects([execution({ sends_total: 4 })]), ["roadmap.lotConflict.effects.truncated", "roadmap.lotConflict.effects.sendsCut 1/4"]],
  ["holding unreadable entries", effects([], { unreadable: 2 }), ["roadmap.lotConflict.effects.unreadableEntries 2"]],
];

const EFFECT_SENTENCES = ["unsupported", "unreadable", "omitted", "none", "truncated", "sendsCut", "unreadableEntries"].map(
  (name) => `roadmap.lotConflict.effects.${name}`,
);

test.each(EFFECT_STATES)("effects %s are told as themselves, whose they are being said of a list alone", async (_name, reading, told) => {
  answer = async (id) => read(id, {}, reading);
  await openDialog();
  const shown = text(".rm-lc-effects");
  expect(shown.includes("roadmap.lotConflict.effects.principalOnly")).toBe(reading.kind === "read");
  for (const sentence of told) expect(shown).toContain(sentence);
  const said = EFFECT_SENTENCES.filter((sentence) => new RegExp(`${sentence.replaceAll(".", "\\.")}(?![A-Za-z])`).test(shown));
  expect(said).toEqual(told.map((sentence) => sentence.split(" ")[0]!));
});

const holding = (own: LotEffectsReading): void => {
  answer = async (id) => ({ ...read(id), own }) as LotConflictDetailRead;
};

function keysSaid(section: string, keys: string[]): string[] {
  const sentences = [...container.querySelectorAll(`${section} p, ${section} span`)].map((el) => el.textContent ?? "");
  return keys.filter((key) => sentences.some((one) => one === key || one.startsWith(`${key} `)));
}

test("without facts of its own the dialog shows no waiting section and keeps what it says of the principal's list", async () => {
  await openDialog();
  expect(container.querySelector(".rm-lc-own") === null).toBe(true);
  expect(
    keysSaid(".rm-lc-effects", ["roadmap.lotConflict.effects.principalOnly", "roadmap.lotConflict.effects.principalOnlyWithOwn"]),
  ).toEqual(["roadmap.lotConflict.effects.principalOnly"]);
});

test("with facts of its own the principal's list says they are told below", async () => {
  holding(effects([]));
  await openDialog();
  expect(
    keysSaid(".rm-lc-effects", ["roadmap.lotConflict.effects.principalOnly", "roadmap.lotConflict.effects.principalOnlyWithOwn"]),
  ).toEqual(["roadmap.lotConflict.effects.principalOnlyWithOwn"]);
});

test("a waiting execution tells no state, no denial and no number of the replica, and shows what a string hides", async () => {
  const hidden = "\u202e";
  holding(
    effects([
      execution({
        controller: `peer${hidden}id`,
        sends: [{ card_id: KNOWN_CARD, operation_id: "operation-own", claimed: false, settled: false }],
        last_fact: { kind: "send", seq: 4242, received_at: null },
      }),
    ]),
  );
  await openDialog();
  const shown = text(".rm-lc-own");
  expect(shown).toContain("roadmap.lotConflict.own.note");
  expect(shown).toContain("peer<U+202E>id");
  expect(shown).toContain("operation-own");
  expect(shown).not.toContain("roadmap.lotConflict.effects.sendsCut");
  expect(shown).toContain("roadmap.lotConflict.own.lastFactroadmap.lotConflict.effects.fact.send roadmap.lotConflict.effects.noDate");
  for (const never of ["effects.stateLabel", "effects.state.", "claimed", "effects.settled", "unsettled", "4242", hidden]) {
    expect(shown).not.toContain(never);
  }
});

const WAITING = ["closeWaiting", "interruptWaiting", "claimWaiting", "settleWaiting", "sendWaiting"].map(
  (name) => `roadmap.lotConflict.own.${name}`,
);
const sent = (claimed: boolean, settled: boolean): Partial<LotConflictExecution> => ({
  sends: [{ card_id: KNOWN_CARD, operation_id: "operation-own", claimed, settled }],
});

test.each<[string, Partial<LotConflictExecution>, string[]]>([
  ["a closure", { state: "closed", sends: [], sends_total: 0 }, ["closeWaiting"]],
  ["an interruption", { state: "interrupted", interrupt_reason: "controller-gone", sends: [], sends_total: 0 }, ["interruptWaiting"]],
  ["a claim", sent(true, false), ["claimWaiting"]],
  ["a settlement", sent(false, true), ["settleWaiting"]],
  ["a claim and a settlement", sent(true, true), ["claimWaiting", "settleWaiting"]],
  ["a send", sent(false, false), ["sendWaiting"]],
  ["a start alone", { sends: [], sends_total: 0 }, []],
])("an execution with %s waiting says that and nothing else waits", async (_what, patch, waiting) => {
  holding(effects([execution(patch)]));
  await openDialog();
  const shown = text(".rm-lc-own");
  expect(keysSaid(".rm-lc-own", WAITING)).toEqual(waiting.map((name) => `roadmap.lotConflict.own.${name}`));
  expect(shown.includes("roadmap.lotConflict.effects.interrupt.controller-gone")).toBe(waiting.includes("interruptWaiting"));
});

const OWN_SENTENCES = ["omitted", "unreadable", "none", "unreadableEntries"].map((name) => `roadmap.lotConflict.own.${name}`);

test.each<[string, LotEffectsReading, string[], string]>([
  ["omitted", { kind: "omitted" }, ["roadmap.lotConflict.own.omitted"], ""],
  ["unreadable", { kind: "unreadable" }, ["roadmap.lotConflict.own.unreadable"], ""],
  ["empty", effects([]), ["roadmap.lotConflict.own.none"], ""],
  ["holding entries not listed", effects([], { unreadable: 2 }), ["roadmap.lotConflict.own.unreadableEntries"], "unreadableEntries 2"],
  ["cut", effects([execution()], { executions_total: 3 }), [], "roadmap.lotConflict.effects.truncated 1/3"],
  ["cut in its sends", effects([execution({ sends_total: 4 })]), [], "roadmap.lotConflict.effects.sendsCut 1/4"],
])("facts of its own %s are told as themselves and refuse no branch", async (_what, own, told, counted) => {
  holding(own);
  await openDialog();
  const shown = text(".rm-lc-own");
  expect(keysSaid(".rm-lc-own", OWN_SENTENCES)).toEqual(told);
  expect(shown).toContain(counted);
  expect(container.querySelector(".rm-lc-refused") === null).toBe(true);
});

async function openNaming(keys: string[], host: string | undefined, words: Record<string, string> = {}): Promise<void> {
  fakeUseDeck.setState({
    dict: { ...Object.fromEntries(keys.map((key) => [key, `${key} @{host};`])), ...words },
    roadmapSync: { ...sync([[A, 1]]), ...(host === undefined ? {} : { host }) },
  });
  await openDialog();
}

test.each<[string, () => void]>([
  ["roadmap.lotConflict.effects.principalOnly", () => undefined],
  ["roadmap.lotConflict.effects.principalOnlyWithOwn", () => holding(effects([]))],
  ["roadmap.lotConflict.own.note", () => holding(effects([]))],
  ["roadmap.lotConflict.own.none", () => holding(effects([]))],
  ["roadmap.lotConflict.own.omitted", () => holding({ kind: "omitted" })],
  ["roadmap.lotConflict.own.unreadable", () => holding({ kind: "unreadable" })],
  ["roadmap.lotConflict.detail.unavailable", () => void (answer = async () => ({ kind: "unavailable" }))],
])("%s names the machine of this Deck", async (key, served) => {
  served();
  await openNaming([key], "DESK-1");
  expect(body()).toContain(`${key} @DESK-1;`);
});

test("while no machine name is known the sentence says this machine", async () => {
  holding(effects([]));
  await openNaming(["roadmap.lotConflict.own.note"], undefined, { "roadmap.lot.thisMachine": "this very machine" });
  expect(body()).toContain("roadmap.lotConflict.own.note @this very machine;");
});

test("a send tells its claim and settlement, and an observation without an instant says so", async () => {
  answer = async (id) =>
    read(
      id,
      {},
      effects([
        execution(),
        execution({
          execution_ref: "execution-2",
          controller: "peer-controller",
          relayed_by: "relay-broker",
          state: "interrupted",
          interrupt_reason: "controller-silent",
          sends: [{ card_id: UNKNOWN_CARD, operation_id: "operation-2", claimed: false, settled: true }],
          last_fact: { kind: "interrupt", seq: 9, received_at: "2026-09-02T10:00:00.000Z" },
        }),
      ]),
    );
  fakeUseDeck.setState({ config: { locale: FOREIGN_LOCALE } });
  await openDialog();
  const [first, second] = [...container.querySelectorAll(".rm-lc-execution")].map((el) => el.textContent ?? "");
  expect(first).toContain("roadmap.lotConflict.effects.claimed roadmap.lotConflict.effects.unsettled");
  expect(first).toContain("roadmap.lotConflict.effects.fact.send #7 roadmap.lotConflict.effects.noDate");
  expect(first).toContain(`roadmap.lotConflict.effects.originBroker${ORIGIN}`);
  expect(second).toContain("roadmap.lotConflict.effects.unclaimed roadmap.lotConflict.effects.settled");
  expect(second).toMatch(/roadmap\.lotConflict\.effects\.fact\.interrupt #9 9月\d{1,2}日\D*\d{2}:\d{2}/);
  expect(second).toContain("roadmap.lotConflict.effects.controllerpeer-controller");
  expect(second).toContain("roadmap.lotConflict.effects.relayedByrelay-broker");
  expect(second).toContain("roadmap.lotConflict.effects.state.interrupted (roadmap.lotConflict.effects.interrupt.controller-silent)");
});

test("each branch carries its own reasons against adoption", async () => {
  const mixed = mutationBranch({
    mutation_id: "other",
    proposal: "touches_default_queue",
    lots: [{ lot_id: LOT, base: { kind: "known", upstream_rev: 4, snapshot: snapshot() }, proposed: null }],
  });
  answer = async (id) => read(id, { branches: [mutationBranch(), mixed] });
  await openDialog();
  const [first, second] = [...container.querySelectorAll(".rm-lc-branch")].map((el) => el.textContent ?? "");
  expect(first).not.toContain("roadmap.lotConflict.branch.notAdoptable");
  expect(second).toContain("roadmap.lotConflict.proposal.touches_default_queue");
  expect(second).toContain("roadmap.lotConflict.refusal.branch_not_replayable");
});

test("a branch tells the cards it puts in and takes out of the default queue, and a branch that does not tells none", async () => {
  const through = mutationBranch({ queue: { entering: [KNOWN_CARD], leaving: [UNKNOWN_CARD] } });
  const entering = mutationBranch({ mutation_id: "third", queue: { entering: [KNOWN_CARD], leaving: [] } });
  const leaving = mutationBranch({ mutation_id: "fourth", queue: { entering: [], leaving: [KNOWN_CARD] } });
  answer = async (id) => read(id, { branches: [through, mutationBranch({ mutation_id: "other" }), entering, leaving] });
  await openDialog();
  const [first, second, third, fourth] = [...container.querySelectorAll(".rm-lc-branch")].map((el) => el.textContent ?? "");
  const told = (text: string | undefined, key: string) => text?.includes(`roadmap.lotConflict.branch.${key}`);
  const keys = ["defaultQueue", "queueEntering", "queueLeaving"];
  expect(keys.map((key) => [told(first, key), told(second, key), told(third, key), told(fourth, key)])).toEqual([
    [true, false, true, true],
    [true, false, true, false],
    [true, false, false, true],
  ]);
  expect(first).toContain(UNKNOWN_CARD);
});

test("a branch that only ranks tells each rank in order, and strikes the cards adopting leaves out", async () => {
  const [DONE, ASIDE, OTHER] = ["ca4d0003-aaaa-bbbb-cccc-dddddddddddd", "ca4d0004-aaaa-bbbb-cccc-dddddddddddd", "ca4d0005-aaaa-bbbb-cccc-dddddddddddd"];
  const items = [
    { id: KNOWN_CARD, title: "Known card", status: "planned" },
    { id: DONE, title: "Done card", status: "archived" },
    { id: ASIDE, title: "Aside card", status: "planned", inactive: true },
    { id: OTHER, title: "Other card", status: "planned" },
  ] as unknown as RoadmapItem[];
  const ranking = mutationBranch({
    queue: {
      entering: [],
      leaving: [],
      ranks: [
        { op: "place", ids: [KNOWN_CARD, DONE], before: OTHER },
        { op: "join", ids: [KNOWN_CARD], anchor: ASIDE },
        { op: "place", ids: [UNKNOWN_CARD], at: "end" },
        { op: "place", ids: [OTHER], after: KNOWN_CARD },
        { op: "join", ids: [DONE], anchor: UNKNOWN_CARD },
      ],
    },
  });
  answer = async (id) => read(id, { branches: [ranking, mutationBranch({ mutation_id: "other", queue: { entering: [], leaving: [] } })] });
  await openDialog(items);
  const [first, second] = [...container.querySelectorAll(".rm-lc-branch")];
  const ranks = [...(first?.querySelectorAll(".rm-lc-ranks > li") ?? [])].map((li) => ({
    place: ["before", "after", "with", "start", "end"].filter((key) => li.textContent?.includes(`roadmap.lotConflict.branch.rank.${key}`)),
    struck: [...li.querySelectorAll(".rm-lc-dropped")].map((el) => el.textContent?.replace(/ \S+$/, "")),
    told: li.textContent?.includes("roadmap.lotConflict.branch.rank.dropped"),
  }));
  expect(ranks).toEqual([
    { place: ["before"], struck: ["Done card"], told: true },
    { place: ["with"], struck: ["Known card", "Aside card"], told: true },
    { place: ["end"], struck: [], told: false },
    { place: ["after"], struck: [], told: false },
    { place: ["with"], struck: ["Done card"], told: true },
  ]);
  expect(first?.querySelectorAll(".rm-lc-ranks > li")[2]?.textContent).toContain(UNKNOWN_CARD);
  expect(first?.querySelectorAll(".rm-lc-ranks > li")[4]?.textContent).toContain(UNKNOWN_CARD);
  expect(first?.textContent).toContain("roadmap.lotConflict.branch.queueRanks");
  expect([second?.textContent?.includes("roadmap.lotConflict.branch.queueRanks"), second?.querySelector(".rm-lc-ranks")]).toEqual([false, null]);
});

const choiceText = (value: string): string =>
  container.querySelector(`input[value="${value}"]`)?.closest(".rm-lc-choice")?.textContent ?? "";

const choiceList = (): string[] =>
  [...container.querySelectorAll(".rm-lc-choices > li")].map((li) => {
    const radio = li.querySelector("input");
    return radio ? radio.value : [...li.querySelectorAll(".rm-lc-row")].map((row) => row.textContent ?? "").join(" | ");
  });

const FACT: LotConflictBranch = { kind: "fact", fingerprint: "f".repeat(64), origin_broker_id: ORIGIN };
const NAME_LINE = "proposed train 10717171roadmap.lotConflict.kind.name";

test("a branch is numbered where it is told and where it is adopted", async () => {
  answer = async (id) => read(id, { branches: [mutationBranch(), FACT, mutationBranch({ mutation_id: "other" })] });
  await openDialog();
  const heads = [...container.querySelectorAll(".rm-lc-branch > h4")].map((el) => el.textContent ?? "");
  expect(heads.map((head, i) => head.endsWith(`#${i + 1}`))).toEqual([true, true, true]);
  expect([0, 1, 2].map((i) => choiceText(`adopt:${i}`).includes(`roadmap.lotConflict.resolve.adopt #${i + 1}`))).toEqual([
    true,
    true,
    true,
  ]);
});

test("the lines of a change stand once under the choices of a mutation branch, and none under a fact branch", async () => {
  answer = async (id) => read(id, { branches: [mutationBranch(), FACT, mutationBranch({ mutation_id: "other" })] });
  await openDialog();
  expect(choiceList()).toEqual(["keep", "adopt:0", NAME_LINE, "adopt:1", "adopt:2", NAME_LINE]);
});

test("a branch that offers adopting and a new lot tells its lines once, after both", async () => {
  const shut = snapshot({ closed_at: "2026-09-03T11:00:00.000Z", color: null, members: [] });
  answer = async (id) =>
    read(id, { branches: [mutationBranch()], current: [{ lot_id: LOT, upstream_rev: 5, queue_rev: 1, snapshot: shut, purged: null }] });
  await openDialog();
  expect(choiceList()).toEqual(["keep", "adopt:0", "new_lot:0", NAME_LINE]);
});

test("a line says, lot by lot, which kinds of change the branch holds, and does not tell the change itself", async () => {
  const SECOND = "20717171-aaaa-bbbb-cccc-dddddddddddd";
  const whole = mutationBranch({
    lots: [
      {
        lot_id: LOT,
        base: { kind: "known", upstream_rev: 4, snapshot: snapshot() },
        proposed: snapshot({ name: "renamed\u202e", color: 5, closed_at: "2026-09-03T11:00:00.000Z", members: [KNOWN_CARD], waves: [] }),
      },
      { lot_id: SECOND, base: { kind: "new" }, proposed: snapshot({ name: "second lot" }) },
    ],
  });
  answer = async (id) => read(id, { branches: [whole] });
  await openDialog();
  const kind = (name: string): string => `roadmap.lotConflict.kind.${name}`;
  expect(choiceList()).toEqual([
    "keep",
    "adopt:0",
    `renamed<U+202E> 10717171${["name", "color", "closure", "left", "waves"].map(kind).join(", ")} | second lot 20717171${kind("new")}`,
  ]);
  expect(container.querySelector(".rm-lc-kinds")?.textContent).not.toContain("roadmap.lotConflict.field.name");
});

test("a lot the change leaves as the base had it is told as no change", async () => {
  const same = mutationBranch({
    lots: [{ lot_id: LOT, base: { kind: "known", upstream_rev: 4, snapshot: snapshot() }, proposed: snapshot() }],
  });
  answer = async (id) => read(id, { branches: [same] });
  await openDialog();
  expect(choiceList()).toEqual(["keep", "adopt:0", "release train 10717171roadmap.lotConflict.kind.none"]);
});

const FAMILIES: Record<string, string[]> = {
  reason: [
    "identity",
    "unknown_base",
    "remote_absent",
    "closed_vs_work",
    "name",
    "color",
    "closure",
    "membership",
    "waves",
    "purged",
    "open_execution",
    "open_send",
    "locked",
    "card_state",
    "source",
    "default_queue",
  ],
  state: ["open", "merged", "resolved"],
  proposal: ["unknown_base", "invalid", "touches_default_queue", "default_queue_moved", "default_queue_omitted", "default_queue_ranked"],
  refusal: [
    "conflict_not_open",
    "fact_conflict",
    "effects_unsupported",
    "effects_unreadable",
    "effects_omitted",
    "effects_truncated",
    "effects_unreadable_entries",
    "unreadable_entries",
    "branch_not_replayable",
  ],
  detail: ["unavailable", "unknown", "too_wide"],
  effects: ["unsupported", "unreadable", "omitted", "claimed", "unclaimed", "settled", "unsettled"],
  "effects.state": ["running", "interrupted", "closed"],
  "effects.interrupt": ["run-ended", "controller-gone", "controller-silent"],
  "effects.fact": ["start", "send", "settle", "claim", "interrupt", "close"],
  kind: ["name", "color", "closure", "joined", "left", "waves", "new", "unknown", "none"],
  "branch.rank": ["before", "after", "with", "start", "end", "dropped"],
};

test("every sentence the dialog picks from a value is worded", () => {
  const worded = new Set(Object.keys(english));
  const missing = Object.entries(FAMILIES)
    .flatMap(([family, values]) => values.map((value) => `roadmap.lotConflict.${family}.${value}`))
    .filter((key) => !worded.has(key));
  expect(missing).toEqual([]);
});

test("one Escape closes the dialog and reaches no other layer", async () => {
  let reached = 0;
  const other = (): void => void reached++;
  window.addEventListener("keydown", other);
  try {
    await openDialog();
    await act(async () => {
      container.querySelector(".rm-lc-modal")!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector(".rm-lc-modal")).toBeNull();
    expect(reached).toBe(0);
  } finally {
    window.removeEventListener("keydown", other);
  }
});

test("a purge, a closure and a waiting fact read as local dates, and a text that is no date is shown as it came", async () => {
  const closed = "2026-09-03T11:00:00.000Z";
  const waited = "2026-09-04T12:00:00.000Z";
  answer = async (id) =>
    ({
      ...read(id, {
        current: [
          { lot_id: LOT, upstream_rev: 5, queue_rev: 1, snapshot: snapshot({ closed_at: closed }), purged: { closed_at: "never\u202e" } },
        ],
      }),
      own: effects([execution({ last_fact: { kind: "send", seq: 3, received_at: waited } })]),
    }) as LotConflictDetailRead;
  fakeUseDeck.setState({ config: { locale: FOREIGN_LOCALE } });
  await openDialog();
  const shown = container.textContent ?? "";
  expect(shown).toMatch(/roadmap\.lotConflict\.field\.closure9月\d{1,2}日\D*\d{2}:\d{2}/);
  expect(shown).toMatch(/roadmap\.lotConflict\.own\.lastFactroadmap\.lotConflict\.effects\.fact\.send 9月\d{1,2}日\D*\d{2}:\d{2}/);
  expect(shown).toContain("roadmap.lotConflict.principal.purged never<U+202E>");
  expect([shown.includes(closed), shown.includes(waited)]).toEqual([false, false]);
});
