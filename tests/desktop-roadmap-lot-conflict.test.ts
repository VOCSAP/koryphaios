import { describe, expect, test } from "bun:test";
import {
  lotConflictChoices,
  lotConflictModel,
  lotSnapshotChange,
  releasedCards,
  type LotConflictBranch,
  type LotConflictEffects,
  type LotConflictExecution,
  type LotConflictInput,
  type LotConflictSend,
  type LotConflictSnapshot,
  type LotEffectsReading
} from "../desktop/src/shared/roadmap-lot-conflict.ts";

const LOT = "11111111-aaaa-4bbb-8ccc-222222222222";
const OTHER = "33333333-aaaa-4bbb-8ccc-444444444444";
const BROKER = "broker-origin-0001";
const REPLICA = "replica-0001";

const snapshot = (over: Partial<LotConflictSnapshot> = {}): LotConflictSnapshot => ({
  name: "Release",
  color: 2,
  closed_at: null,
  created_by: "operator",
  created_at: "2026-11-01T10:00:00.000Z",
  members: ["a", "b", "c"],
  waves: [["a", "b"], ["c"]],
  execution_refs: [],
  ...over
});

const known = (over: Partial<LotConflictSnapshot> = {}) => ({ kind: "known" as const, upstream_rev: 3, snapshot: snapshot(over) });

const mutation = (
  proposed: LotConflictSnapshot | null = snapshot(),
  over: Partial<Extract<LotConflictBranch, { kind: "mutation" }>> = {}
): Extract<LotConflictBranch, { kind: "mutation" }> => ({
  kind: "mutation",
  replica_id: REPLICA,
  mutation_id: "mutation-0001",
  proposal: "replayed",
  lots: [{ lot_id: LOT, base: known(), proposed }],
  ...over
});

const current = (held: LotConflictSnapshot | null = snapshot(), purged: { closed_at: string } | null = null) => ({
  lot_id: LOT,
  upstream_rev: 7,
  queue_rev: 4,
  snapshot: held,
  purged
});

const input = (over: Partial<LotConflictInput> = {}): LotConflictInput => ({
  conflict_id: "conflict-1",
  project_key: "github.com/vocsap/demo",
  revision: 2,
  lot_ids: [LOT],
  card_ids: ["a"],
  reasons: ["waves"],
  state: "open",
  merged_into: null,
  resolution_id: null,
  bases: [{ lot_id: LOT, base: known() }],
  branches: [mutation()],
  unreadable: 0,
  current: [current()],
  default_queue_rev: 9,
  ...over
});

const send = (over: Partial<LotConflictSend> = {}): LotConflictSend => ({
  card_id: "card-1",
  operation_id: "1764800000000:0f8fad5b-d9cb-469f-a165-70867728950e",
  claimed: true,
  settled: false,
  ...over
});

const execution = (over: Partial<LotConflictExecution> = {}): LotConflictExecution => ({
  lot_id: LOT,
  execution_ref: "execution-1",
  origin_broker_id: BROKER,
  relayed_by: null,
  controller: "desktop-peer-1",
  state: "running",
  interrupt_reason: null,
  sends_total: 1,
  sends: [send()],
  last_fact: { kind: "send", seq: 5, received_at: "2026-12-03T10:00:00.000Z" },
  ...over
});

const effects = (executions: LotConflictExecution[] = [execution()], over: Partial<LotConflictEffects> = {}): LotEffectsReading => ({
  kind: "read",
  effects: { facts_seq: 12, unreadable: 0, executions_total: executions.length, executions, ...over }
});

const numbered = (i: number, over: Partial<LotConflictExecution> = {}) => execution({ execution_ref: `execution-${i}`, ...over });

const modelOf = (over: Partial<LotConflictInput> = {}, reading: LotEffectsReading = effects()) => lotConflictModel(input(over), reading);

describe("lot conflict model", () => {
  test("a lot tells its names, its base, the principal's state and what moved between them", () => {
    const held = snapshot({ name: "Release 2", members: ["a", "b", "d"], waves: [["a", "b"], ["d"]] });
    expect(modelOf({ current: [current(held)] }).lots).toEqual([
      {
        lot_id: LOT,
        short_id: "11111111",
        name: "Release 2",
        base: known(),
        principal: held,
        upstream_rev: 7,
        purged: null,
        since_base: {
          name: { from: "Release", to: "Release 2" },
          color: null,
          closed_at: null,
          joined: ["d"],
          left: ["c"],
          waves_changed: true
        }
      }
    ]);
  });

  test.each([
    ["members reordered inside a wave and an empty wave", [["b", "a"], [], ["c"]], false],
    ["a card taken to another wave", [["a"], ["b", "c"]], true],
    ["waves swapped", [["c"], ["a", "b"]], true]
  ])("a plan with %s is judged by its waves in order", (_name, waves, moved) => {
    const change = modelOf({ current: [current(snapshot({ waves }))] }).lots[0]!.since_base;
    expect(change).toMatchObject({ waves_changed: moved, joined: [], left: [] });
  });

  const uncompared: [string, "new" | "unknown", Partial<LotConflictInput>][] = [
    ["a base told unknown", "unknown", { bases: [{ lot_id: LOT, base: null }] }],
    ["a base left out", "unknown", { bases: [] }],
    ["a lot the principal holds no row of", "unknown", { current: [current(null)] }],
    ["a new lot", "new", { bases: [{ lot_id: LOT, base: { kind: "new" } }] }]
  ];
  test.each(uncompared)("%s compares as %s", (_name, change, over) => {
    expect(modelOf(over).lots[0]!.since_base).toBe(change);
  });

  test("a lot is named by the principal, else its base, else the branch that makes it", () => {
    const bases = [{ lot_id: LOT, base: known({ name: "From base" }) }];
    const branches = [mutation(snapshot({ name: "From branch" }))];
    const named = (over: Partial<LotConflictInput>) => modelOf({ current: [current(null)], ...over }).lots[0]!.name;
    expect(modelOf({ bases, branches }).lots[0]!.name).toBe("Release");
    expect(named({ bases, branches })).toBe("From base");
    expect(named({ bases: [{ lot_id: LOT, base: { kind: "new" } }], branches })).toBe("From branch");
    expect(named({ bases: [], branches: [] })).toBeNull();
  });

  test("a branch is compared with the base it wrote over and keeps its origin", () => {
    const own = known({ name: "Branch base" });
    const branch = mutation(snapshot({ name: "Renamed" }), { lots: [{ lot_id: LOT, base: own, proposed: snapshot({ name: "Renamed" }) }] });
    const copy: LotConflictBranch = { kind: "fact", fingerprint: "f1", origin_broker_id: null };
    const model = modelOf({ branches: [branch, copy] });
    expect(model.branches[0]).toMatchObject({
      replica_id: REPLICA,
      mutation_id: "mutation-0001",
      lots: [{ change: { name: { from: "Branch base", to: "Renamed" } } }]
    });
    expect(model.branches[1]).toEqual(copy);
  });

  test.each([
    ["no base", { base: null, proposed: snapshot() }],
    ["no proposal", { base: known(), proposed: null }]
  ])("a branch lot with %s compares as unknown", (_what, sides) => {
    const [branch] = modelOf({ branches: [mutation(snapshot(), { lots: [{ lot_id: LOT, ...sides }] })] }).branches;
    expect(branch).toMatchObject({ lots: [{ change: "unknown" }] });
  });

  test("effects are grouped by lot and keep every execution and every send", () => {
    const twice = execution({ sends_total: 2, sends: [send(), send()] });
    const model = modelOf({}, effects([twice, numbered(2, { lot_id: OTHER }), numbered(3)]));
    if (model.effects.kind !== "read") throw new Error(model.effects.kind);
    expect(model.effects.lots.map((lot) => [lot.lot_id, lot.executions.map((one) => one.execution_ref)])).toEqual([
      [LOT, ["execution-1", "execution-3"]],
      [OTHER, ["execution-2"]]
    ]);
    expect(model.effects.lots[0]!.executions[0]!.sends).toHaveLength(2);
    expect(model.effects).toMatchObject({ facts_seq: 12, truncated: false });
  });

  test.each([
    ["executions", effects(Array.from({ length: 32 }, (_, i) => numbered(i)), { executions_total: 33 })],
    ["the sends of one execution", effects([execution(), numbered(2, { sends_total: 4, sends: [] })])]
  ])("a cut of %s is said", (_name, reading) => {
    expect(modelOf({}, reading).effects).toMatchObject({ truncated: true });
  });
});

describe("lot conflict choices", () => {
  test("a conflict read whole lets the operator keep or adopt each branch", () => {
    expect(lotConflictChoices(modelOf({ branches: [mutation(), mutation()] }))).toEqual({
      keep_refused: null,
      adopt: [
        { branch: 0, refused: [], color_kept: [], closure: [], stranded: [], transfers: [] },
        { branch: 1, refused: [], color_kept: [], closure: [], stranded: [], transfers: [] }
      ]
    });
  });

  const refusals: [string, Partial<LotConflictInput>, LotEffectsReading][] = [
    ["fact_conflict", { conflict_id: "fact:f-1" }, effects()],
    ["effects_unsupported", {}, { kind: "unsupported" }],
    ["effects_unreadable", {}, { kind: "unreadable" }],
    ["effects_omitted", {}, { kind: "omitted" }],
    ["effects_truncated", {}, effects([execution({ sends_total: 2 })])],
    ["effects_unreadable_entries", {}, effects(undefined, { unreadable: 1 })],
    ["unreadable_entries", { unreadable: 1 }, effects()]
  ];
  test.each(refusals)("%s refuses to adopt and leaves keeping open", (reason, over, reading) => {
    const choices = lotConflictChoices(modelOf(over, reading));
    expect(choices.keep_refused).toBeNull();
    expect(choices.adopt[0]!.refused).toEqual([reason as never]);
  });

  test("an unreadable detail with no branch left still lets the operator keep", () => {
    expect(lotConflictChoices(modelOf({ branches: [], unreadable: 1 }))).toEqual({ keep_refused: null, adopt: [] });
  });

  test.each(["merged", "resolved"] as const)("a conflict %s refuses every choice", (state) => {
    const choices = lotConflictChoices(modelOf({ state }));
    expect(choices.keep_refused).toBe("conflict_not_open");
    expect(choices.adopt[0]!.refused).toEqual(["conflict_not_open"]);
  });

  test("every reason that applies is told, and a branch not replayed is refused alone", () => {
    const broken = mutation(null, { proposal: "invalid" });
    const unknown = mutation(null, { proposal: "unknown_base" });
    const choices = lotConflictChoices(modelOf({ branches: [broken, mutation(), unknown], unreadable: 1 }, { kind: "unreadable" }));
    expect(choices.adopt.map((one) => one.refused)).toEqual([
      ["effects_unreadable", "unreadable_entries", "branch_not_replayable"],
      ["effects_unreadable", "unreadable_entries"],
      ["effects_unreadable", "unreadable_entries", "branch_not_replayable"]
    ]);
  });

  const closed = "2026-12-01T10:00:00.000Z";
  const shut = snapshot({ color: null, closed_at: closed });
  test.each([
    ["another colour on an open lot", current(), snapshot({ color: 5 }), [LOT], [], [], []],
    ["a branch that closes an open lot", current(), shut, [], [LOT], [], []],
    ["a principal that closed the lot", current(shut), snapshot(), [], [LOT], [LOT], [LOT]],
    ["a principal that purged the lot", current(null, { closed_at: closed }), snapshot(), [], [LOT], [LOT], [LOT]],
    ["a purged lot the branch closed too", current(null, { closed_at: closed }), shut, [], [], [], [LOT]],
    ["a lot closed on both sides", current(shut), snapshot({ color: 5, closed_at: closed }), [], [], [], []],
    ["a lot the principal holds no row of", current(null), snapshot({ color: 5 }), [], [], [], []]
  ])("%s is told without refusing the branch", (_name, held, proposed, color_kept, closure, stranded, transfers) => {
    const [choice] = lotConflictChoices(modelOf({ current: [held], branches: [mutation(proposed)] })).adopt;
    expect(choice).toEqual({ branch: 0, refused: [], color_kept, closure, stranded, transfers });
  });
});

describe("what a composition changes", () => {
  test("a card leaving a lot is released only when no lot written or restored takes it", () => {
    const write = (before: LotConflictSnapshot | null, members: string[]) => ({ before, after: snapshot({ members }) });
    const writes = [write(snapshot({ members: ["a", "b", "c", "d"] }), ["a"]), write(null, ["b"])];
    expect(releasedCards(writes, [{ members: ["c"] }])).toEqual(["d"]);
  });

  test("the difference of a write is read from what the lot was, a lot made by it being new", () => {
    expect(lotSnapshotChange(null, snapshot())).toBe("new");
    expect(lotSnapshotChange(snapshot(), snapshot({ name: "Next", members: ["a", "c"] }))).toMatchObject({
      name: { from: "Release", to: "Next" },
      left: ["b"],
      joined: []
    });
  });
});
