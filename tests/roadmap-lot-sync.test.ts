import { describe, expect, test } from "bun:test";
import type { RoadmapLot } from "../shared/roadmap-lot.ts";
import {
  adoptAck,
  adoptPull,
  canonicalLotFact,
  compareLot,
  freezeBase,
  judgeFact,
  linkedLots,
  lotKey,
  relateStarts,
  samePlan,
  unionLots,
  type LotBase,
  type LotFact,
  type LotSnapshot,
  type LotStartFact,
  type LotSyncState,
  type StartFrontier,
} from "../shared/roadmap-lot-sync.ts";

const PROJECT = "github.com/test/lot-sync";

const lot = (id: string, over: Partial<RoadmapLot> = {}): RoadmapLot => ({
  id,
  project_key: PROJECT,
  name: "same name",
  created_by: "deck",
  created_at: "2026-01-01T00:00:00.000Z",
  closed_at: null,
  color: 0,
  ...over,
});

const snap = (over: Partial<LotSnapshot> = {}): LotSnapshot => ({
  name: "lot",
  color: 1,
  closed_at: null,
  created_by: "deck",
  created_at: "2026-01-01T00:00:00.000Z",
  members: ["x", "y"],
  waves: [["x"], ["y"]],
  execution_refs: [],
  ...over,
});

const closed = (over: Partial<LotSnapshot> = {}) => snap({ closed_at: "2026-02-01T00:00:00.000Z", color: null, ...over });

const known = (snapshot: LotSnapshot, upstream_rev = 1): LotBase => ({ kind: "known", upstream_rev, snapshot });

describe("lot identity", () => {
  test("two lots of one name stay two lots, and one id in two projects is two lots", () => {
    const other = lot("one", { project_key: `${PROJECT}-other` });
    const union = unionLots([lot("one")], [lot("two"), other]);

    expect(union.lots).toEqual([lot("one"), lot("two"), other]);
    expect(union.identity_conflicts).toEqual([]);
  });

  test("one id met again is one lot, listed as a conflict when its creation differs", () => {
    const renamed = unionLots([lot("one")], [lot("one", { name: "renamed" })]);
    const reborn = unionLots([lot("one")], [lot("one", { created_at: "2026-01-02T00:00:00.000Z" })]);

    expect([renamed.lots, renamed.identity_conflicts]).toEqual([[lot("one")], []]);
    expect(reborn.lots).toEqual([lot("one")]);
    expect(reborn.identity_conflicts).toEqual([{ project_key: PROJECT, lot_id: "one" }]);
  });

  test("the default lot is no named lot reference", () => {
    expect(() => lotKey({ project_key: PROJECT, lot_id: "default" })).toThrow(RangeError);
  });
});

const base = { origin_broker_id: "broker-a", project_key: PROJECT, lot_id: "one", parents: [], payload: {} };

const start = (
  id: string,
  execution_ref: string,
  frontier: Partial<StartFrontier> = {},
  parents: string[] = [],
  epoch = 1
): LotStartFact => ({
  ...base,
  fact_id: id,
  execution_ref,
  parents,
  payload: { epoch },
  kind: "start",
  frontier: { seen_facts: [], accepted_closed_predecessors: [], ...frontier },
});

const closure = (id: string, execution_ref: string, parents: string[] = []): LotFact => ({
  ...base,
  fact_id: id,
  execution_ref,
  parents,
  kind: "close",
});

const held = (...facts: LotFact[]) => new Map(facts.map((fact) => [fact.fact_id, fact]));

describe("fact identity", () => {
  const identity = { ...base, fact_id: "f", execution_ref: "run", parents: ["p1", "p2"] };
  const payload = { operator_id: "operator", operation_id: "operation", card_id: "x" };
  const fact: LotFact = { ...identity, kind: "send", payload };
  const sent = (card_id: string) => ({ origin_broker_id: "broker-a", operator_id: "operator", operation_id: "operation", card_id });
  const settle = (...cards: string[]): LotFact => ({ ...identity, kind: "settle", payload: { sends: cards.map(sent) } });

  test("the canonical text ignores key order, parent order and the order of settled sends", () => {
    const shuffled: LotFact = {
      payload: { card_id: "x", operation_id: "operation", operator_id: "operator" },
      kind: "send",
      parents: ["p2", "p1"],
      execution_ref: "run",
      fact_id: "f",
      lot_id: "one",
      project_key: PROJECT,
      origin_broker_id: "broker-a",
    };

    expect(canonicalLotFact(shuffled)).toBe(canonicalLotFact(fact));
    expect(canonicalLotFact(settle("y", "x"))).toBe(canonicalLotFact(settle("x", "y")));
  });

  test("a change of parents, origin, kind, payload or frontier is another content under the same id", () => {
    const text = canonicalLotFact(fact);
    const others: LotFact[] = [
      { ...fact, parents: ["p1"] },
      { ...fact, origin_broker_id: "broker-b" },
      { ...identity, kind: "claim", payload: {} },
      { ...identity, kind: "send", payload: { ...payload, card_id: "y" } },
    ];
    for (const other of others) expect(judgeFact(text, canonicalLotFact(other)), JSON.stringify(other)).toBe("diverged");
    expect(judgeFact(canonicalLotFact(settle("x")), canonicalLotFact(settle("x", "y")))).toBe("diverged");
    const seen = canonicalLotFact(start("s", "run", { seen_facts: ["c"] }));
    const accepted = canonicalLotFact(start("s", "run", { accepted_closed_predecessors: ["c"] }));
    expect(judgeFact(seen, accepted)).toBe("diverged");
    expect(judgeFact(canonicalLotFact(start("s", "run")), canonicalLotFact(start("s", "run", {}, [], 2)))).toBe("diverged");
  });

  const opened = start("s", "run");
  const wire = (value: unknown) => value as LotFact;

  test.each<[string, unknown]>([
    ["a run reference in a payload", { ...fact, payload: { ...payload, run_ref: "dummy" } }],
    ["a PID in a payload", { ...fact, payload: { ...payload, pid: 123 } }],
    ["a mandate in a closure", { ...identity, kind: "close", payload: { mandate: "live" } }],
    ["a payload key of another kind", { ...identity, kind: "claim", payload: { card_id: "x" } }],
    ["a key beside the fact's own", { ...fact, instance_token: "dummy" }],
    ["a frontier on a fact that is no start", { ...fact, frontier: opened.frontier }],
    ["a key in a frontier", { ...opened, frontier: { ...opened.frontier, run_ref: "dummy" } }],
    ["a key in a settled send", { ...settle(), payload: { sends: [{ ...sent("x"), run_ref: "dummy" }] } }],
    ["an unknown kind", { ...identity, kind: "grant", payload: {} }],
    ["an epoch that is NaN", { ...opened, payload: { epoch: Number.NaN } }],
    ["an epoch that is Infinity", { ...opened, payload: { epoch: Number.POSITIVE_INFINITY } }],
    ["a card id that is a number", { ...fact, payload: { ...payload, card_id: Number.NaN } }],
    ["a parent that is no string", { ...fact, parents: [Number.NaN] }],
    ["a listed key left out", { ...fact, payload: { operator_id: "operator", operation_id: "operation" } }],
  ])("%s refuses the fact", (_, refused) => {
    expect(() => canonicalLotFact(wire(refused))).toThrow(TypeError);
  });

  test("an unheld fact is new and the same content is a replay", () => {
    expect([judgeFact(null, "a"), judgeFact("a", "a")]).toEqual(["new", "replay"]);
  });
});

describe("causality of starts", () => {
  const a = start("start-a", "run-a", {}, [], 2);
  const closedA = closure("close-a", "run-a", ["start-a"]);

  test("a start that recognises a closure succeeds it, through a chain, whatever its epoch or origin", () => {
    const b = start("start-b", "run-b", { accepted_closed_predecessors: ["close-a"] });
    const closedB = closure("close-b", "run-b", ["start-b"]);
    const c = start("start-c", "run-c", { accepted_closed_predecessors: ["close-b"] });
    const facts = held(a, closedA, b, closedB, c);

    expect([relateStarts(b, a, facts), relateStarts(a, b, facts), relateStarts(c, a, facts)]).toEqual([
      "a_after_b",
      "b_after_a",
      "a_after_b",
    ]);
  });

  test("starts that know nothing of each other are concurrent, as is one that saw a start or an unrecognised closure", () => {
    const blind = start("start-b", "run-b");
    const sawStart = start("start-c", "run-c", { seen_facts: ["start-a"] });
    const sawClosure = start("start-d", "run-d", { seen_facts: ["close-a"] });
    const tookStart = start("start-e", "run-e", { accepted_closed_predecessors: ["start-a"] });
    const facts = held(a, closedA, blind, sawStart, sawClosure, tookStart);

    for (const other of [blind, sawStart, sawClosure, tookStart]) {
      expect(relateStarts(other, a, facts), other.fact_id).toBe("concurrent");
    }
  });

  test("one execution is itself", () => {
    expect(relateStarts(a, start("start-a-again", "run-a"), held(a))).toBe("same");
  });

  test("nothing is concluded while a fact a start rests on is missing", () => {
    const b = start("start-b", "run-b", { accepted_closed_predecessors: ["close-a"] });
    const cases: Array<[string, LotStartFact, LotFact[]]> = [
      ["a parent", start("start-b", "run-b", {}, ["gone"]), [a]],
      ["a seen fact", start("start-b", "run-b", { seen_facts: ["gone"] }), [a]],
      ["the accepted closure", b, [a]],
      ["the closure's parent", b, [closedA]],
      ["the closed execution's start", b, [closure("close-a", "run-a")]],
    ];
    for (const [missing, later, facts] of cases) {
      expect(relateStarts(later, a, held(...facts, later)), missing).toBe("awaiting_parents");
      expect(relateStarts(a, later, held(...facts, later)), `${missing}, reversed`).toBe("awaiting_parents");
    }
  });
});

describe("frozen base", () => {
  const clean: LotSyncState = { ref: { project_key: PROJECT, lot_id: "one" }, base: null, local: null, remote: null };
  const first = freezeBase(clean, known(snap()), snap({ name: "first" }));
  const theirs = { upstream_rev: 4, snapshot: snap({ name: "theirs" }) };

  test("a pull adopts the upstream on a clean lot and is set aside on a dirty one", () => {
    expect(adoptPull(clean, theirs)).toEqual({ ...clean, base: { kind: "known", ...theirs } });
    expect(adoptPull(first, theirs)).toEqual({ ...first, remote: theirs });
  });

  test("the first gesture alone freezes the base, through later gestures and pulls", () => {
    const pulled = adoptPull(first, theirs);
    const second = freezeBase(pulled, known(snap({ name: "theirs" }), 4), snap({ name: "second" }));

    expect([second.base, second.local?.name, second.remote]).toEqual([known(snap()), "second", theirs]);
  });

  test("an unknown base stays unknown through a later gesture", () => {
    const unknown = freezeBase(clean, null, snap({ name: "first" }));

    expect(freezeBase(unknown, known(snap()), snap({ name: "second" })).base).toBeNull();
  });

  test("an acknowledgement keeps the gestures made since, and a newer upstream state set aside", () => {
    const accepted = { upstream_rev: 3, snapshot: snap({ name: "first" }) };
    const pending = snap({ name: "typed during the call" });

    expect(adoptAck(first, accepted, pending)).toEqual({ ...clean, base: { kind: "known", ...accepted }, local: pending });
    expect(adoptAck(adoptPull(first, theirs), accepted, pending)).toEqual({
      ...clean,
      base: { kind: "known", ...accepted },
      local: pending,
      remote: theirs,
    });
    expect(adoptAck(adoptPull(first, theirs), accepted, null)).toEqual({ ...clean, base: { kind: "known", ...theirs } });
    expect(adoptAck(adoptPull(first, { ...theirs, upstream_rev: 3 }), accepted, pending).remote).toBeNull();
  });
});

describe("lot comparison", () => {
  const renamed = snap({ name: "renamed" });

  test("one changed side applies and identical results converge, ranks within a wave aside", () => {
    const together = snap({ waves: [["x", "y"]] });

    expect([
      compareLot(known(snap()), renamed, snap()).outcome,
      compareLot(known(snap()), snap(), renamed).outcome,
      compareLot(known(snap()), renamed, renamed).outcome,
      compareLot(known(snap()), together, snap({ waves: [["y", "x"], []], members: ["y", "x"] })).outcome,
      compareLot(known(snap()), closed(), closed({ closed_at: "2026-03-01T00:00:00.000Z" })).outcome,
      compareLot(known(snap()), closed(), snap()).outcome,
    ]).toEqual(["local", "remote", "same", "same", "same", "local"]);
    expect(samePlan([["x"], ["y"]], [["y"], ["x"]])).toBe(false);
  });

  const name = { name: "renamed" };
  const color = { color: 3 };
  const order = { waves: [["y"], ["x"]] };
  const members = { members: ["x", "y", "z"] };

  test.each([
    ["name and colour", name, color],
    ["name and order", name, order],
    ["name and members", name, members],
    ["colour and order", color, order],
    ["colour and members", color, members],
    ["name with colour, and order", { ...name, ...color }, order],
  ])("changes of %s on two sides merge", (_, mine, theirs) => {
    const merged = { outcome: "merged" as const, merged: snap({ ...mine, ...theirs }) };

    expect(compareLot(known(snap()), snap(mine), snap(theirs))).toEqual(merged);
    expect(compareLot(known(snap()), snap(theirs), snap(mine))).toEqual(merged);
  });

  test("a merge keeps the executions of both sides", () => {
    const result = compareLot(
      known(snap()),
      snap({ ...name, execution_refs: ["run-b"] }),
      snap({ ...color, execution_refs: ["run-a"] })
    );

    expect(result).toEqual({ outcome: "merged", merged: snap({ ...name, ...color, execution_refs: ["run-a", "run-b"] }) });
  });

  const ran = (...execution_refs: string[]) => snap({ execution_refs });
  const bases: Array<[string, LotBase | null]> = [["known", known(snap())], ["new", { kind: "new" }], ["unknown", null]];

  test.each(bases)("over a %s base, the side holding every execution is named", (_, from) => {
    expect([
      compareLot(from, ran("run-a"), snap()),
      compareLot(from, snap(), ran("run-a")),
      compareLot(from, ran("run-a", "run-b"), ran("run-b")),
      compareLot(from, ran("run-a", "run-b"), ran("run-b", "run-a")),
    ]).toEqual([{ outcome: "local" }, { outcome: "remote" }, { outcome: "local" }, { outcome: "same" }]);
  });

  test.each(bases)("over a %s base, an execution on each side is merged, never the same lot", (_, from) => {
    expect(compareLot(from, ran("run-local"), ran("run-remote"))).toEqual({
      outcome: "merged",
      merged: ran("run-local", "run-remote"),
    });
  });

  test("a side holding the other's change but not its execution is a merge", () => {
    expect(compareLot(known(snap()), snap(name), ran("run-a"))).toEqual({
      outcome: "merged",
      merged: snap({ ...name, execution_refs: ["run-a"] }),
    });
    expect(compareLot(known(ran("run-a")), closed(), ran("run-a"))).toEqual({
      outcome: "merged",
      merged: closed({ execution_refs: ["run-a"] }),
    });
  });

  test("a field both sides give the same value converges beside the field one side changed", () => {
    expect(compareLot(known(snap()), snap({ ...name, ...color }), snap(name))).toEqual({ outcome: "local" });
    expect(compareLot(known(snap()), snap(name), snap({ ...name, ...order }))).toEqual({ outcome: "remote" });
  });

  test.each([
    ["name", name, { name: "other" }, ["name"]],
    ["colour", color, { color: 4 }, ["color"]],
    ["order", order, { waves: [["x", "y"]] }, ["waves"]],
    ["membership", members, { members: ["x"], waves: [["x"]] }, ["membership", "waves"]],
    ["membership on one side and order on the other", members, order, ["membership", "waves"]],
    ["name, the colour of one side merging", { ...name, ...color }, { name: "other" }, ["name"]],
  ])("two different changes of %s conflict and name it alone", (_, mine, theirs, reasons) => {
    for (const [local, remote] of [[mine, theirs], [theirs, mine]] as const) {
      expect(compareLot(known(snap()), snap(local), snap(remote)) as unknown).toEqual({ outcome: "conflict", reasons });
    }
  });

  test.each([
    ["a rename", name],
    ["a new colour", color],
    ["a reorder", order],
    ["a new member", members],
  ])("a closure facing %s conflicts", (_, change) => {
    for (const [local, remote] of [[closed(), snap(change)], [snap(change), closed()]] as const) {
      expect(compareLot(known(snap()), local, remote)).toMatchObject({
        outcome: "conflict",
        reasons: expect.arrayContaining(["closure"]),
      });
    }
  });

  test("two closed sides with disjoint changes merge into one closed lot", () => {
    const mine = closed(name);
    const theirs = closed({ ...members, closed_at: "2026-03-01T00:00:00.000Z" });

    expect(compareLot(known(snap()), mine, theirs)).toEqual({
      outcome: "merged",
      merged: closed({ ...name, ...members, closed_at: "2026-03-01T00:00:00.000Z" }),
    });
  });

  test("a closed lot never reopens", () => {
    for (const [local, remote] of [[snap(), closed()], [closed(), snap()], [snap(), snap()]] as const) {
      expect(compareLot(known(closed()), local, remote)).toEqual({ outcome: "conflict", reasons: ["closure"] });
    }
  });

  test("a closure against new work conflicts even when the other side changed nothing else", () => {
    const working = snap({ execution_refs: ["run-b"] });

    for (const [mine, theirs] of [[closed(), working], [working, closed()]] as const) {
      expect(compareLot(known(snap()), mine, theirs)).toEqual({
        outcome: "conflict",
        reasons: ["closed_vs_work", "color", "closure"],
      });
    }
    expect(compareLot(known(working), closed({ execution_refs: ["run-b"] }), working).outcome).toBe("local");
  });

  test("an unknown base is never read as an empty or unchanged one", () => {
    expect(compareLot(null, renamed, snap())).toEqual({ outcome: "conflict", reasons: ["unknown_base", "name"] });
    expect(compareLot(null, renamed, null)).toEqual({ outcome: "conflict", reasons: ["unknown_base"] });
    expect(compareLot(null, renamed, renamed).outcome).toBe("same");
  });

  test("a new lot goes up, a known one gone upstream conflicts, one id with two creations conflicts", () => {
    const reborn = snap({ created_at: "2026-01-02T00:00:00.000Z" });

    expect(compareLot({ kind: "new" }, renamed, null).outcome).toBe("local");
    expect(compareLot({ kind: "new" }, renamed, snap())).toEqual({ outcome: "conflict", reasons: ["identity", "name"] });
    expect(compareLot(known(snap()), snap(), null)).toEqual({ outcome: "conflict", reasons: ["remote_absent"] });
    expect(compareLot(known(snap()), snap(), reborn)).toEqual({ outcome: "conflict", reasons: ["identity"] });
  });
});

describe("linked lots", () => {
  test("a transfer ties its two lots, and a later one the third, in any order, leaving the others", () => {
    const mutations = [{ lot_ids: ["b", "c"] }, { lot_ids: ["a", "b"] }, { lot_ids: ["d"] }, { lot_ids: ["e", "f"] }];

    expect(linkedLots(mutations, ["a"])).toEqual(["a", "b", "c"]);
    expect(linkedLots(mutations, ["d"])).toEqual(["d"]);
  });
});
