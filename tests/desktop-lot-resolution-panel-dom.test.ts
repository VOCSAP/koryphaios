// The panel inside its dialog. Untranslated keys resolve to the key itself.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import type { Root } from "../desktop/tests-support/react-test-harness"; // type-only: erased, no runtime resolution
import { mockStore, storeMockStubs } from "./_store-mock";
import english from "../desktop/locales/en.json";
import type { LotConflictBranch, LotConflictInput, LotConflictSnapshot } from "../desktop/src/shared/roadmap-lot-conflict.ts";
import type {
  LotComposeResult,
  LotConflictDetailRead,
  LotProposal,
  LotProposalResult,
  LotResolveResult,
  RoadmapItem,
  RoadmapSyncEvent,
} from "../desktop/src/shared/types.ts";

const { act, React, createRoot, create } = await import("../desktop/tests-support/react-test-harness");

const A = "lot:aaaaaaaa-1111-2222-3333-444444444444";
const B = "lot:bbbbbbbb-1111-2222-3333-444444444444";
const LOT = "10717171-aaaa-bbbb-cccc-dddddddddddd";
const CARD = "ca4d0001-aaaa-bbbb-cccc-dddddddddddd";
const CLOSED = "2026-12-01T10:00:00.000Z";
const HIDDEN = "‮";

function sync(
  ids: string[],
  resolutions: { conflict_id: string; state: "pending" | "refused"; code: string | null; resolution_id?: string }[] = [],
): RoadmapSyncEvent {
  return {
    status: {
      mode: "replica",
      lot_offline: {
        conflicts: [],
        conflicts_total: 0,
        resolutions: resolutions.map((one, index) => ({ project_key: "p", resolution_id: `resolution-${index}`, ...one })),
        resolutions_total: resolutions.length,
      },
    },
    conflicts: [],
    lot_list: { conflicts: ids.map((conflict_id) => ({ conflict_id, revision: 1 })), complete: true },
  } as unknown as RoadmapSyncEvent;
}

const fakeUseDeck = create<{ dict: Record<string, string>; remote: boolean; roadmapSync: RoadmapSyncEvent }>(() => ({
  dict: {},
  remote: false,
  roadmapSync: sync([]),
}));

mockStore({
  useDeck: fakeUseDeck,
  ...storeMockStubs,
  errorText: (e: unknown): string => (e instanceof Error ? e.message : String(e)),
});

const { LotConflictEntry } = await import("../desktop/src/renderer/src/components/LotConflictDialog");
const { useLotDrafts } = await import("../desktop/src/renderer/src/lot-resolution-drafts");

const snapshot = (over: Partial<LotConflictSnapshot> = {}): LotConflictSnapshot => ({
  name: "Release",
  color: 2,
  closed_at: null,
  created_by: "deck",
  created_at: "2026-11-01T10:00:00.000Z",
  members: [CARD],
  waves: [],
  execution_refs: [],
  ...over,
});
const shut = snapshot({ closed_at: CLOSED, color: null, members: [] });

interface Shape {
  state?: LotConflictInput["state"];
  principal?: LotConflictSnapshot;
  proposed?: LotConflictSnapshot;
  proposal?: "replayed" | "invalid";
  facts_seq?: number;
  omitted?: boolean;
}

function detail(id: string, over: Shape = {}): LotConflictDetailRead {
  const proposal = over.proposal ?? "replayed";
  const branch: LotConflictBranch = {
    kind: "mutation",
    replica_id: "replica-0001",
    mutation_id: "mutation-0001",
    proposal,
    lots: [
      {
        lot_id: LOT,
        base: { kind: "known", upstream_rev: 4, snapshot: snapshot() },
        proposed: proposal === "replayed" ? (over.proposed ?? snapshot({ name: "Offline" })) : null,
      },
    ],
  };
  return {
    kind: "read",
    broker_id: "principal",
    effects: over.omitted
      ? { kind: "omitted" }
      : { kind: "read", effects: { facts_seq: over.facts_seq ?? 12, unreadable: 0, executions_total: 0, executions: [] } },
    input: {
      conflict_id: id,
      project_key: "p",
      revision: 1,
      lot_ids: [LOT],
      card_ids: [CARD],
      reasons: ["name"],
      state: over.state ?? "open",
      merged_into: null,
      resolution_id: null,
      bases: [],
      branches: [branch],
      unreadable: 0,
      current: [{ lot_id: LOT, upstream_rev: 5, queue_rev: 1, snapshot: over.principal ?? snapshot(), purged: null }],
      default_queue_rev: 1,
    },
  };
}

const composition = (over: Partial<Extract<LotComposeResult, { ok: true }>> = {}): LotComposeResult => ({
  ok: true,
  preview: "preview-handle",
  resolution_id: "resolution-0001",
  seen: { revision: 1, facts_seq: 12 },
  writes: [{ lot_id: LOT, before: snapshot(), after: snapshot({ name: `Off${HIDDEN}line`, members: [] }) }],
  restored: [{ lot_id: "9e570000-aaaa-bbbb-cccc-dddddddddddd", members: ["ca4d0009-restored"] }],
  ...over,
});

let reads: string[] = [];
let composes: unknown[][] = [];
let signs: string[] = [];
let shape: Shape = {};
let composed: () => Promise<LotComposeResult>;
let signed: () => Promise<LotResolveResult>;
const listeners = new Set<(list: LotProposal[]) => void>();
let listing: () => Promise<LotProposal[]>;
let deposits: unknown[][] = [];
let deposited: () => Promise<LotProposalResult>;
let dismissals: string[] = [];
let dismissed: () => Promise<boolean>;
let reports: unknown[][] = [];
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  reads = [];
  composes = [];
  signs = [];
  shape = {};
  composed = async () => composition();
  signed = async () => ({ ok: true, outcome: "resolved", replayed: false });
  listeners.clear();
  listing = async () => [];
  deposits = [];
  deposited = async () => ({ ok: true, proposal: "proposal-1" });
  dismissals = [];
  dismissed = async () => true;
  reports = [];
  useLotDrafts.setState({ drafts: {} });
  fakeUseDeck.setState({ dict: {}, remote: false, roadmapSync: sync([A]) });
  (window as unknown as { api: unknown }).api = {
    roadmapLotConflict: async (id: string) => {
      reads.push(id);
      return detail(id, shape);
    },
    roadmapLotResolutionCompose: (id: string, choice: unknown) => {
      composes.push([id, choice]);
      return composed();
    },
    roadmapLotResolve: (preview: string) => {
      signs.push(preview);
      return signed();
    },
    onRoadmapLotProposals: (cb: (list: LotProposal[]) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    roadmapLotProposals: () => listing(),
    roadmapLotPropose: (...args: unknown[]) => {
      deposits.push(args);
      return deposited();
    },
    roadmapLotProposalDismiss: (id: string) => {
      dismissals.push(id);
      return dismissed();
    },
    reportError: (...args: unknown[]) => reports.push(args),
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
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function click(el: Element | null | undefined): Promise<void> {
  if (!el) throw new Error("nothing to click");
  await act(async () => {
    (el as HTMLElement).click();
  });
  await settle();
}

async function open(): Promise<void> {
  await act(async () => {
    root.render(React.createElement(LotConflictEntry, { items: [{ id: CARD, title: "Known card" }] as unknown as RoadmapItem[] }));
  });
  await click(container.querySelector(".rm-lc-open"));
}

const radio = (value: string): HTMLInputElement | null => container.querySelector(`input[value="${value}"]`);
const button = (key: string): HTMLButtonElement | undefined =>
  [...container.querySelectorAll("button")].find((el) => el.textContent?.trim() === key);
const COMPOSE = "roadmap.lotConflict.resolve.compose";
const SIGN = "roadmap.lotConflict.resolve.sign";
const RESEND = "roadmap.lotConflict.resolve.resend";
const panel = (): string => container.querySelector(".rm-lc-resolve")?.textContent ?? "";
const choiceText = (value: string): string => radio(value)?.closest(".rm-lc-choice")?.textContent ?? "";

async function compose(value = "keep"): Promise<void> {
  await click(radio(value));
  await click(button(COMPOSE));
}

test("a refused choice cannot be taken and says every reason", async () => {
  shape = { proposal: "invalid" };
  await open();
  expect([radio("keep")!.disabled, radio("adopt:0")!.disabled]).toEqual([false, true]);
  expect(choiceText("adopt:0")).toContain("roadmap.lotConflict.refusal.branch_not_replayable");
});

test("a conflict that is not open refuses keeping too", async () => {
  shape = { state: "resolved" };
  await open();
  expect(radio("keep")!.disabled).toBe(true);
  expect(choiceText("keep")).toContain("roadmap.lotConflict.refusal.conflict_not_open");
});

test("a choice drafted before it was refused cannot be composed", async () => {
  await open();
  await click(radio("adopt:0"));
  expect(button(COMPOSE)!.disabled).toBe(false);
  shape = { proposal: "invalid" };
  await click(button("roadmap.lotConflict.reread"));
  expect(button(COMPOSE)!.disabled).toBe(true);
});

test("a new lot is offered only when the principal closed what the change leaves open", async () => {
  await open();
  expect(radio("new_lot:0")).toBeNull();
  shape = { principal: shut };
  await click(button("roadmap.lotConflict.reread"));
  expect([radio("adopt:0")!.disabled, radio("new_lot:0")!.disabled]).toEqual([true, false]);
  expect(choiceText("adopt:0")).toContain(`roadmap.lotConflict.resolve.stranded Release ${LOT.slice(0, 8)}`);
  expect(choiceText("adopt:0")).toContain(`roadmap.lotConflict.resolve.closure Release ${LOT.slice(0, 8)}`);
  await compose("new_lot:0");
  expect(composes).toEqual([[A, { kind: "new_lot", branch: 0 }]]);
});

test("the choices of one change carry its number and keeping carries none", async () => {
  shape = { principal: shut };
  await open();
  expect(choiceText("adopt:0")).toContain("roadmap.lotConflict.resolve.adopt #1 replica-0001");
  expect(choiceText("new_lot:0")).toContain("roadmap.lotConflict.resolve.newLot #1 replica-0001");
  expect(choiceText("keep")).not.toContain("#");
});

test.each<[string, Shape, string[]]>([
  ["an open lot", {}, ["adopt:0"]],
  ["a lot closed on the principal", { principal: shut }, ["adopt:0", "new_lot:0"]],
])("omitted effects leave keeping alone to take, and say why under each change of %s", async (_name, over, changes) => {
  shape = { ...over, omitted: true };
  await open();
  expect([radio("keep")!.disabled, ...changes.map((value) => radio(value)!.disabled)]).toEqual([false, ...changes.map(() => true)]);
  for (const value of changes) expect(choiceText(value)).toContain("roadmap.lotConflict.refusal.effects_omitted");
});

test("a colour the change does not carry over is said on its choice", async () => {
  shape = { proposed: snapshot({ color: 5 }) };
  await open();
  expect(choiceText("adopt:0")).toContain("roadmap.lotConflict.resolve.colorKept");
  expect(choiceText("keep")).not.toContain("roadmap.lotConflict.resolve.colorKept");
});

test("nothing is signed before the result is shown whole: writes, restored lots and cards leaving for none", async () => {
  await open();
  expect(button(SIGN) !== undefined).toBe(false);
  await compose();
  const preview = container.querySelector(".rm-lc-preview")!.textContent!;
  expect(preview).toContain("Release → Off<U+202E>line");
  expect(preview).not.toContain(HIDDEN);
  expect(preview).toContain("roadmap.lotConflict.resolve.restored9e570000ca4d0009-restored");
  expect(preview).toContain(`roadmap.lotConflict.resolve.releasedKnown card ${CARD.slice(0, 8)}`);
  await click(button(SIGN));
  expect(signs).toEqual(["preview-handle"]);
});

test("waves a write changes are shown whole, card by card, where the signature is offered", async () => {
  const waves = [["ca4d0011-first-wave"], ["ca4d0012-second-wave", "ca4d0013-second-wave"]];
  const members = waves.flat();
  composed = async () =>
    composition({
      writes: [{ lot_id: LOT, before: snapshot({ members, waves: [members] }), after: snapshot({ members, waves }) }],
      restored: [],
    });
  await open();
  await compose();
  const shown = [...container.querySelectorAll(".rm-lc-preview .rm-lc-waves > li")].map((el) => el.textContent);
  expect(shown).toEqual([waves[0]!.join(""), waves[1]!.join("")]);
  expect(button(SIGN)).toBeDefined();
});

test("a composition read otherwise than the conflict shown is neither previewed nor signable, even before it is dropped", async () => {
  const { observe } = useLotDrafts.getState();
  useLotDrafts.setState({
    observe: () => {},
    drafts: {
      [A]: {
        choice: { kind: "keep" },
        composed: composition({ seen: { revision: 1, facts_seq: 99 } }) as never,
        busy: null,
        unanswered: false,
        sent: null,
        result: null,
      },
    },
  });
  try {
    await open();
    expect(radio("keep")!.checked).toBe(true);
    expect([container.querySelector(".rm-lc-preview") !== null, button(SIGN) !== undefined]).toEqual([false, false]);
  } finally {
    useLotDrafts.setState({ observe });
  }
});

test("a resolution the status holds as pending locks the gestures until it leaves, and the broker's refusal is told", async () => {
  fakeUseDeck.setState({ roadmapSync: sync([A], [{ conflict_id: A, state: "pending", code: null }]) });
  signed = async () => ({ ok: false, code: "lot_resolution_pending" });
  await open();
  expect(gestures()).toEqual([true, true, true]);
  await act(async () => fakeUseDeck.setState({ roadmapSync: sync([A]) }));
  await compose();
  await click(button(SIGN));
  expect(panel()).toContain("roadmap.lotConflict.resolve.refused roadmap.lotConflict.failure.lot_resolution_pending");
});

const PENDING = "roadmap.lotConflict.resolve.pending";
const REFUSED = "roadmap.lotConflict.resolve.shareRefused";
const AFTER_REFUSAL = "roadmap.lotConflict.resolve.afterRefusal";
const SENT = "roadmap.lotConflict.resolve.sent";
const told = (key: string): number => panel().split(key).length - 1;
const gestures = (): boolean[] => [radio("keep")!.disabled, radio("adopt:0")!.disabled, button(COMPOSE)!.disabled];
const held = (state: "pending" | "refused", resolution_id = "resolution-0001"): RoadmapSyncEvent =>
  sync([A], [{ conflict_id: A, state, resolution_id, code: state === "refused" ? "lot_resolution_blocked" : null }]);
async function status(event: RoadmapSyncEvent): Promise<void> {
  await act(async () => {
    fakeUseDeck.setState({ roadmapSync: event });
  });
  await settle();
}

async function record(): Promise<void> {
  signed = async () => ({ ok: true, outcome: "pending", replayed: false });
  await compose();
  await click(button(SIGN));
}

test("a decision just recorded waits once on screen with the gestures locked, an older refusal hidden", async () => {
  fakeUseDeck.setState({ roadmapSync: held("refused", "resolution-older") });
  await open();
  await record();
  expect([told(PENDING), told(REFUSED), gestures()]).toEqual([1, 0, [true, true, true]]);
  await status(held("pending"));
  expect([told(PENDING), told(REFUSED), gestures()]).toEqual([1, 0, [true, true, true]]);
});

test.each<[string, boolean, "pending" | "refused", number[], boolean]>([
  ["over no line, now waiting", false, "pending", [1, 0], true],
  ["over no line, now refused", false, "refused", [0, 1], false],
  ["over an older refusal, now waiting", true, "pending", [1, 0], true],
  ["over an older refusal, now refused", true, "refused", [0, 1], false],
])("a decision another Deck replaced before the first poll gives way to its line: %s", async (_name, older, state, lines, locked) => {
  if (older) fakeUseDeck.setState({ roadmapSync: held("refused", "resolution-older") });
  await open();
  await record();
  await status(held(state, "resolution-other"));
  expect([[told(PENDING), told(REFUSED)], gestures()]).toEqual([lines, [locked, locked, locked]]);
});

test("the operator's reread releases a recorded decision the status still does not name", async () => {
  await open();
  await record();
  expect([told(PENDING), gestures()[0]]).toEqual([1, true]);
  await click(button("roadmap.lotConflict.reread"));
  expect([told(PENDING), gestures()]).toEqual([0, [false, false, false]]);
});

test("a reread over a status that left resolutions out releases nothing", async () => {
  await open();
  await record();
  const cut = sync([A]);
  (cut.status.lot_offline as { resolutions_total: number }).resolutions_total = 3;
  await status(cut);
  await click(button("roadmap.lotConflict.reread"));
  expect([told(PENDING), gestures()[0]]).toEqual([1, true]);
});

test("a refusal of the recorded decision is told alone, with what remains possible and the gestures open", async () => {
  await open();
  await record();
  await status(held("refused"));
  expect([told(PENDING), told(REFUSED), told(AFTER_REFUSAL)]).toEqual([0, 1, 1]);
  expect([radio("keep")!.disabled, radio("adopt:0")!.disabled]).toEqual([false, false]);
});

test("a recorded decision leaving the status is told sent, nothing waiting, and the conflict is read again once", async () => {
  await open();
  await record();
  await status(held("pending"));
  const before = reads.length;
  await status(sync([A]));
  expect([told(PENDING), told(SENT), reads.length - before]).toEqual([0, 1, 1]);
  await status(sync([A]));
  expect(reads.length - before).toBe(1);
});

test("a status that left resolutions out settles nothing", async () => {
  await open();
  await record();
  await status(held("pending"));
  const before = reads.length;
  const cut = sync([A]);
  (cut.status.lot_offline as { resolutions_total: number }).resolutions_total = 3;
  await status(cut);
  expect([told(SENT), reads.length - before]).toEqual([0, 0]);
});

test.each<[string, "pending" | "refused", number]>([
  ["a decision the status still holds as pending", "pending", 0],
  ["a refusal the status keeps", "refused", 1],
])("on a conflict read resolved, %s says nothing waits and proposes nothing more", async (_name, state, refusals) => {
  shape = { state: "resolved" };
  fakeUseDeck.setState({ roadmapSync: held(state) });
  await open();
  expect([told(PENDING), told(REFUSED), told(AFTER_REFUSAL)]).toEqual([0, refusals, 0]);
});

test("a decision recorded on a conflict then read resolved is no longer told waiting", async () => {
  await open();
  await record();
  shape = { state: "resolved" };
  const moved = sync([A]);
  moved.lot_list!.conflicts[0]!.revision = 2;
  await status(moved);
  expect([reads.length > 2, told(PENDING)]).toEqual([true, 0]);
});

test.each<[string, LotResolveResult[]]>([
  ["on the first send", [{ ok: false, code: "refused", status: 403 }]],
  ["on a send again", [{ ok: false, code: "no_answer" }, { ok: false, code: "refused", status: 403 }]],
])("a 403 under no known code %s tells its status and leaves no Send again", async (_name, answers) => {
  const queue = [...answers];
  signed = async () => queue.shift()!;
  await open();
  await compose();
  await click(button(SIGN));
  if (queue.length > 0) await click(button(RESEND));
  expect(panel()).toContain("roadmap.lotConflict.resolve.refused roadmap.lotConflict.failure.refused HTTP 403");
  expect([button(RESEND) !== undefined, radio("keep")!.disabled]).toEqual([false, false]);
});

test("a paired client proposes nothing while a resolution of the conflict waits", async () => {
  fakeUseDeck.setState({ remote: true });
  await open();
  await click(radio("keep"));
  expect(button(PROPOSE)!.disabled).toBe(false);
  await status(held("pending"));
  expect(button(PROPOSE)!.disabled).toBe(true);
});

test("a composition of another reading is not offered for signature, and the conflict is read again", async () => {
  composed = async () => composition({ seen: { revision: 1, facts_seq: 13 } });
  await open();
  await compose();
  expect([reads.length, button(SIGN) !== undefined]).toEqual([2, false]);
  expect(panel()).toContain("roadmap.lotConflict.resolve.moved");
});

test("a resolution is told, and the conflict read again", async () => {
  await open();
  await compose();
  await click(button(SIGN));
  expect(reads.length).toBe(2);
  expect(panel()).toContain("roadmap.lotConflict.resolve.resolved");
});

test("a pending resolution is told as local and not withdrawable, with no control to withdraw it", async () => {
  signed = async () => ({ ok: true, outcome: "pending", replayed: false });
  await open();
  await compose();
  await click(button(SIGN));
  expect(panel()).toContain("roadmap.lotConflict.resolve.pending roadmap.lotConflict.resolve.notWithdrawable");
  expect([...container.querySelectorAll(".rm-lc-resolve button")].map((el) => el.textContent)).toEqual([COMPOSE]);
});

test("what the broker status holds of this conflict is told, pending or refused, and of no other", async () => {
  fakeUseDeck.setState({
    roadmapSync: sync([A], [
      { conflict_id: A, state: "refused", code: "lot_resolution_stale" },
      { conflict_id: B, state: "pending", code: null },
    ]),
  });
  await open();
  expect(panel()).toContain("roadmap.lotConflict.resolve.shareRefused roadmap.lotConflict.failure.lot_resolution_stale");
  expect(panel()).not.toContain("roadmap.lotConflict.resolve.pending");
  await act(async () => fakeUseDeck.setState({ roadmapSync: sync([A], [{ conflict_id: A, state: "pending", code: null }]) }));
  expect(panel()).toContain("roadmap.lotConflict.resolve.pending roadmap.lotConflict.resolve.notWithdrawable");
});

test("a send without answer leaves Send again and Reread alone, until a preview then gone and a reread open a fresh draft", async () => {
  signed = async () => ({ ok: false, code: "no_answer" });
  await open();
  await compose();
  await click(button(SIGN));
  expect(panel()).toContain("roadmap.lotConflict.resolve.noAnswer");
  expect(panel()).toContain("roadmap.lotConflict.resolve.unanswered");
  const offered = (): boolean[] => [radio("keep")!.disabled, radio("adopt:0")!.disabled, button(COMPOSE)!.disabled];
  await click(radio("adopt:0"));
  await click(button(COMPOSE));
  await click(button("roadmap.lotConflict.reread"));
  expect([offered(), radio("keep")!.checked]).toEqual([[true, true, true], true]);
  signed = async () => ({ ok: false, code: "preview_unknown" });
  await click(button(RESEND));
  expect([signs, composes.length]).toEqual([["preview-handle", "preview-handle"], 1]);
  expect(panel()).toContain("roadmap.lotConflict.resolve.unanswered");
  expect(panel()).not.toContain("roadmap.lotConflict.resolve.previewGone");
  expect([button(RESEND) !== undefined, offered()]).toEqual([false, [true, true, true]]);
  await click(button("roadmap.lotConflict.reread"));
  expect([radio("keep")!.disabled, radio("keep")!.checked]).toEqual([false, false]);
  expect(panel()).not.toContain("roadmap.lotConflict.resolve.unanswered");
});

test("a draft outlives the dialog, with the answer that came once it was closed", async () => {
  let answer!: (value: LotResolveResult) => void;
  signed = () => new Promise((r) => (answer = r));
  await open();
  await compose("adopt:0");
  await click(button(SIGN));
  await click(container.querySelector('button[aria-label="common.close"]'));
  await act(async () => answer({ ok: false, code: "no_answer" }));
  await click(container.querySelector(".rm-lc-open"));
  expect(radio("adopt:0")!.checked).toBe(true);
  expect(button(RESEND)).toBeDefined();
});

test("nothing can be chosen, composed or signed while a call is out", async () => {
  composed = () => new Promise(() => {});
  await open();
  await compose();
  expect([radio("keep")!.disabled, button("roadmap.lotConflict.resolve.composing")!.disabled]).toEqual([true, true]);
});

test("a blocked resolution says every reason and the principal's revision", async () => {
  signed = async () => ({ ok: false, code: "lot_resolution_blocked", reasons: ["locked", "fact_provenance", "unrecognised"], revision: 7 });
  await open();
  await compose();
  await click(button(SIGN));
  for (const reason of ["locked", "fact_provenance", "unrecognised"]) expect(panel()).toContain(`roadmap.lotConflict.reason.${reason}`);
  expect(panel()).toContain("roadmap.lotConflict.failure.lot_resolution_blocked");
  expect(panel()).toContain("roadmap.lotConflict.resolve.principalRevision 7");
});

test("a composition refused names what stands in its way", async () => {
  composed = async () => ({ ok: false, code: "composition", refusal: { code: "card_elsewhere", card_ids: [CARD] } });
  await open();
  await compose();
  expect(panel()).toContain("roadmap.lotConflict.composition.card_elsewhere");
  expect(panel()).toContain(`Known card ${CARD.slice(0, 8)}`);
});

test("a conflict merged into a listed one leads to it", async () => {
  fakeUseDeck.setState({ roadmapSync: sync([A, B]) });
  signed = async () => ({ ok: false, code: "lot_conflict_merged", merged_into: B });
  await open();
  await compose();
  await click(button(SIGN));
  await click(button("roadmap.lotConflict.resolve.mergedInto"));
  expect(reads.at(-1)).toBe(B);
});

test("a call that fails shows its words with what they hide", async () => {
  composed = async () => {
    throw new Error(`broker${HIDDEN}words`);
  };
  await open();
  await compose();
  expect(panel()).toContain("roadmap.lotConflict.resolve.rejected broker<U+202E>words");
  expect(panel()).not.toContain(HIDDEN);
});

const FAMILIES: Record<string, string[]> = {
  composition: ["refused_by_choices", "read_moved", "nothing_closed", "too_large", "principal_closed", "card_elsewhere", "card_unknown"],
  failure: [
    "invalid_request",
    "detail_unavailable",
    "detail_unknown",
    "detail_too_wide",
    "unsupported",
    "failed",
    "lot_offline_unsupported",
    "lot_resolution_unproven",
    "lot_resolution_misbound",
    "lot_resolution_too_large",
    "lot_resolution_misrouted",
    "lot_resolution_invalid",
    "lot_resolution_reused",
    "lot_resolution_pending",
    "lot_resolution_stale",
    "lot_resolution_blocked",
    "lot_directive",
    "lot_conflict_unknown",
    "lot_conflict_merged",
    "lot_conflict_stale",
    "lot_conflict_too_wide",
    "refused",
  ],
  reason: ["fact_provenance", "unrecognised"],
  "deposit.refused": ["invalid_request", "conflict_unknown"],
};

const BRANCH = JSON.stringify(["replica-0001", "mutation-0001"]);
const PROPOSE = "roadmap.lotConflict.deposit.propose";
const TAKE_UP = "roadmap.lotConflict.deposit.takeUp";
const DISMISS = "roadmap.lotConflict.deposit.dismiss";
const proposal = (over: Partial<LotProposal> = {}): LotProposal => ({
  id: "proposal-1",
  conflict_id: A,
  choice: { kind: "adopt", branch: BRANCH },
  seen: { revision: 1, facts_seq: 12 },
  ...over,
});
const card = (): string | null => container.querySelector(".rm-lc-proposal")?.textContent ?? null;
const push = (list: LotProposal[]): Promise<void> => act(async () => listeners.forEach((cb) => cb(list)));

test("a paired client proposes the picked choice with the reading shown, and composes or signs nothing", async () => {
  fakeUseDeck.setState({ remote: true });
  await open();
  expect([button(COMPOSE), button(SIGN), button(PROPOSE)!.disabled]).toEqual([undefined, undefined, true]);
  await click(radio("adopt:0"));
  await click(button(PROPOSE));
  expect(deposits).toEqual([[A, { kind: "adopt", branch: BRANCH }, { revision: 1, facts_seq: 12 }]]);
  expect(card()).toBeNull();
  await push([proposal()]);
  expect(card()).toContain("roadmap.lotConflict.deposit.awaiting");
  expect(card()).toContain("roadmap.lotConflict.resolve.adopt #1 replica-0001 mutation-0001");
  expect([button(TAKE_UP), button(DISMISS), composes, signs, reports]).toEqual([undefined, undefined, [], [], []]);
});

test("a paired client cannot propose a choice the reading has come to refuse", async () => {
  fakeUseDeck.setState({ remote: true });
  await open();
  await click(radio("adopt:0"));
  shape = { proposal: "invalid" };
  await click(button("roadmap.lotConflict.reread"));
  expect(button(PROPOSE)!.disabled).toBe(true);
});

test.each<[string, () => Promise<LotProposalResult>, string, string]>([
  [
    "refused",
    async () => ({ ok: false, code: "conflict_unknown" }),
    "roadmap.lotConflict.deposit.refused.conflict_unknown",
    "a lot resolution proposal was refused",
  ],
  [
    "failed",
    async () => {
      throw new Error(`host${HIDDEN}words`);
    },
    "roadmap.lotConflict.deposit.failed host<U+202E>words",
    "a lot resolution could not be proposed",
  ],
])("a %s deposit is said on screen and reported without its words", async (_name, answer, said, reported) => {
  fakeUseDeck.setState({ remote: true });
  deposited = answer;
  await open();
  await click(radio("keep"));
  await click(button(PROPOSE));
  expect(panel()).toContain(said);
  expect(reports).toEqual([["roadmap", reported]]);
  expect(button(PROPOSE)!.disabled).toBe(false);
});

test.each<[string, Shape, RoadmapSyncEvent]>([
  ["the conflict is no longer open", { state: "resolved" }, sync([A])],
  ["a resolution of it is pending", {}, sync([A], [{ conflict_id: A, state: "pending", code: null }])],
])("a paired client shows nothing awaiting once %s", async (_name, read, status) => {
  fakeUseDeck.setState({ remote: true, roadmapSync: status });
  shape = read;
  listing = async () => [proposal()];
  await open();
  expect(card()).toBeNull();
});

test("a proposal received fills no draft until the operator takes it up", async () => {
  listing = async () => [proposal()];
  await open();
  expect(card()).toContain("roadmap.lotConflict.deposit.received");
  expect(card()).toContain("roadmap.lotConflict.resolve.adopt #1 replica-0001 mutation-0001");
  expect(card()).not.toContain("roadmap.lotConflict.deposit.moved");
  expect([radio("adopt:0")!.checked, useLotDrafts.getState().drafts[A]]).toEqual([false, undefined]);
  await click(button(TAKE_UP));
  expect([radio("adopt:0")!.checked, button(TAKE_UP)!.disabled, button(COMPOSE)!.disabled]).toEqual([true, true, false]);
  expect([composes, signs, dismissals, deposits]).toEqual([[], [], [], []]);
});

test("the proposal of another conflict is not shown", async () => {
  listing = async () => [proposal({ conflict_id: B })];
  await open();
  expect(card()).toBeNull();
});

test.each<[string, LotProposal["seen"]]>([
  ["revision", { revision: 2, facts_seq: 12 }],
  ["fact cursor", { revision: 1, facts_seq: 11 }],
])("a proposal made on another %s says so and can still be taken up", async (_name, seen) => {
  listing = async () => [proposal({ seen })];
  await open();
  expect(card()).toContain("roadmap.lotConflict.deposit.moved");
  expect(button(TAKE_UP)!.disabled).toBe(false);
});

test.each<[string, Shape, LotProposal["choice"]]>([
  ["names a branch gone from the reading", {}, { kind: "adopt", branch: JSON.stringify(["replica-0002", "mutation-0001"]) }],
  ["asks what the reading refuses", { proposal: "invalid" }, { kind: "adopt", branch: BRANCH }],
  ["asks a new lot the reading does not offer", {}, { kind: "new_lot", branch: BRANCH }],
])("a proposal that %s cannot be taken up", async (_name, read, choice) => {
  shape = read;
  listing = async () => [proposal({ choice })];
  await open();
  expect(card()).toContain("roadmap.lotConflict.deposit.unavailable");
  expect(card()).toContain(`roadmap.lotConflict.resolve.${choice.kind === "adopt" ? "adopt" : "newLot"}`);
  expect(button(TAKE_UP)!.disabled).toBe(true);
});

test.each<[string, () => Promise<LotResolveResult>]>([
  ["is out", () => new Promise(() => {})],
  ["has no answer", async () => ({ ok: false, code: "no_answer" })],
])("nothing is taken up while a send %s", async (_name, answer) => {
  signed = answer;
  await open();
  await compose();
  await click(button(SIGN));
  await push([proposal()]);
  expect(button(TAKE_UP)!.disabled).toBe(true);
});

test("dismissing names the proposal shown, and a failure is said and reported without its words", async () => {
  listing = async () => [proposal({ id: "proposal-7" })];
  dismissed = async () => {
    throw new Error("host words");
  };
  await open();
  await click(button(DISMISS));
  expect(dismissals).toEqual(["proposal-7"]);
  expect(card()).toContain("roadmap.lotConflict.deposit.dismissFailed host words");
  expect(reports).toEqual([["roadmap", "a lot proposal could not be dismissed"]]);
});

test("a push stands over the first read answering after it, and closing the dialog stops the listening", async () => {
  let answer!: (list: LotProposal[]) => void;
  listing = () => new Promise((resolve) => (answer = resolve));
  await open();
  await push([proposal()]);
  await act(async () => answer([]));
  expect(card()).toContain("roadmap.lotConflict.deposit.received");
  await click(container.querySelector('button[aria-label="common.close"]'));
  expect(listeners.size).toBe(0);
});

test.each<[string, () => Promise<void>]>([
  ["a push", () => push([proposal()])],
  ["the dialog closing", () => click(container.querySelector('button[aria-label="common.close"]'))],
])("a first read failing after %s changes nothing and is not reported", async (_name, first) => {
  let fail!: (error: Error) => void;
  listing = () => new Promise((_resolve, reject) => (fail = reject));
  await open();
  await first();
  const shown = card();
  await act(async () => fail(new Error("host words")));
  expect([card(), reports]).toEqual([shown, []]);
});

test("a first read of the proposals that fails is reported", async () => {
  listing = async () => {
    throw new Error("host words");
  };
  await open();
  expect(reports).toEqual([["roadmap", "the lot proposals could not be read"]]);
});

test("every answer of a composition or a send is worded", () => {
  const worded = new Set(Object.keys(english));
  const missing = Object.entries(FAMILIES)
    .flatMap(([family, values]) => values.map((value) => `roadmap.lotConflict.${family}.${value}`))
    .filter((key) => !worded.has(key));
  expect(missing).toEqual([]);
});
