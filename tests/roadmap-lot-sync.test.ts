import { describe, expect, test } from "bun:test";
import type { RoadmapLot } from "../shared/roadmap-lot.ts";
import type { RoadmapLotConflictSummary } from "../shared/types.ts";
import { QUEUE_DELTA_MAX_IDS, lotQueueDeltaLots, type QueueDeltaOp } from "../shared/roadmap-queue-delta.ts";
import {
  adoptAck,
  adoptPull,
  canonicalAutonomousDelta,
  canonicalLotFact,
  canonicalLotResolution,
  compareLot,
  defaultQueueDelta,
  freezeBase,
  lotGestureDelta,
  mergeLotDeltas,
  wireDeltaLots,
  type LotGestureLot,
  judgeFact,
  judgeTombstone,
  linkedLots,
  lotKey,
  lotSendDelayPasses,
  parseAutonomousDelta,
  planApply,
  proposeLots,
  LOT_CONFLICT_LOTS_MAX,
  LOT_CONFLICT_PAGE,
  LOT_CONFLICT_PAGE_BYTES,
  LOT_FACT_PAGE,
  LOT_READING_ITEMS_MAX,
  LOT_STATE_PAGE,
  LOT_LIST_PAGE,
  LOT_READING_LOTS_MAX,
  LOT_READING_PAGES_MAX,
  LOT_READING_REVS_MAX,
  LOT_REVS_PAGE,
  LOT_TOMBSTONE_PAGE,
  mergeLotQueueRevs,
  readLotMutationReceipt,
  readLotPullPage,
  rebaseLotDeltas,
  relateStarts,
  readWireLotFact,
  settleFactFromRow,
  lotFactHeads,
  lotStartFrontier,
  concurrentLotBranches,
  lotPlanText,
  LOT_FRONTIER_MAX,
  samePlan,
  takeLotPage,
  unionLots,
  validateResolution,
  foldLotEffects,
  readLotEffects,
  LOT_CONFLICT_CARD_PLACES_MAX,
  readLotCardPlacesPart,
  readLotDefaultQueuePart,
  readLotEffectsPart,
  type HeldLotFact,
  type AutonomousDelta,
  type LotResolutionHeld,
  type LotResolutionState,
  type LotBase,
  type LotFact,
  type LotPlanCard,
  type LotPullCursors,
  type LotReading,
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
      { ...identity, kind: "claim", payload: sent("x") },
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

  test("a start without a date keeps its text, and a date is read as toISOString writes it, whatever the clock says", () => {
    const ahead: LotStartFact = { ...opened, payload: { epoch: 1, started_at: "2999-01-01T00:00:00.000Z" } };

    expect(canonicalLotFact(opened).endsWith('"payload":{"epoch":1}}')).toBe(true);
    expect(canonicalLotFact(ahead).endsWith('"payload":{"epoch":1,"started_at":"2999-01-01T00:00:00.000Z"}}')).toBe(true);
    expect(judgeFact(canonicalLotFact(opened), canonicalLotFact(ahead))).toBe("diverged");
  });

  test.each<[string, unknown]>([
    ["a run reference in a payload", { ...fact, payload: { ...payload, run_ref: "dummy" } }],
    ["a PID in a payload", { ...fact, payload: { ...payload, pid: 123 } }],
    ["a mandate in a closure", { ...identity, kind: "close", payload: { mandate: "live" } }],
    ["a payload key of another kind", { ...identity, kind: "interrupt", payload: { reason: "run-ended", card_id: "x" } }],
    ["a claim naming no card", { ...identity, kind: "claim", payload: { origin_broker_id: "broker-a", operator_id: "operator", operation_id: "operation" } }],
    ["a claim with an empty payload", { ...identity, kind: "claim", payload: {} }],
    ["an interruption giving no reason", { ...identity, kind: "interrupt", payload: {} }],
    ["an interruption for an unlisted reason", { ...identity, kind: "interrupt", payload: { reason: "operator-asked" } }],
    ["an interruption whose reason is a prototype name", { ...identity, kind: "interrupt", payload: { reason: "toString" } }],
    ["a reason on a closure", { ...identity, kind: "close", payload: { reason: "run-ended" } }],
    ["a key beside the fact's own", { ...fact, instance_token: "dummy" }],
    ["a frontier on a fact that is no start", { ...fact, frontier: opened.frontier }],
    ["a key in a frontier", { ...opened, frontier: { ...opened.frontier, run_ref: "dummy" } }],
    ["a key in a settled send", { ...settle(), payload: { sends: [{ ...sent("x"), run_ref: "dummy" }] } }],
    ["an unknown kind", { ...identity, kind: "grant", payload: {} }],
    ["an epoch that is NaN", { ...opened, payload: { epoch: Number.NaN } }],
    ["an epoch that is Infinity", { ...opened, payload: { epoch: Number.POSITIVE_INFINITY } }],
    ["a card id that is a number", { ...fact, payload: { ...payload, card_id: Number.NaN } }],
    ["a parent that is no string", { ...fact, parents: [Number.NaN] }],
    ["a start date that is null", { ...opened, payload: { epoch: 1, started_at: null } }],
    ["a start date that is a number", { ...opened, payload: { epoch: 1, started_at: 1 } }],
    ["a start date without milliseconds", { ...opened, payload: { epoch: 1, started_at: "2026-12-04T10:00:00Z" } }],
    ["a start date its month lacks", { ...opened, payload: { epoch: 1, started_at: "2026-02-30T00:00:00.000Z" } }],
    ["another key beside a start date", { ...opened, payload: { epoch: 1, started_at: "2026-12-04T10:00:00.000Z", pid: 1 } }],
    ["a listed key left out", { ...fact, payload: { operator_id: "operator", operation_id: "operation" } }],
  ])("%s refuses the fact", (_, refused) => {
    expect(() => canonicalLotFact(wire(refused))).toThrow(TypeError);
  });

  test("an unheld fact is new and the same content is a replay", () => {
    expect([judgeFact(null, "a"), judgeFact("a", "a")]).toEqual(["new", "replay"]);
  });

  test("a claim names the whole key of the send it takes, and an interruption each of its three reasons", () => {
    const claim = (card_id: string): LotFact => ({ ...identity, kind: "claim", payload: sent(card_id) });
    const interrupted = (["run-ended", "controller-gone", "controller-silent"] as const).map(
      (reason) => (JSON.parse(canonicalLotFact({ ...identity, kind: "interrupt", payload: { reason } })) as LotFact).payload
    );

    expect((JSON.parse(canonicalLotFact(claim("x"))) as LotFact).payload).toEqual(sent("x"));
    expect(judgeFact(canonicalLotFact(claim("x")), canonicalLotFact(claim("y")))).toBe("diverged");
    expect(interrupted).toEqual([{ reason: "run-ended" }, { reason: "controller-gone" }, { reason: "controller-silent" }]);
  });

  test("one card sent under two keys stays two settled sends", () => {
    const twice: LotFact = { ...identity, kind: "settle", payload: { sends: [sent("x"), { ...sent("x"), operation_id: "again" }] } };

    expect((JSON.parse(canonicalLotFact(twice)) as { payload: { sends: unknown[] } }).payload.sends).toHaveLength(2);
    expect(judgeFact(canonicalLotFact(settle("x")), canonicalLotFact(twice))).toBe("diverged");
  });

  test("a waiting settlement becomes the fact of its one send, under the broker that writes it, other columns left behind", () => {
    const row = {
      project_key: PROJECT,
      lot_id: "one",
      execution_ref: "run",
      operator_id: "operator",
      operation_id: "operation",
      card_id: "x",
      run_ref: "dummy",
      instance_token: "dummy",
    };
    const written = settleFactFromRow(row, { fact_id: "settled", origin_broker_id: "broker-here", parents: ["sent"] });

    expect(written).toEqual({
      fact_id: "settled",
      origin_broker_id: "broker-here",
      project_key: PROJECT,
      lot_id: "one",
      execution_ref: "run",
      kind: "settle",
      parents: ["sent"],
      payload: { sends: [{ origin_broker_id: "broker-here", operator_id: "operator", operation_id: "operation", card_id: "x" }] },
    });
    expect(readWireLotFact(written).fact).toEqual(written);
  });
});

describe("heads and branches of a lot's facts", () => {
  const send = (id: string, execution_ref: string, parents: string[]): LotFact => ({
    ...base,
    fact_id: id,
    execution_ref,
    parents,
    kind: "send",
    payload: { operator_id: "operator", operation_id: id, card_id: "x" },
  });
  const a = start("start-a", "run-a");
  const closedA = closure("close-a", "run-a", ["start-a"]);
  const b = start("start-b", "run-b", { seen_facts: ["close-a"], accepted_closed_predecessors: ["close-a"] }, ["close-a"]);
  const closedB = closure("close-b", "run-b", ["start-b"]);
  const blind = start("start-c", "run-c");

  test("the heads are the facts no other one cites, as parent, as seen or as accepted", () => {
    const cites = (frontier: Partial<StartFrontier>) => start("later", "run-later", frontier);

    expect(lotFactHeads([a, send("sent", "run-a", ["start-a"]), blind])).toEqual({ ok: true, ids: ["sent", "start-c"] });
    expect(lotFactHeads([closedA, a])).toEqual({ ok: true, ids: ["close-a"] });
    expect(lotFactHeads([a, cites({ seen_facts: ["start-a"] })])).toEqual({ ok: true, ids: ["later"] });
    expect(lotFactHeads([closedA, cites({ accepted_closed_predecessors: ["close-a"] })])).toEqual({ ok: true, ids: ["later"] });
  });

  test("a start cites the heads as parents and seen, and takes as predecessor only what it is told to", () => {
    const facts = held(a, closedA, blind);
    const unaccepting = lotStartFrontier(facts, []);
    const accepting = lotStartFrontier(facts, ["close-a"]);

    expect(unaccepting).toEqual({
      ok: true,
      parents: ["close-a", "start-c"],
      frontier: { seen_facts: ["close-a", "start-c"], accepted_closed_predecessors: [] },
    });
    expect(accepting).toMatchObject({ frontier: { accepted_closed_predecessors: ["close-a"] } });
    if (!unaccepting.ok) throw new Error("the frontier is within its bound");
    const next = start("next", "run-next", unaccepting.frontier, unaccepting.parents);
    expect(relateStarts(next, a, held(a, closedA, blind, next))).toBe("concurrent");
  });

  test("a closure another accepted one already follows is not cited again, two parallel ones both are", () => {
    const closedBlind = closure("close-c", "run-c", ["start-c"]);
    const facts = held(a, closedA, b, closedB, blind, closedBlind);

    expect(lotStartFrontier(facts, ["close-a", "close-b"])).toMatchObject({
      frontier: { accepted_closed_predecessors: ["close-b"] },
    });
    expect(lotStartFrontier(facts, ["close-c", "close-b"])).toMatchObject({
      frontier: { accepted_closed_predecessors: ["close-b", "close-c"] },
    });
  });

  test("only a held closure is taken as a predecessor", () => {
    for (const named of ["start-a", "gone"]) {
      expect(() => lotStartFrontier(held(a, closedA), [named]), named).toThrow(TypeError);
    }
  });

  test("a start at the widest frontier travels with the longest identifiers, and one head more is refused, never cut", () => {
    const long = (prefix: string, n: number) => `${prefix}${n}`.padEnd(64, "x");
    const wide = (count: number) => {
      const facts: LotFact[] = [];
      for (let n = 0; n < count; n++) {
        facts.push(start(long("s", n), long("r", n)), closure(long("c", n), long("r", n), [long("s", n)]));
      }
      return facts;
    };
    const full = wide(LOT_FRONTIER_MAX);
    const accepted = full.filter((fact) => fact.kind === "close").map((fact) => fact.fact_id);
    const frontier = lotStartFrontier(held(...full), accepted);
    if (!frontier.ok) throw new Error("the widest frontier is within its bound");
    const widest: LotFact = {
      ...start(long("next", 0), long("run", 0), frontier.frontier, frontier.parents, Number.MAX_SAFE_INTEGER),
      origin_broker_id: "b".repeat(64),
      project_key: "p".repeat(256),
      lot_id: "l".repeat(64),
    };
    const over = wide(LOT_FRONTIER_MAX + 1);

    expect([frontier.parents.length, frontier.frontier.accepted_closed_predecessors.length]).toEqual([
      LOT_FRONTIER_MAX,
      LOT_FRONTIER_MAX,
    ]);
    expect(Buffer.byteLength(readWireLotFact(widest).text, "utf8")).toBeLessThan(65_536 - 8_192);
    expect(lotFactHeads(over)).toEqual({ ok: false, code: "frontier_too_wide", count: LOT_FRONTIER_MAX + 1 });
    expect(lotStartFrontier(held(...over), [])).toEqual({
      ok: false,
      code: "frontier_too_wide",
      count: LOT_FRONTIER_MAX + 1,
    });
    // One head, yet more parallel closures to take than a list cites.
    const closures = over.filter((fact) => fact.kind === "close").map((fact) => fact.fact_id);
    expect(lotStartFrontier(held(...over, closure("gathers", "run-gathers", closures)), closures)).toEqual({
      ok: false,
      code: "frontier_too_wide",
      count: LOT_FRONTIER_MAX + 1,
    });
  });

  test("the concurrent executions of a lot are those two of whose starts follow neither", () => {
    expect(concurrentLotBranches(held(a, closedA, b)).executions).toEqual([]);
    expect(concurrentLotBranches(held(a, closedA, b, blind)).executions).toEqual(["run-a", "run-b", "run-c"]);
    expect(concurrentLotBranches(held(a))).toEqual({ executions: [], awaiting: [], digest_text: "[]" });
    expect(concurrentLotBranches(held())).toEqual({ executions: [], awaiting: [], digest_text: "[]" });
  });

  test("a start whose predecessors are not all held is reported apart and makes nothing concurrent", () => {
    const orphan = start("start-d", "run-d", { accepted_closed_predecessors: ["close-gone"] });

    expect(concurrentLotBranches(held(a, orphan))).toMatchObject({ executions: [], awaiting: ["run-d"] });
    expect(concurrentLotBranches(held(a, blind, orphan))).toMatchObject({
      executions: ["run-a", "run-c"],
      awaiting: ["run-d"],
    });
  });

  test("the branches and their digest text are the same whatever the order of the facts, and move with a new branch", () => {
    const facts = [a, closedA, b, blind];
    const forward = concurrentLotBranches(held(...facts));

    expect(concurrentLotBranches(held(...[...facts].reverse()))).toEqual(forward);
    expect(forward.digest_text).toBe(JSON.stringify(["run-a", "run-b", "run-c"]));
    expect(concurrentLotBranches(held(...facts, start("start-d", "run-d"))).digest_text).not.toBe(forward.digest_text);
  });

  class CountingFacts extends Map<string, LotFact> {
    scans = 0;
    override values() {
      this.scans++;
      return super.values();
    }
  }
  const isClosure = (fact: LotFact) => fact.kind === "close";
  const chain = (length: number, first: Partial<StartFrontier> = {}, firstParents: string[] = []): LotFact[] =>
    Array.from({ length }, (_, n): LotFact[] => {
      const before = n === 0 ? [] : [`close-${n - 1}`];
      return [
        n === 0
          ? start("start-0", "run-0", first, firstParents)
          : start(`start-${n}`, `run-${n}`, { seen_facts: before, accepted_closed_predecessors: before }, before),
        closure(`close-${n}`, `run-${n}`, [`start-${n}`]),
      ];
    }).flat();

  test("the facts of a chain of executions are scanned the same number of times whatever its length", () => {
    const scansOver = (length: number) => {
      const facts = new CountingFacts(held(...chain(length), blind));
      const branches = concurrentLotBranches(facts);
      expect(branches.executions, `${length} executions`).toEqual(
        [...Array.from({ length }, (_, n) => `run-${n}`), "run-c"].sort()
      );
      return facts.scans;
    };

    expect(scansOver(400)).toBe(scansOver(5));
  });

  test("the executions of a chain follow one another, in whatever order its facts are held", () => {
    const facts = chain(6);

    for (const order of [facts, [...facts].reverse(), [...facts.filter(isClosure), ...facts.filter((fact) => !isClosure(fact))]]) {
      expect(concurrentLotBranches(held(...order))).toEqual({ executions: [], awaiting: [], digest_text: "[]" });
    }
  });

  test("the plan a confirmation signs is the cards of the lot and its waves in order, whatever their spelling", () => {
    const plan = { members: ["c", "a", "b"], waves: [["b", "a"], [], ["c"]] };

    expect(lotPlanText(plan)).toBe(lotPlanText({ members: ["a", "b", "c", "b"], waves: [["a", "b"], ["c"]] }));
    expect(lotPlanText(plan), "a wave moved").not.toBe(lotPlanText({ ...plan, waves: [["c"], ["a", "b"]] }));
    expect(lotPlanText(plan), "a card moved between waves").not.toBe(lotPlanText({ ...plan, waves: [["a"], ["b", "c"]] }));
    expect(lotPlanText(plan), "a card added").not.toBe(lotPlanText({ ...plan, members: [...plan.members, "d"] }));
    expect(lotPlanText({ ...plan, name: "renamed", color: 4, execution_refs: ["run-x"], closed_at: "2026-01-01" } as typeof plan)).toBe(
      lotPlanText(plan)
    );
  });

  test("a start that follows an execution resting on a missing fact is awaiting its facts too", () => {
    const facts = held(...chain(3, {}, ["gone"]));

    expect(concurrentLotBranches(facts)).toEqual({
      executions: [],
      awaiting: ["run-0", "run-1", "run-2"],
      digest_text: "[]",
    });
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
  const clean: LotSyncState = {
    ref: { project_key: PROJECT, lot_id: "one" },
    base: null,
    local: null,
    remote: null,
    conflict_id: null,
  };
  const first = freezeBase(clean, known(snap()), snap({ name: "first" }));
  const theirs = { upstream_rev: 4, snapshot: snap({ name: "theirs" }) };

  test("a pull adopts the upstream on a clean lot and is set aside on a dirty one", () => {
    expect(adoptPull(clean, theirs)).toEqual({ ...clean, base: { kind: "known", ...theirs } });
    expect(adoptPull(first, theirs)).toEqual({ ...first, remote: theirs });
  });

  test("a lot in conflict keeps its base through a pull, with or without a pending proposal", () => {
    const conflicted = { ...clean, base: known(snap()), conflict_id: "conflict-1" };

    expect(adoptPull(conflicted, theirs)).toEqual({ ...conflicted, remote: theirs });
    expect(adoptPull({ ...first, conflict_id: "conflict-1" }, theirs).base).toEqual(first.base);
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

  test("a closure listing the execution the open side shows is no work against it", () => {
    const shut = closed({ execution_refs: ["run-a"] });

    expect([compareLot(known(snap()), shut, ran("run-a")), compareLot(known(snap()), ran("run-a"), shut)]).toEqual([
      { outcome: "local" },
      { outcome: "remote" },
    ]);
    expect(compareLot(known(snap()), shut, ran("run-a", "run-b"))).toMatchObject({
      outcome: "conflict",
      reasons: expect.arrayContaining(["closed_vs_work"]),
    });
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

const entry = (lot_id: string, from: unknown = known(snap()), execution_refs: string[] = []) => ({
  lot_id,
  base: from,
  execution_refs,
});
const create = (lot_id: string) => ({
  op: "create",
  lot_id,
  name: "made offline",
  color: 3,
  created_by: "deck",
  created_at: "2026-01-05T00:00:00.000Z",
});
const rename = (lot_id: string) => ({ op: "rename", lot_id, name: "renamed" });
const close = (lot_id: string) => ({ op: "close", lot_id, closed_at: "2026-02-01T00:00:00.000Z" });
const move = (ids: string[], from: string | null, to: string | null) => ({ op: "move_members", ids, from, to });

function delta(lots: unknown[], meta: unknown[], ops: unknown[]): AutonomousDelta {
  const parsed = parseAutonomousDelta(lots, meta, ops);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.delta;
}

/** A transfer of x from lot A, holding x and y, to lot B, holding z. */
const lotA = () => snap();
const lotB = () => snap({ name: "other lot", members: ["z"], waves: [["z"]] });
const transfer = (extra: unknown[] = [], lots: unknown[] = []) =>
  delta(
    [entry("A", known(lotA())), entry("B", known(lotB())), ...lots],
    [],
    [move(["x"], "A", "B"), { op: "place", lot_id: "B", ids: ["x"], at: "end" }, ...extra]
  );

describe("autonomous mutation: wire form", () => {
  test("a metadata-only mutation is read with no operation", () => {
    expect(delta([entry("new-lot", { kind: "new" })], [create("new-lot")], []).ops).toEqual([]);
  });

  const good = () => entry("A");
  test.each([
    ["nothing at all", [], [], []],
    ["a recolor", [good()], [{ op: "recolor", lot_id: "A", color: 2 }], []],
    ["an unlisted key on a lot", [{ ...good(), run_ref: "x" }], [rename("A")], []],
    ["an unlisted key in a base snapshot", [entry("A", known({ ...snap(), run_ref: "x" } as LotSnapshot))], [rename("A")], []],
    ["a lot without a base key", [{ lot_id: "A", execution_refs: [] }], [rename("A")], []],
    ["a lot the mutation does not touch", [good(), entry("B")], [rename("A")], []],
    ["a touched lot left out", [good()], [], [move(["x"], "A", "B")]],
    ["a new base without its creation", [entry("A", { kind: "new" })], [rename("A")], []],
    ["a creation over a known base", [good()], [create("A")], []],
    ["a change after the closure", [good()], [close("A"), rename("A")], []],
    ["a metadata change of the default queue", [{ lot_id: "default" }], [rename("default")], []],
    ["a default queue operation without its revision", [{ lot_id: "default" }], [], [{ op: "clear", lot_id: "default" }]],
    ["a base wave holding a card outside the lot", [entry("A", known(snap({ waves: [["elsewhere"]] })))], [rename("A")], []],
    ["a malformed card id", [good()], [], [{ op: "remove", lot_id: "A", ids: ["no spaces"] }]],
    ["an untrimmed name", [good()], [{ op: "rename", lot_id: "A", name: " padded " }], []],
  ])("%s is refused", (_, lots, meta, ops) => {
    expect(parseAutonomousDelta(lots, meta, ops)).toMatchObject({ ok: false, code: "malformed" });
  });

  test("an author is read up to 128 characters and no further, in a creation and in a base", () => {
    const written = (length: number) => {
      const created_by = "a".repeat(length);
      return [
        parseAutonomousDelta([entry("N", { kind: "new" })], [{ ...create("N"), created_by }], []).ok,
        parseAutonomousDelta([entry("A", known(snap({ created_by })))], [rename("A")], []).ok,
      ];
    };

    expect([written(128), written(129)]).toEqual([
      [true, true],
      [false, false],
    ]);
  });

  test.each([
    ["the exact ISO form", "2026-01-05T00:00:00.000Z", true],
    ["a shortened form", "2026-01-05", false],
    ["a form without milliseconds", "2026-01-05T00:00:00Z", false],
    ["an offset", "2026-01-05T01:00:00.000+01:00", false],
    ["trailing blanks", "2026-01-05T00:00:00.000Z ", false],
    ["a parenthesised tail", "Jan 5 2026 (later)", false],
    ["a month that does not exist", "2026-13-05T00:00:00.000Z", false],
    ["a day its month lacks", "2026-02-30T00:00:00.000Z", false],
    ["a six-digit year", "+010000-01-01T00:00:00.000Z", false],
  ])("a date written as %s is read or refused", (_, date, read) => {
    const snapshots = [snap({ created_at: date }), closed({ closed_at: date })];
    const outcomes = [
      parseAutonomousDelta([entry("N", { kind: "new" })], [{ ...create("N"), created_at: date }], []),
      parseAutonomousDelta([entry("A")], [{ ...close("A"), closed_at: date }], []),
      ...snapshots.map((seen) => parseAutonomousDelta([entry("A", known(seen))], [rename("A")], [])),
    ];

    expect(outcomes.map((outcome) => outcome.ok)).toEqual([read, read, read, read]);
  });

  test("more operations and metadata than one envelope carries are refused", () => {
    const meta = Array.from({ length: 501 }, () => rename("A"));

    expect(parseAutonomousDelta([good()], meta, [])).toMatchObject({ ok: false, code: "too_large" });
  });

  test("two envelopes differing only by a base or an execution have two texts", () => {
    const text = (lots: unknown[]) => canonicalAutonomousDelta(PROJECT, delta(lots, [rename("A")], []));
    const first = text([entry("A")]);

    expect(text([entry("A", known(snap(), 2))])).not.toBe(first);
    expect(text([entry("A", known(snap({ name: "seen" })))])).not.toBe(first);
    expect(text([entry("A", known(snap()), ["run-a"])])).not.toBe(first);
    expect(first).toStartWith('{"v":3,');
  });

  test("the order of lots, members and executions never changes the text", () => {
    const text = (members: string[], refs: string[], flip: boolean) => {
      const lots = [entry("A", known(snap({ members, waves: [members] })), refs), entry("B", known(lotB()))];
      return canonicalAutonomousDelta(PROJECT, delta(flip ? [...lots].reverse() : lots, [rename("A"), rename("B")], []));
    };

    expect(text(["y", "x"], ["r2", "r1"], true)).toBe(text(["x", "y"], ["r1", "r2"], false));
  });
});

describe("autonomous mutation: every collection and number is bounded", () => {
  const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}-${i}`);
  const accepted = (lots: unknown[], meta: unknown[], ops: unknown[]) => parseAutonomousDelta(lots, meta, ops).ok;
  const seen = (over: Partial<LotSnapshot>) => accepted([entry("A", known(snap(over)))], [rename("A")], []);

  test("a snapshot holds one wave per member at most, and no empty wave", () => {
    expect(seen({ members: ["x", "y"], waves: [["x"], ["y"]] })).toBe(true);
    expect(seen({ members: ["x", "y"], waves: [["x"], []] })).toBe(false);
    expect(
      parseAutonomousDelta([entry("A", known(snap({ members: ["x"], waves: [["x"], []] })))], [rename("A")], [])
    ).toMatchObject({ ok: false, error: "a snapshot holds more waves than members" });
  });

  test("one lot lists 500 executions at most, its base and its own together", () => {
    const listed = (own: number) =>
      parseAutonomousDelta([entry("A", known(snap({ execution_refs: ids("seen", 250) })), ids("own", own))], [rename("A")], []);

    expect(listed(250).ok).toBe(true);
    expect(listed(251)).toMatchObject({ ok: false, code: "too_large" });
    expect(accepted([entry("A", known(snap({ execution_refs: ids("run", 250) })), ids("run", 251))], [rename("A")], [])).toBe(true);
  });

  test("the lots of one mutation list 5000 cards and executions at most", () => {
    const listed = (extra: number) => {
      const lots = ids("lot", 10).map((lot_id, i) =>
        entry(lot_id, known(snap({ members: ids(lot_id, i === 0 ? extra : 0), waves: [] })), ids(`run-${i}`, 500))
      );
      return parseAutonomousDelta(lots, ids("lot", 10).map(rename), []);
    };

    expect(listed(0).ok).toBe(true);
    expect(listed(1)).toMatchObject({ ok: false, code: "too_large" });
  });

  test("a mutation lists 1000 lots at most", () => {
    const empty = () => known(snap({ members: [], waves: [] }));
    const ops = ids("card", 500).map((card, i) => move([card], `from-${i}`, `to-${i}`));
    const lots = [...ids("from", 500), ...ids("to", 500)].map((lot_id) => entry(lot_id, empty()));

    expect(parseAutonomousDelta(lots, [], ops).ok).toBe(true);
    expect(parseAutonomousDelta([...lots, entry("one-more", empty())], [], ops)).toMatchObject({ ok: false, code: "too_large" });
  });

  test("operations and metadata count 500 together, and operations name 5000 cards", () => {
    const renames = (count: number) => Array.from({ length: count }, () => rename("A"));
    const named = (count: number) => parseAutonomousDelta([entry("A")], [], [move(ids("c", count), "A", null)]);

    expect([accepted([entry("A")], renames(500), []), accepted([entry("A")], renames(501), [])]).toEqual([true, false]);
    expect(named(5000).ok).toBe(true);
    expect(named(5001)).toMatchObject({ ok: false, code: "too_large" });
  });

  test.each([
    ["a lot id", (length: number) => accepted([entry("a".repeat(length))], [rename("a".repeat(length))], []), 64],
    ["a member", (length: number) => seen({ members: ["m".repeat(length)], waves: [] }), 64],
    ["an execution", (length: number) => accepted([entry("A", known(snap()), ["r".repeat(length)])], [rename("A")], []), 64],
    ["a card of an operation", (length: number) => accepted([entry("A")], [], [{ op: "remove", lot_id: "A", ids: ["c".repeat(length)] }]), 64],
    ["an anchor", (length: number) => accepted([entry("A")], [], [{ op: "join", lot_id: "A", ids: ["x"], anchor: "k".repeat(length) }]), 64],
    ["a new name", (length: number) => accepted([entry("A")], [{ ...rename("A"), name: "n".repeat(length) }], []), 120],
    ["a seen name", (length: number) => seen({ name: "n".repeat(length) }), 120],
  ])("%s is read at its longest and no longer", (_, read, longest) => {
    expect([read(longest), read(longest + 1)]).toEqual([true, false]);
  });

  test.each([
    ["an upstream revision", (rev: number) => accepted([entry("A", { kind: "known", upstream_rev: rev, snapshot: snap() })], [rename("A")], [])],
    ["a default queue revision", (rev: number) => accepted([{ lot_id: "default", expected_queue_rev: rev }], [], [{ op: "clear", lot_id: "default" }])],
  ])("%s is a non-negative safe integer", (_, read) => {
    expect([0, Number.MAX_SAFE_INTEGER, -1, Number.MAX_SAFE_INTEGER + 1, 1.5].map(read)).toEqual([true, true, false, false, false]);
  });

  test.each([
    ["a created lot", (color: number) => accepted([entry("N", { kind: "new" })], [{ ...create("N"), color }], [])],
    ["a seen lot", (color: number) => seen({ color })],
  ])("the colour of %s stays inside the palette", (_, read) => {
    expect([0, 7, -1, 8, 1.5].map(read)).toEqual([true, true, false, false, false]);
  });

  test("a refusal quotes an unlisted key up to 64 characters", () => {
    const refused = parseAutonomousDelta([{ ...entry("A"), ["k".repeat(10_000)]: 1 }], [rename("A")], []);

    expect(refused).toMatchObject({ ok: false, error: `lot takes no key '${"k".repeat(64)}'` });
  });
});

const proposed = (mutation: AutonomousDelta, queue: string[][] | null = null) => {
  const proposal = proposeLots(mutation, queue);
  if (!proposal.ok) throw new Error(proposal.code);
  return proposal;
};

describe("autonomous mutation: proposal", () => {
  test("a transfer moves the card between the two base snapshots", () => {
    const { lots } = proposed(transfer());

    expect([lots.get("A"), lots.get("B")]).toEqual([
      snap({ members: ["y"], waves: [["y"]] }),
      { ...lotB(), members: ["x", "z"], waves: [["z"], ["x"]] },
    ]);
  });

  test("a creation keeps the author and date it was written with, and a closure drops the colour", () => {
    const made = proposed(delta([entry("N", { kind: "new" }, ["run-a"])], [create("N"), rename("N"), close("N")], []));

    expect(made.lots.get("N")).toEqual({
      name: "renamed",
      color: null,
      closed_at: "2026-02-01T00:00:00.000Z",
      created_by: "deck",
      created_at: "2026-01-05T00:00:00.000Z",
      members: [],
      waves: [],
      execution_refs: ["run-a"],
    });
  });

  test("an unknown base on one lot derives no proposal at all", () => {
    const mutation = delta([entry("A"), entry("B", null)], [], [move(["x"], "A", "B")]);

    expect(proposeLots(mutation, null)).toEqual({ ok: false, code: "unknown_base", lot_ids: ["B"] });
  });

  test.each([
    ["a source the base does not show", [entry("A"), entry("B", known(lotB()))], [], [move(["z"], "A", "B")]],
    [
      "a card entering a lot seen closed",
      [entry("A"), entry("B", known(closed({ members: ["z"], waves: [["z"]] })))],
      [],
      [move(["x"], "A", "B")],
    ],
    ["a rename of a lot seen closed", [entry("A", known(closed()))], [rename("A")], []],
    ["a card held by two bases", [entry("A"), entry("B")], [rename("A"), rename("B")], []],
    ["a card no base holds leaving a named lot", [entry("A")], [], [move(["stranger"], "A", null)]],
  ])("%s is invalid", (_, lots, meta, ops) => {
    expect(proposeLots(delta(lots, meta, ops), null)).toMatchObject({ ok: false, code: "invalid" });
  });

  test("default queue operations apply to the current queue, and are left out when it is not given", () => {
    const mutation = delta(
      [entry("A"), { lot_id: "default", expected_queue_rev: 4 }],
      [],
      [move(["x"], "A", "default"), { op: "place", lot_id: "default", ids: ["x"], before: "d1" }]
    );

    expect(proposed(mutation, [["d1"]]).default_waves).toEqual([["x"], ["d1"]]);
    expect([proposed(mutation).default_waves, proposed(mutation).membership.get("x")]).toEqual([null, "default"]);
  });
});

const card = (lot_id: string | null, queue: number | null, over: Partial<LotPlanCard> = {}): LotPlanCard => ({
  lot_id,
  queue,
  terminal: false,
  inactive: false,
  directive: false,
  ...over,
});
const upstreamCards = (over: Record<string, LotPlanCard> = {}) =>
  new Map(Object.entries({ x: card("A", 1), y: card("A", 2), z: card("B", 1), ...over }));

/** The plan of writing `written` of the proposal, by default every lot of it. */
function plan(mutation: AutonomousDelta, cards = upstreamCards(), written?: string[], rev = 4, queue: string[][] | null = null) {
  const proposal = proposed(mutation, queue);
  const writes = new Map([...proposal.lots].filter(([id]) => !written || written.includes(id)));
  return planApply(mutation, proposal, writes, cards, rev);
}

describe("autonomous mutation: apply plan", () => {
  test("a transfer writes each changed card once, with its lot and rank", () => {
    expect(plan(transfer())).toEqual({
      ok: true,
      moves: [
        { id: "x", lot_id: "B", queue: 2 },
        { id: "y", lot_id: "A", queue: 1 },
      ],
    });
  });

  test("a card moved upstream into an unlisted lot is not taken back", () => {
    const stolen = upstreamCards({ x: card("C", 1) });

    expect(plan(transfer(), stolen)).toEqual({ ok: false, code: "conflict", reasons: ["source"], lot_ids: ["A", "B", "C"] });
  });

  test("a card the upstream took out of its source is not moved", () => {
    const released = upstreamCards({ x: card(null, null) });

    expect(plan(transfer(), released)).toEqual({ ok: false, code: "conflict", reasons: ["source"], lot_ids: ["A", "B"] });
  });

  test.each(["A", "B"])("writing only lot %s of a transfer is refused as a conflict", (only) => {
    expect(plan(transfer(), upstreamCards(), [only])).toMatchObject({ ok: false, code: "conflict", reasons: ["source"] });
  });

  test("a lot already holding the result needs no write", () => {
    const settled = upstreamCards({ x: card("B", 2), y: card("A", 1) });

    expect(plan(transfer(), settled, [])).toEqual({ ok: true, moves: [] });
  });

  test("a card the upstream added to a written lot is not dropped", () => {
    const added = upstreamCards({ w: card("A", 3) });

    expect(plan(transfer(), added)).toMatchObject({ ok: false, code: "conflict", reasons: ["source"] });
  });

  test("a terminal card of a written lot keeps the rank it holds", () => {
    const base = snap({ members: ["x", "y", "old"] });
    const mutation = delta([entry("A", known(base))], [], [{ op: "place", lot_id: "A", ids: ["y"], at: "start" }]);
    const cards = upstreamCards({ old: card("A", 9, { terminal: true }) });

    expect(plan(mutation, cards)).toEqual({
      ok: true,
      moves: [
        { id: "x", lot_id: "A", queue: 2 },
        { id: "y", lot_id: "A", queue: 1 },
      ],
    });
  });

  const leaving = (expected_queue_rev?: number) =>
    delta(
      [entry("B", known(lotB())), { lot_id: "default", ...(expected_queue_rev === undefined ? {} : { expected_queue_rev }) }],
      [],
      [move(["d1"], "default", "B")]
    );

  test("an unranked card leaves the default queue without its revision, a ranked one does not", () => {
    expect(plan(leaving(), upstreamCards({ d1: card("default", null) }))).toEqual({
      ok: true,
      moves: [{ id: "d1", lot_id: "B", queue: null }],
    });
    expect(plan(leaving(), upstreamCards({ d1: card("default", 1) }))).toMatchObject({
      ok: false,
      code: "conflict",
      reasons: ["default_queue"],
    });
  });

  test("a ranked card leaves the default queue under its current revision, which renumbers the rest", () => {
    const cards = upstreamCards({ d1: card("default", 1), d2: card("default", 2) });

    expect(plan(leaving(4), cards, undefined, 4, [["d1"], ["d2"]])).toEqual({
      ok: true,
      moves: [
        { id: "d1", lot_id: "B", queue: null },
        { id: "d2", lot_id: "default", queue: 1 },
      ],
    });
    expect(plan(leaving(3), cards)).toMatchObject({ ok: false, code: "conflict", reasons: ["default_queue"] });
  });

  test("a current default queue naming a card that was not given is refused, not left unnumbered", () => {
    const cards = upstreamCards({ d1: card("default", 1) });

    expect(plan(leaving(4), cards, undefined, 4, [["d1"], ["d2"]])).toEqual({
      ok: false,
      code: "invalid",
      reason: "unknown_card",
      item_id: "d2",
    });
  });

  test("a stale default revision stays a conflict when the anchor it named left the queue", () => {
    const mutation = delta(
      [entry("A"), { lot_id: "default", expected_queue_rev: 3 }],
      [],
      [move(["x"], "A", "default"), { op: "place", lot_id: "default", ids: ["x"], before: "gone" }]
    );

    expect(plan(mutation, upstreamCards({ gone: card(null, null) }))).toMatchObject({
      ok: false,
      code: "conflict",
      reasons: ["default_queue"],
    });
  });

  test("a default queue operation on a card the receiver holds elsewhere is a conflict", () => {
    const mutation = delta([{ lot_id: "default", expected_queue_rev: 4 }], [], [
      { op: "place", lot_id: "default", ids: ["d1"], at: "end" },
    ]);

    expect(plan(mutation, upstreamCards({ d1: card("B", null) }), undefined, 4, [])).toEqual({
      ok: false,
      code: "conflict",
      reasons: ["source"],
      lot_ids: ["B"],
    });
  });

  test.each([
    ["terminal", { terminal: true }],
    ["inactive", { inactive: true }],
  ])("ranking a card the upstream made %s is a conflict", (_, state) => {
    const cards = upstreamCards({ x: card("A", null, state) });

    expect(plan(transfer(), cards)).toMatchObject({ ok: false, code: "conflict", reasons: ["card_state"] });
  });

  test("a closure moves the open cards out in the same plan, and conflicts on one left behind", () => {
    const emptied = delta([entry("A")], [close("A")], [move(["x", "y"], "A", null)]);
    const leftBehind = delta([entry("A")], [close("A")], [move(["x"], "A", null)]);

    expect(plan(emptied)).toEqual({
      ok: true,
      moves: [
        { id: "x", lot_id: null, queue: null },
        { id: "y", lot_id: null, queue: null },
      ],
    });
    expect(plan(leftBehind)).toMatchObject({ ok: false, code: "conflict", reasons: ["card_state"] });
    expect(plan(leftBehind, upstreamCards({ y: card("A", null, { terminal: true }) })).ok).toBe(true);
  });

  test("an unknown card and a directive entering a named lot are invalid, never conflicts", () => {
    const missing = upstreamCards();
    missing.delete("x");

    expect(plan(transfer(), missing)).toMatchObject({ ok: false, code: "invalid", reason: "unknown_card", item_id: "x" });
    expect(plan(transfer(), upstreamCards({ x: card("A", 1, { directive: true }) }))).toMatchObject({
      ok: false,
      code: "invalid",
      reason: "lot_directive",
      item_id: "x",
    });
  });

  test("a directive moved into the default queue stays alone in its wave", () => {
    const mutation = delta(
      [entry("A"), { lot_id: "default", expected_queue_rev: 4 }],
      [],
      [move(["x"], "A", "default"), { op: "join", lot_id: "default", ids: ["x"], anchor: "d1" }]
    );
    const cards = upstreamCards({ x: card("A", 1, { directive: true }), d1: card("default", 1) });

    expect(plan(mutation, cards, undefined, 4, [["d1"]])).toMatchObject({ ok: false, code: "invalid", reason: "directive_wave" });
  });
});

describe("tombstone", () => {
  test("a purged lot conflicts, unless an arbitrated restoration brought it back closed", () => {
    const restored = (snapshot: LotSnapshot) => ({ upstream_rev: 7, snapshot });

    expect([
      judgeTombstone(false, null),
      judgeTombstone(true, null),
      judgeTombstone(true, restored(snap())),
      judgeTombstone(true, restored(closed())),
    ]).toEqual([null, "purged", "purged", null]);
  });
});

type Held = LotResolutionHeld;

const NEVER_HELD: Held = { upstream_rev: 0, snapshot: null, tombstone: null };
const heldLot = (upstream_rev: number, snapshot: LotSnapshot | null, closed_at?: string): Held => ({
  upstream_rev,
  snapshot,
  tombstone: closed_at === undefined ? null : { closed_at },
});
const upstreamA = () => snap({ name: "upstream name" });

/** A conflict over lots A and B, which the receiver holds at revisions 5 and 6. */
function resolving(
  over: {
    conflict?: Partial<LotResolutionState["conflict"]>;
    lots?: Record<string, Held>;
    cards?: Record<string, LotPlanCard>;
    waves?: string[][];
  } = {}
): LotResolutionState {
  const lots: Record<string, Held> = { A: heldLot(5, upstreamA()), B: heldLot(6, lotB()), ...over.lots };
  return {
    conflict: {
      conflict_id: "conflict-1",
      lot_ids: ["A", "B"],
      card_ids: ["x"],
      bases: [
        { lot_id: "A", base: known(lotA()) },
        { lot_id: "B", base: known(lotB()) },
      ],
      ...over.conflict,
    },
    lot: (id) => lots[id] ?? NEVER_HELD,
    default_queue: { rev: 4, waves: over.waves ?? [] },
    // A card in no lot reaches the module only when the resolution names it.
    cards: (named) =>
      new Map([...upstreamCards(over.cards)].filter(([id, held]) => held.lot_id !== null || named.includes(id))),
  };
}

const listedAt = (revs: Record<string, number>) =>
  Object.entries(revs).map(([lot_id, expected_upstream_rev]) => ({ lot_id, expected_upstream_rev }));
const decision = (over: Record<string, unknown> = {}) => ({ lots: listedAt({ A: 5, B: 6 }), meta: [], ops: [], ...over });

const PURGED_AT = "2026-03-01T00:00:00.000Z";
const seenPurged = () =>
  snap({
    name: "purged lot",
    created_by: "offline-deck",
    created_at: "2026-01-03T00:00:00.000Z",
    members: ["done", "late"],
    waves: [["late"]],
  });

/** A conflict over lot P, closed then purged here, whose cards are in no lot. */
function purgedConflict(over: Parameters<typeof resolving>[0] = {}): LotResolutionState {
  return resolving({
    ...over,
    conflict: { lot_ids: ["P"], card_ids: ["done", "late"], bases: [{ lot_id: "P", base: known(seenPurged()) }], ...over.conflict },
    lots: { P: heldLot(9, null, PURGED_AT), ...over.lots },
    cards: { done: card(null, null, { terminal: true }), late: card(null, null), ...over.cards },
  });
}

const keeping = (members: string[] = ["done"], over: Record<string, unknown> = {}) =>
  decision({ lots: listedAt({ P: 9 }), restore: [{ lot_id: "P", members }], ...over });

const refusal = (raw: unknown, state: LotResolutionState) => {
  const outcome = validateResolution(raw, state);
  return outcome.ok ? "accepted" : outcome.code;
};
const accepted = (raw: unknown, state: LotResolutionState) => {
  const outcome = validateResolution(raw, state);
  if (!outcome.ok) throw new Error(outcome.error);
  return outcome;
};

describe("conflict resolution", () => {
  test("the current state, not the conflict base, is what a resolution writes over", () => {
    const outcome = accepted(decision({ meta: [rename("A")] }), resolving());

    expect(outcome.delta.lots).toEqual([
      { lot_id: "A", base: { kind: "known", upstream_rev: 5, snapshot: upstreamA() }, execution_refs: [] },
    ]);
    expect([...outcome.writes]).toEqual([["A", { ...upstreamA(), name: "renamed" }]]);
    expect([outcome.moves, outcome.restored]).toEqual([[], []]);
  });

  test("a resolution without any change keeps what the receiver holds", () => {
    expect(accepted(decision(), resolving())).toEqual({
      ok: true,
      delta: { lots: [], default_queue: null, meta: [], ops: [] },
      writes: new Map(),
      moves: [],
      restored: [],
    });
  });

  test("every lot of the conflict is listed, and no other", () => {
    expect(refusal(decision({ lots: listedAt({ A: 5 }) }), resolving())).toBe("invalid");
    expect(refusal(decision({ lots: listedAt({ A: 5, B: 6, C: 0 }) }), resolving())).toBe("invalid");
  });

  test("a revision the operator did not read is stale, with or without a change", () => {
    const behind = listedAt({ A: 4, B: 6 });

    expect([
      refusal(decision({ lots: behind }), resolving()),
      refusal(decision({ lots: behind, meta: [rename("A")] }), resolving()),
    ]).toEqual(["stale", "stale"]);
  });

  test("a lot outside the conflict is written only when it was never heard of and is created", () => {
    const state = resolving({ lots: { C: heldLot(2, snap({ members: [], waves: [] })), D: heldLot(3, null) } });
    const into = (lot_id: string) => decision({ meta: [create(lot_id)], ops: [move(["x"], "A", lot_id)] });

    expect(refusal(decision({ meta: [rename("C")] }), state)).toBe("invalid");
    expect(refusal(into("D"), state)).toBe("invalid");
    expect(refusal(decision({ ops: [move(["x"], "A", "N")] }), state)).toBe("invalid");
    expect(accepted(into("N"), state).moves).toEqual([
      { id: "x", lot_id: "N", queue: null },
      { id: "y", lot_id: "A", queue: 1 },
    ]);
  });

  test.each([
    ["takes no card", [create("N")], []],
    ["is closed as it is made", [create("N"), close("N")], [move(["x"], "A", "N")]],
    ["is renamed as it is made", [create("N"), rename("N")], [move(["x"], "A", "N")]],
    ["is emptied again", [create("N"), create("M")], [move(["x"], "A", "N"), move(["x"], "N", "M")]],
  ])("a lot outside the conflict that %s is refused", (_, meta, ops) => {
    const state = resolving({ cards: { x: card("A", null, { terminal: true }) } });

    expect(refusal(decision({ meta, ops }), state)).toBe("invalid");
  });

  test.each([
    ["renamed then created", [rename("N"), create("N")]],
    ["created then renamed", [create("N"), rename("N")]],
  ])("a lot outside the conflict %s counts both changes", (_, meta) => {
    const outcome = validateResolution(decision({ meta, ops: [move(["x"], "A", "N")] }), resolving());

    expect(outcome.ok ? "accepted" : outcome.error).toContain("no other change");
  });

  test("a purged id outside the conflict does not pass for a new lot", () => {
    const state = resolving({ lots: { N: heldLot(0, null, PURGED_AT) } });

    expect(refusal(decision({ meta: [create("N")], ops: [move(["x"], "A", "N")] }), state)).toBe("invalid");
  });

  test("a revision behind on any one lot of the conflict is stale", () => {
    expect(refusal(decision({ lots: listedAt({ A: 5, B: 5 }) }), resolving())).toBe("stale");
  });

  test("a card leaves a closed lot for an open one", () => {
    const state = resolving({
      lots: { A: heldLot(5, closed()) },
      cards: { x: card("A", null, { terminal: true }), y: card("A", null, { terminal: true }) },
    });

    const outcome = accepted(decision({ ops: [move(["x"], "A", "B")] }), state);

    expect([...outcome.writes].map(([id, lot]) => [id, lot.closed_at !== null, lot.members])).toEqual([
      ["A", true, ["y"]],
      ["B", false, ["x", "z"]],
    ]);
    expect(outcome.moves).toEqual([{ id: "x", lot_id: "B", queue: null }]);
  });

  test("every purged lot named for restoration comes back with its own cards", () => {
    const seen = (name: string, member: string) => known(snap({ name, members: [member], waves: [] }));
    const state = purgedConflict({
      conflict: {
        lot_ids: ["P", "Q"],
        card_ids: ["done", "other"],
        bases: [
          { lot_id: "P", base: seen("first purged", "done") },
          { lot_id: "Q", base: seen("second purged", "other") },
        ],
      },
      lots: { Q: heldLot(3, null, PURGED_AT) },
      cards: { other: card(null, null, { terminal: true }) },
    });
    const raw = decision({
      lots: listedAt({ P: 9, Q: 3 }),
      restore: [
        { lot_id: "P", members: ["done"] },
        { lot_id: "Q", members: ["other"] },
      ],
    });

    const outcome = accepted(raw, state);

    expect([...outcome.writes].map(([id, lot]) => [id, lot.name, lot.members])).toEqual([
      ["P", "first purged", ["done"]],
      ["Q", "second purged", ["other"]],
    ]);
    expect(outcome.moves).toEqual([
      { id: "done", lot_id: "P", queue: null },
      { id: "other", lot_id: "Q", queue: null },
    ]);
    expect(outcome.restored).toEqual(["P", "Q"]);
  });

  test("a lot of the conflict this broker never held is listed at revision 0 and may be created", () => {
    const state = resolving({ conflict: { lot_ids: ["A", "M"] } });
    const lots = listedAt({ A: 5, M: 0 });

    expect(accepted(decision({ lots }), state).writes.size).toBe(0);
    expect([...accepted(decision({ lots, meta: [create("M")] }), state).writes.keys()]).toEqual(["M"]);
  });

  test("a card outside the conflict is neither moved nor put back", () => {
    const cards = { w: card(null, null, { terminal: true }) };

    expect(refusal(decision({ ops: [move(["w"], null, "A")] }), resolving({ cards }))).toBe("invalid");
    expect(refusal(keeping(["done", "w"]), purgedConflict({ cards }))).toBe("invalid");
  });

  test.each([
    ["renamed", [rename("A")], []],
    ["closed again", [close("A")], []],
    ["created again", [create("A")], []],
    ["given a card", [], [move(["z"], "B", "A")]],
  ])("a closed lot is not %s", (_, meta, ops) => {
    const state = resolving({ lots: { A: heldLot(5, closed()) } });

    expect(refusal(decision({ meta, ops }), state)).toBe("invalid");
  });

  test("a purged id is neither created again nor changed outside a restoration", () => {
    const again = decision({ lots: listedAt({ P: 9 }), meta: [create("P")] });
    const filled = decision({ lots: listedAt({ P: 9 }), meta: [create("P")], ops: [move(["late"], null, "P")] });

    expect([refusal(again, purgedConflict()), refusal(filled, purgedConflict())]).toEqual(["invalid", "invalid"]);
    expect(refusal(keeping(["done"], { meta: [rename("P")] }), purgedConflict())).toBe("invalid");
  });

  test.each([
    ["a lot this broker still holds", heldLot(9, closed())],
    ["a lot never purged", heldLot(9, null)],
    ["a purged id holding a lot again", heldLot(9, closed(), PURGED_AT)],
  ])("%s is not restored", (_, held) => {
    expect(refusal(keeping(), purgedConflict({ lots: { P: held } }))).toBe("invalid");
  });

  test("a purged lot outside the conflict is not restored, whatever base names it", () => {
    const raw = decision({ restore: [{ lot_id: "P", members: [] }] });
    const state = resolving({
      conflict: { bases: [{ lot_id: "P", base: known(seenPurged()) }] },
      lots: { P: heldLot(9, null, PURGED_AT) },
    });

    expect(refusal(raw, state)).toBe("invalid");
  });

  test("a kept lot comes back closed at its tombstone date, named by the base, with the chosen cards", () => {
    const outcome = accepted(keeping(), purgedConflict());

    expect([...outcome.writes]).toEqual([
      [
        "P",
        {
          name: "purged lot",
          color: null,
          closed_at: PURGED_AT,
          created_by: "offline-deck",
          created_at: "2026-01-03T00:00:00.000Z",
          members: ["done"],
          waves: [],
          execution_refs: [],
        },
      ],
    ]);
    expect([outcome.moves, outcome.restored]).toEqual([[{ id: "done", lot_id: "P", queue: null }], ["P"]]);
    expect([...accepted(keeping([]), purgedConflict()).writes.get("P")!.members]).toEqual([]);
  });

  test.each([
    ["no base", []],
    ["an unknown base", [{ lot_id: "P", base: null }]],
    ["a base that never saw it", [{ lot_id: "P", base: { kind: "new" as const } }]],
  ])("a purged lot with %s is not restored", (_, bases) => {
    expect(refusal(keeping(), purgedConflict({ conflict: { bases } }))).toBe("invalid");
  });

  test("a restored lot takes only terminal cards that are in no lot", () => {
    const filed = purgedConflict({ cards: { done: card("B", null, { terminal: true }) } });

    expect(validateResolution(keeping(["done", "late"]), purgedConflict())).toMatchObject({
      code: "blocked",
      reasons: ["card_state"],
    });
    expect(validateResolution(keeping(), filed)).toMatchObject({ code: "blocked", reasons: ["source"] });
  });

  test("a card taken out of a lot is not put back in a restored one", () => {
    const state = purgedConflict({
      conflict: { lot_ids: ["A", "P"], card_ids: ["x", "done"] },
      cards: { x: card("A", 1, { terminal: true }) },
    });
    const raw = decision({
      lots: listedAt({ A: 5, P: 9 }),
      restore: [{ lot_id: "P", members: ["x"] }],
      ops: [move(["x"], "A", null)],
    });

    expect(refusal(raw, state)).toBe("invalid");
  });

  test("offline work goes to a new lot in the resolution that keeps the purged one", () => {
    const raw = keeping(["done"], { meta: [create("N")], ops: [move(["late"], null, "N")] });

    const outcome = accepted(raw, purgedConflict());

    expect([...outcome.writes].map(([id, lot]) => [id, lot.closed_at, lot.members])).toEqual([
      ["N", null, ["late"]],
      ["P", PURGED_AT, ["done"]],
    ]);
    expect(outcome.restored).toEqual(["P"]);
  });

  test("a transfer is not halved: a card is taken from the lot that holds it", () => {
    const from = (source: string | null) => decision({ meta: [create("N")], ops: [move(["x"], source, "N")] });

    expect(validateResolution(from(null), resolving())).toMatchObject({ code: "blocked", reasons: ["source"] });
    expect(refusal(from("B"), resolving())).toBe("invalid");
  });

  test("a directive enters no named lot, moved or restored", () => {
    const moved = resolving({ cards: { x: card("A", 1, { directive: true }) } });
    const restored = purgedConflict({ cards: { done: card(null, null, { terminal: true, directive: true }) } });

    expect([refusal(decision({ ops: [move(["x"], "A", "B")] }), moved), refusal(keeping(), restored)]).toEqual([
      "directive",
      "directive",
    ]);
  });

  test("a provenance conflict is settled without a change, and takes none", () => {
    const state = resolving({ conflict: { conflict_id: "fact:fact-1" } });
    const purged = purgedConflict({ conflict: { conflict_id: "fact:fact-1" } });

    expect(accepted(decision(), state).writes.size).toBe(0);
    expect([
      refusal(decision({ meta: [rename("A")] }), state),
      refusal(decision({ ops: [move(["x"], "A", "B")] }), state),
      refusal(keeping(), purged),
    ]).toEqual(["invalid", "invalid", "invalid"]);
  });

  test("a default queue card moves under the listed queue revision, and a clear does not touch it", () => {
    const state = resolving({
      conflict: { card_ids: ["x", "d1"] },
      cards: { d1: card("default", 1), d2: card("default", 2) },
      waves: [["d1"], ["d2"]],
    });
    const leaving = (defaultRev?: number) =>
      decision({
        lots: listedAt({ A: 5, B: 6, ...(defaultRev === undefined ? {} : { default: defaultRev }) }),
        ops: [move(["d1"], "default", "B")],
      });

    expect(accepted(leaving(4), state).moves).toEqual([
      { id: "d1", lot_id: "B", queue: null },
      { id: "d2", lot_id: "default", queue: 1 },
    ]);
    expect([refusal(leaving(), state), refusal(leaving(3), state)]).toEqual(["invalid", "stale"]);
    expect(refusal(decision({ lots: listedAt({ A: 5, B: 6, default: 4 }) }), state)).toBe("invalid");
    expect(
      refusal(
        decision({ lots: listedAt({ A: 5, B: 6, default: 4 }), ops: [{ op: "clear", lot_id: "default" }] }),
        state
      )
    ).toBe("invalid");
  });

  describe("ranking the default queue", () => {
    const WAVES = [["d1"], ["d2"], ["d3"], ["d4"]];
    const queued = (queues: number[]) =>
      Object.fromEntries(WAVES.map(([id], at) => [id!, card("default", queues[at]!)]));
    const ranking = (cardIds: string[], ops: object[], defaultRev?: number) => ({
      state: resolving({ conflict: { card_ids: cardIds }, cards: queued([1, 2, 3, 4]), waves: WAVES }),
      raw: decision({
        lots: listedAt({ A: 5, B: 6, ...(defaultRev === undefined ? {} : { default: defaultRev }) }),
        ops,
      }),
    });
    const before = (id: string, anchor: string) => ({ op: "place", lot_id: "default", ids: [id], before: anchor });

    test("a place ranks the card under the listed revision and writes the ranks that changed", () => {
      const { state, raw } = ranking(["d3", "d4"], [before("d4", "d3")], 4);
      const outcome = accepted(raw, state);

      expect(outcome.moves).toEqual([
        { id: "d3", lot_id: "default", queue: 4 },
        { id: "d4", lot_id: "default", queue: 3 },
      ]);
      expect(outcome.delta.default_queue).toEqual({ expected_queue_rev: 4 });
    });

    test("a join ranks the card in the wave of its anchor", () => {
      const { state, raw } = ranking(["d1", "d4"], [{ op: "join", lot_id: "default", ids: ["d4"], anchor: "d1" }], 4);

      expect(accepted(raw, state).moves).toEqual([{ id: "d4", lot_id: "default", queue: 1 }]);
    });

    test("ranks held apart are renumbered with the cards the operations name, named or not", () => {
      const state = resolving({ conflict: { card_ids: ["d3", "d4"] }, cards: queued([10, 20, 30, 40]), waves: WAVES });
      const { raw } = ranking(["d3", "d4"], [before("d4", "d3")], 4);

      expect(accepted(raw, state).moves.map(({ id, queue }) => [id, queue])).toEqual([
        ["d1", 1],
        ["d2", 2],
        ["d3", 4],
        ["d4", 3],
      ]);
    });

    test("a revision the operator did not read is stale, and a rank without the queue listed is invalid", () => {
      const { state, raw } = ranking(["d3", "d4"], [before("d4", "d3")], 3);
      const unlisted = ranking(["d3", "d4"], [before("d4", "d3")]);

      expect([refusal(raw, state), refusal(unlisted.raw, unlisted.state)]).toEqual(["stale", "invalid"]);
    });

    test.each([
      ["a clear", [{ op: "clear", lot_id: "default" }]],
      ["a remove", [{ op: "remove", lot_id: "default", ids: ["d4"] }]],
    ])("%s of the default queue is refused", (_, ops) => {
      const { state, raw } = ranking(["d4"], ops, 4);

      expect(refusal(raw, state)).toBe("invalid");
    });

    test.each([
      ["a card", [{ op: "place", lot_id: "default", ids: ["d1"], before: "d4" }]],
      ["an anchor", [before("d4", "d1")]],
    ])("%s outside the conflict is not ranked", (_, ops) => {
      const { state, raw } = ranking(["d4"], ops, 4);
      const outcome = validateResolution(raw, state);

      expect(outcome.ok ? "accepted" : outcome.error).toContain("outside the conflict");
    });
  });

  test("the bounds of a version 3 envelope hold, restorations counted", () => {
    const renames = (count: number) => Array.from({ length: count }, () => rename("A"));
    const mixed = (count: number) =>
      decision({ lots: listedAt({ A: 5, P: 9 }), restore: [{ lot_id: "P", members: ["done"] }], meta: renames(count) });
    const both = purgedConflict({ conflict: { lot_ids: ["A", "P"] } });

    expect([refusal(decision({ meta: renames(500) }), resolving()), refusal(decision({ meta: renames(501) }), resolving())]).toEqual([
      "accepted",
      "too_large",
    ]);
    expect([refusal(mixed(497), both), refusal(mixed(498), both)]).toEqual(["accepted", "too_large"]);
  });

  test("more than 500 changes, operations and restorations are refused before any lot is looked up", () => {
    const state = resolving();
    let looked = 0;
    const counting: LotResolutionState = { ...state, lot: (id) => ((looked += 1), state.lot(id)) };
    const apart = (count: number) => Array.from({ length: count }, (_, i) => rename(`N${i}`));
    const moves = [move(["x"], "A", "B")];
    const restore = [{ lot_id: "P", members: [] }];

    expect(
      [decision({ meta: apart(501) }), decision({ meta: apart(499), ops: moves, restore })].map((raw) => refusal(raw, counting))
    ).toEqual(["too_large", "too_large"]);
    expect(looked).toBe(0);
    expect(refusal(decision({ meta: apart(500) }), counting)).toBe("invalid");
  });

  test.each([
    ["an unlisted key", decision({ run_ref: "x" })],
    ["an unlisted key on a lot", decision({ lots: [{ lot_id: "A", expected_upstream_rev: 5, base: null }] })],
    ["a lot listed twice", decision({ lots: [...listedAt({ A: 5, B: 6 }), ...listedAt({ A: 5 })] })],
    ["a revision that is no count", decision({ lots: listedAt({ A: 5, B: -1 }) })],
    ["a card restored twice in one lot", keeping(["done", "done"])],
    ["a name past its bound", decision({ meta: [{ ...rename("A"), name: "n".repeat(121) }] })],
    ["a malformed operation", decision({ ops: [{ op: "recolor", lot_id: "A" }] })],
    ["no object", null],
  ])("a resolution carrying %s is refused", (_, raw) => {
    expect(refusal(raw, resolving())).toBe("invalid");
  });
});

describe("resolution cards and digest text", () => {
  test("the cards are loaded after parsing, for every card the operations and restorations name", () => {
    const base = purgedConflict();
    const asked: string[][] = [];
    const state: LotResolutionState = {
      ...base,
      cards: (named) => {
        asked.push([...named]);
        return base.cards(named);
      },
    };
    const raw = keeping(["done"], { meta: [create("N")], ops: [move(["late"], null, "N")] });

    accepted(raw, state);
    expect(refusal(decision({ run_ref: "x" }), state)).toBe("invalid");

    expect(asked).toEqual([["done", "late"]]);
  });

  const request = (over: Record<string, unknown> = {}) => ({
    project_key: PROJECT,
    conflict_id: "conflict-1",
    revision: 2,
    resolution: {
      lots: listedAt({ A: 5, P: 9 }),
      restore: [
        { lot_id: "P", members: ["done", "late"] },
        { lot_id: "Q", members: [] },
      ],
      meta: [rename("A")],
      ops: [move(["x"], "A", null)],
    },
    ...over,
  });
  const text = (over: Record<string, unknown> = {}) => canonicalLotResolution(request(over));
  const decided = (over: Record<string, unknown>) => text({ resolution: { ...request().resolution, ...over } });

  test("who signs a resolution, and when, never changes its text", () => {
    const signed = { by: "deck", auth: { kind: "operator", signature: "s" }, nonce: "n", timestamp: 1, resolution_id: "r" };

    expect(text(signed)).toBe(text());
  });

  test("the order of listed lots, restorations and restored cards never changes the text", () => {
    expect(
      decided({
        lots: listedAt({ P: 9, A: 5 }),
        restore: [
          { lot_id: "Q", members: [] },
          { lot_id: "P", members: ["late", "done"] },
        ],
      })
    ).toBe(text());
  });

  test.each([
    ["another project", () => text({ project_key: "github.com/test/other" })],
    ["another conflict", () => text({ conflict_id: "conflict-2" })],
    ["another conflict revision", () => text({ revision: 3 })],
    ["another lot revision", () => decided({ lots: listedAt({ A: 6, P: 9 }) })],
    ["another restored card", () => decided({ restore: [{ lot_id: "P", members: ["done"] }, { lot_id: "Q", members: [] }] })],
    ["another change", () => decided({ meta: [{ ...rename("A"), name: "else" }] })],
    ["another destination", () => decided({ ops: [move(["x"], "A", "B")] })],
    ["another card moved", () => decided({ ops: [move(["y"], "A", null)] })],
  ])("%s gives another text", (_, other) => {
    expect(other()).not.toBe(text());
  });

  test.each([
    ["the cards of a move", { ops: [move(["x", "y"], "A", null)] }, { ops: [move(["y", "x"], "A", null)] }],
    ["two changes", { meta: [rename("A"), close("A")] }, { meta: [close("A"), rename("A")] }],
    [
      "two operations",
      { ops: [move(["x"], "A", null), move(["y"], "A", null)] },
      { ops: [move(["y"], "A", null), move(["x"], "A", null)] },
    ],
  ])("%s in another order give another text", (_, written, reordered) => {
    expect(decided(reordered)).not.toBe(decided(written));
  });

  test("a restoration putting no card back is part of the text", () => {
    expect(decided({ restore: [{ lot_id: "P", members: ["done", "late"] }] })).not.toBe(text());
  });

  test("a resolution outside its wire shape has no text", () => {
    expect(() => decided({ run_ref: "x" })).toThrow(TypeError);
    expect(() => decided({ ops: [{ op: "recolor", lot_id: "A" }] })).toThrow(TypeError);
  });
});

describe("lot fields of a pull page", () => {
  const where = { project_key: PROJECT, lot_id: "one" };
  const fact = (fact_id: string): LotFact => ({ ...base, fact_id, execution_ref: "run", kind: "close" });
  const summary = {
    conflict_id: "fact:f1",
    project_key: PROJECT,
    revision: 1,
    lot_ids: ["one"],
    card_ids: ["x"],
    reasons: ["name"],
    state: "open",
    merged_into: null,
    resolution_id: null,
  };
  const page = (over: Record<string, unknown> = {}) => ({
    broker_id: "broker-upstream",
    lot_states: [{ ...where, upstream_rev: 4 }],
    lot_states_next: 7,
    lot_states_high_water: 9,
    facts: [fact("f1")],
    facts_next: 3,
    lot_conflicts: [summary],
    conflicts_next: 2,
    tombstones: [{ ...where, closed_at: "2026-02-01T00:00:00.000Z", final_queue_rev: 0 }],
    tombstones_next: 5,
    snapshot_complete: false,
    ...over,
  });
  const asked: LotPullCursors = { facts_since: 3, conflicts_since: 2, tombstones_since: 5 };

  const tombstone = { ...where, closed_at: "2026-02-01T00:00:00.000Z", final_queue_rev: 0 };

  test("a well formed page is rebuilt without the card fields it came with", () => {
    const resolved = { ...summary, state: "resolved", resolution_id: "resolution-1" };

    expect(
      readLotPullPage(page({ items: [], next_rev: 3, lot_protocol: 2, lots: [], lot_conflicts: [resolved] }), asked, 0)
    ).toEqual({
      ok: true,
      page: {
        ...page(),
        facts: [{ fact: fact("f1"), text: canonicalLotFact(fact("f1")) }],
        lot_conflicts: [resolved as RoadmapLotConflictSummary],
        lot_states_latest: null,
        lots: [],
        lots_next: null,
        lot_queue_revs: undefined,
        lot_queue_revs_next: null,
        lot_queue_revs_kind: "none",
        lot_queue_revs_high_water: null,
      },
    });
  });

  test("a complete page carries the latest change number, the high-water mark at least", () => {
    const read = (latest: number) =>
      readLotPullPage(page({ snapshot_complete: true, lot_states_latest: latest }), asked, 0);

    expect([read(9), read(12)]).toMatchObject([
      { ok: true, page: { lot_states_latest: 9 } },
      { ok: true, page: { lot_states_latest: 12 } },
    ]);
  });

  const foreign = { project_key: "github.com/Test/lot-sync" };
  const state = { ...where, upstream_rev: 1 };
  test.each<[string, Record<string, unknown>]>([
    ["a broker id", { broker_id: "short" }],
    ["a completion that is not a boolean", { snapshot_complete: "true" }],
    ["a completion without its latest change number", { snapshot_complete: true }],
    ["a latest change number below the high-water mark", { lot_states_latest: 8 }],
    ["a latest change number that is not a number", { snapshot_complete: true, lot_states_latest: "9" }],
    ["a missing list", { tombstones: undefined }],
    ["a second fact with a key of its own", { facts: [fact("f1"), { ...fact("f2"), token: "t" }] }],
    ["a fact of the default lot", { facts: [{ ...fact("f1"), lot_id: "default" }] }],
    ["a fact with a mixed-case project", { facts: [{ ...fact("f1"), ...foreign }] }],
    ["a lot state of the default lot", { lot_states: [{ ...where, lot_id: "default", upstream_rev: 1 }] }],
    ["a lot state revision below zero", { lot_states: [{ ...where, upstream_rev: -1 }] }],
    ["a lot state with a mixed-case project", { lot_states: [{ ...where, ...foreign, upstream_rev: 1 }] }],
    ["a tombstone without a closing date", { tombstones: [{ ...where, final_queue_rev: 0 }] }],
    ["a tombstone revision that is not an integer", { tombstones: [{ ...tombstone, final_queue_rev: 0.5 }] }],
    ["a tombstone closing date that is no date", { tombstones: [{ ...tombstone, closed_at: "then" }] }],
    ["a tombstone closing day its month lacks", { tombstones: [{ ...tombstone, closed_at: "2026-02-30T00:00:00.000Z" }] }],
    ["an unlisted page key", { extra: "x" }],
    ["an unlisted lot state key", { lot_states: [{ ...state, extra: "x" }] }],
    ["an unlisted conflict key", { lot_conflicts: [{ ...summary, extra: "x" }] }],
    ["an unlisted tombstone key", { tombstones: [{ ...tombstone, extra: "x" }] }],
    ["a lot state listed twice", { lot_states: [state, { ...state, upstream_rev: 2 }] }],
    ["a fact listed twice", { facts: [fact("f1"), fact("f1")] }],
    ["a conflict listed twice", { lot_conflicts: [summary, { ...summary, revision: 2 }] }],
    ["a tombstone listed twice", { tombstones: [tombstone, tombstone] }],
    ["a conflict naming a lot twice", { lot_conflicts: [{ ...summary, lot_ids: ["one", "one"] }] }],
    ["a conflict naming a card twice", { lot_conflicts: [{ ...summary, card_ids: ["x", "x"] }] }],
    ["a conflict giving a reason twice", { lot_conflicts: [{ ...summary, reasons: ["name", "name"] }] }],
    ["a reason that is no reason name", { lot_conflicts: [{ ...summary, reasons: ["a".repeat(65)] }] }],
    [
      "a conflict giving too many reasons",
      { lot_conflicts: [{ ...summary, reasons: Array.from({ length: 33 }, (_, i) => "r".repeat(i + 1)) }] },
    ],
    ["a resolution id out of its grammar", { lot_conflicts: [{ ...summary, resolution_id: "r".repeat(65) }] }],
    ["a conflict state", { lot_conflicts: [{ ...summary, state: "closed" }] }],
    ["a conflict revision of zero", { lot_conflicts: [{ ...summary, revision: 0 }] }],
    ["a conflict card id", { lot_conflicts: [{ ...summary, card_ids: ["not an id"] }] }],
    ["a conflict merged into a number", { lot_conflicts: [{ ...summary, merged_into: 3 }] }],
    ["a conflict with a mixed-case project", { lot_conflicts: [{ ...summary, ...foreign }] }],
    ["a facts cursor going back", { facts_next: 2 }],
    ["a conflicts cursor going back", { conflicts_next: 1 }],
    ["a tombstones cursor going back", { tombstones_next: 4 }],
    ["a lot state cursor past the high-water mark", { lot_states_next: 10 }],
    ["a cursor that is not a number", { facts_next: "3" }],
  ])("%s refuses the whole page", (_, over) => {
    expect(readLotPullPage(page(over), asked, 0)).toMatchObject({ ok: false });
  });

  test("within a reading, the mark stays and the lot state cursor goes forward", () => {
    const within = (over: Partial<LotPullCursors>) =>
      readLotPullPage(page(), { ...asked, lot_states_since: 6, lot_states_high_water: 9, ...over }, 0).ok;

    expect([within({}), within({ lot_states_high_water: 8 }), within({ lot_states_since: 8 })]).toEqual([true, false, false]);
  });

  test.each<[string, number, (i: number) => unknown]>([
    ["lot_states", LOT_STATE_PAGE, (i) => ({ ...state, lot_id: `lot-${i}` })],
    ["facts", LOT_FACT_PAGE, (i) => fact(`f${i}`)],
    ["lot_conflicts", LOT_CONFLICT_PAGE, (i) => ({ ...summary, conflict_id: `c${i}` })],
    ["tombstones", LOT_TOMBSTONE_PAGE, (i) => ({ ...tombstone, lot_id: `lot-${i}` })],
  ])("%s holds the %i entries an upstream page holds at most", (name, max, entry) => {
    const holding = (count: number) =>
      readLotPullPage(page({ [name]: Array.from({ length: count }, (_, i) => entry(i)) }), asked, 0).ok;

    expect([holding(max), holding(max + 1)]).toEqual([true, false]);
  });

  test.each<[string, number]>([
    ["lot_ids", LOT_CONFLICT_LOTS_MAX],
    // Sixteen mutations of 5000 cards and 500 anchors each.
    ["card_ids", 88_000],
  ])("one conflict summary holds the %s an upstream conflict names at most", (name, max) => {
    const holding = (count: number) => {
      const ids = Array.from({ length: count }, (_, i) => `id-${i}`);
      return readLotPullPage(page({ lot_conflicts: [{ ...summary, [name]: ids }] }), asked, 0).ok;
    };

    expect([holding(max), holding(max + 1)]).toEqual([true, false]);
  });

  test("several conflict summaries hold the list bytes of an upstream page at most, and one alone any size", () => {
    const cardId = (i: number) => `${i}`.padStart(60, "c");
    const wide = (conflict_id: string, count: number, last: string[] = []) => ({
      ...summary,
      conflict_id,
      card_ids: [...Array.from({ length: count }, (_, i) => cardId(i)), ...last],
    });
    const listBytes = (s: typeof summary) =>
      [s.lot_ids, s.card_ids, s.reasons].reduce((n, entries) => n + JSON.stringify(entries).length, 0);
    const pair = (excess: number) => {
      const first = wide("c1", 33_000);
      const room = LOT_CONFLICT_PAGE_BYTES + excess - listBytes(first) - listBytes(wide("c2", 31_000));
      // An id appended to a list costs its length and three bytes.
      const more = Math.floor((room - 4) / 63);
      return [first, wide("c2", 31_000 + more, ["z".repeat(room - more * 63 - 3)])];
    };
    const holds = (lot_conflicts: unknown[]) => readLotPullPage(page({ lot_conflicts }), asked, 0).ok;
    const alone = wide("c1", 70_000);

    expect([0, 1].map((excess) => pair(excess).reduce((n, s) => n + listBytes(s), 0) - LOT_CONFLICT_PAGE_BYTES)).toEqual([
      0, 1,
    ]);
    expect(listBytes(alone)).toBeGreaterThan(LOT_CONFLICT_PAGE_BYTES);
    expect([holds(pair(0)), holds(pair(1)), holds([alone])]).toEqual([true, false, true]);
  });

  describe("the lots a page lists", () => {
    const lot = (id: string) => ({
      project_key: PROJECT,
      id,
      name: "lot",
      created_by: "deck",
      created_at: "2026-01-01T00:00:00.000Z",
      closed_at: null,
      color: null,
    });
    const next = (id: string): [string, string] => [PROJECT, id];
    const read = (over: Record<string, unknown>, cursors: LotPullCursors = asked) => {
      const result = readLotPullPage(page(over), cursors, 0);
      if (!result.ok) throw new Error(result.error);
      return result.page;
    };

    test("a list without a cursor is the whole list, and a list with one is a page after the last lot", () => {
      expect(read({})).toMatchObject({ lots: null, lots_next: null });
      expect(read({ lots: [lot("a")] })).toMatchObject({ lots: [lot("a")], lots_next: null });
      expect(read({ lots: [lot("a")], lots_next: next("a") })).toMatchObject({ lots: [lot("a")], lots_next: next("a") });
      expect(read({ lots: [lot("b"), lot("c")], lots_next: next("c") }, { ...asked, lots_after: next("a") })).toMatchObject({
        lots_next: next("c"),
      });
    });

    test("a reading replaces a whole list, appends the pages of a paged one and keeps the cursor through a page with none", () => {
      const whole: LotReading = { next: {}, states: [], lots: null, revsMode: "unknown", revs: [], revCount: 0, items: 0 };
      takeLotPage(whole, read({ lots: [lot("a")] }));
      takeLotPage(whole, read({ lots: [lot("a"), lot("b")] }));
      expect([whole.lots, whole.items, whole.next.lots_after]).toEqual([[lot("a"), lot("b")], 8, undefined]);

      const paged: LotReading = { next: {}, states: [], lots: null, revsMode: "unknown", revs: [], revCount: 0, items: 0 };
      takeLotPage(paged, read({ lots: [lot("a"), lot("b")], lots_next: next("b") }));
      takeLotPage(paged, read({}));
      expect(paged.next.lots_after, "a page with no lots leaves the cursor where it was").toEqual(next("b"));
      takeLotPage(paged, read({ lots: [lot("c")], lots_next: next("c") }));
      expect([paged.lots, paged.items, paged.next.lots_after]).toEqual([[lot("a"), lot("b"), lot("c")], 15, next("c")]);
    });

    test.each<[string, Record<string, unknown>, Partial<LotPullCursors>]>([
      ["a cursor without a list", { lots_next: next("a") }, {}],
      ["a list that is no list", { lots: {} }, {}],
      ["a paged list with no lot", { lots: [], lots_next: next("a") }, {}],
      ["a paged list with no lot, though the cursor is the one asked", { lots: [], lots_next: next("a") }, { lots_after: next("a") }],
      ["a cursor that is no pair", { lots: [lot("a")], lots_next: "a" }, {}],
      ["a cursor of three", { lots: [lot("a")], lots_next: [PROJECT, "a", "b"] }, {}],
      ["a cursor with a mixed-case project", { lots: [lot("a")], lots_next: ["github.com/Test/lot-sync", "a"] }, {}],
      ["a cursor with an id out of its grammar", { lots: [lot("a")], lots_next: [PROJECT, "not an id"] }, {}],
      ["a cursor that is not the last lot", { lots: [lot("a"), lot("b")], lots_next: next("a") }, {}],
      ["a cursor of another project than the last lot", { lots: [lot("a")], lots_next: ["github.com/test/other", "a"] }, {}],
      ["lots out of order", { lots: [lot("b"), lot("a")], lots_next: next("a") }, {}],
      ["a lot listed twice", { lots: [lot("a"), lot("a")], lots_next: next("a") }, {}],
      ["a first lot equal to the cursor asked", { lots: [lot("b")], lots_next: next("b") }, { lots_after: next("b") }],
      ["a first lot before the cursor asked", { lots: [lot("a")], lots_next: next("a") }, { lots_after: next("b") }],
      ["a lot of an earlier project than the cursor asked", { lots: [lot("z")], lots_next: next("z") }, { lots_after: ["github.com/test/lot-sync-b", "a"] }],
      ["a lot with no key", { lots: [{ name: "lot" }], lots_next: next("a") }, {}],
    ])("%s refuses the whole page", (_, over, cursors) => {
      expect(readLotPullPage(page(over), { ...asked, ...cursors }, 0)).toMatchObject({ ok: false });
    });

    test("a page of lots holds the lots an upstream page holds at most, and a whole list the bound of a reading", () => {
      const ids = (count: number) => Array.from({ length: count }, (_, i) => `lot-${String(i).padStart(7, "0")}`);
      const holding = (count: number, paged: boolean) =>
        readLotPullPage(
          page({ lots: ids(count).map(lot), ...(paged ? { lots_next: next(ids(count).at(-1)!) } : {}) }),
          asked,
          0
        ).ok;

      expect([holding(LOT_LIST_PAGE, true), holding(LOT_LIST_PAGE + 1, true)]).toEqual([true, false]);
      expect([holding(LOT_LIST_PAGE + 1, false), holding(LOT_READING_ITEMS_MAX, false)]).toEqual([true, true]);
      expect(holding(LOT_READING_ITEMS_MAX + 1, false)).toBe(false);
    });

    test("the lots of a paged page count in the bound of a reading, a whole list does not", () => {
      const lots = [lot("a"), lot("b")];
      const after = (held: number, over: Record<string, unknown>) =>
        readLotPullPage(page({ lots, ...over }), asked, held).ok;
      // The states, facts, conflicts and tombstones of the page count four.
      const room = LOT_READING_ITEMS_MAX - 4;

      expect([after(room - 2, { lots_next: next("b") }), after(room - 1, { lots_next: next("b") })]).toEqual([true, false]);
      expect(after(room, {})).toBe(true);
    });

    test("a reading lists no more lots than its budget, and says how many it would have", () => {
      const lots = [lot("a"), lot("b")];
      const max = 10;
      const read = (heldLots: number) => readLotPullPage(page({ lots, lots_next: next("b") }), asked, 0, heldLots, max);

      expect(read(max - 2).ok).toBe(true);
      expect(read(max - 1)).toEqual({ ok: false, error: expect.stringContaining(`${max + 1} lots, ${max} at most`) });
      expect(readLotPullPage(page({ lots }), asked, 0, max, max).ok, "a whole list adds nothing to a reading's pages").toBe(true);
    });

    test("the budget of a reading fits the pages of a pass, with the page that closes it", () => {
      expect(LOT_READING_LOTS_MAX / LOT_LIST_PAGE + 1).toBeLessThanOrEqual(LOT_READING_PAGES_MAX);
    });
  });

  test("a reading counts the entries of its pages and takes no more than its bound", () => {
    const first = readLotPullPage(page(), asked, 0);
    if (!first.ok) throw new Error(first.error);
    const reading: LotReading = { next: {}, states: [], lots: null, revsMode: "unknown", revs: [], revCount: 0, items: 0 };
    takeLotPage(reading, first.page);
    takeLotPage(reading, first.page);

    expect(reading).toEqual({
      next: { lot_states_since: 7, lot_states_high_water: 9 },
      states: [...first.page.lot_states, ...first.page.lot_states],
      lots: null,
      revsMode: "unknown",
      revs: [],
      revCount: 0,
      items: 8,
    });
    const after = (held: number) => readLotPullPage(page(), asked, held).ok;
    expect([after(LOT_READING_ITEMS_MAX - 4), after(LOT_READING_ITEMS_MAX - 3), after(Number.NaN)]).toEqual([
      true,
      false,
      false,
    ]);
  });

  describe("queue revisions of a page", () => {
    const revs = (...ids: string[]) => ({ [PROJECT]: Object.fromEntries(ids.map((id, i) => [id, i + 1])) });
    const next = (id: string): [string, string] => [PROJECT, id];
    const read = (over: Record<string, unknown>, cursors: LotPullCursors = asked) => {
      const result = readLotPullPage(page(over), cursors, 0);
      if (!result.ok) throw new Error(result.error);
      return result.page;
    };
    const fresh = (): LotReading => ({ next: {}, states: [], lots: null, revsMode: "unknown", revs: [], revCount: 0, items: 0 });

    test("a list beside queue_revs is the whole list, and a list without it is a slice whose greatest entry the cursor names", () => {
      expect(read({})).toMatchObject({ lot_queue_revs: undefined, lot_queue_revs_next: null, lot_queue_revs_kind: "none" });
      expect(read({ lot_queue_revs: revs("a", "b"), queue_revs: {} })).toMatchObject({
        lot_queue_revs: revs("a", "b"),
        lot_queue_revs_next: null,
        lot_queue_revs_kind: "whole",
      });
      expect(read({ lot_queue_revs: revs("a", "b"), lot_queue_revs_next: next("b") })).toMatchObject({
        lot_queue_revs_next: next("b"),
        lot_queue_revs_kind: "paged",
      });
      expect(read({ lot_queue_revs: {} }), "the first slice of an upstream with no state is empty and names no cursor").toMatchObject({
        lot_queue_revs_next: null,
        lot_queue_revs_kind: "paged",
      });
      expect(read({ lot_queue_revs_high_water: 6 }, { ...asked, lot_revs_high_water: 6 })).toMatchObject({
        lot_queue_revs_high_water: 6,
      });
      expect(
        read({ lot_queue_revs: { [PROJECT]: { b: 1, a: 2 } }, lot_queue_revs_next: next("b") }),
        "an object keeps no order, so the greatest entry is the last one"
      ).toMatchObject({ lot_queue_revs_next: next("b") });
      expect(
        read({ lot_queue_revs: revs("c", "d"), lot_queue_revs_next: next("d") }, { ...asked, lot_revs_after: next("b") })
      ).toMatchObject({ lot_queue_revs_next: next("d") });
    });

    test.each<[string, Record<string, unknown>, Partial<LotPullCursors>]>([
      ["a cursor without a list", { lot_queue_revs_next: next("a") }, {}],
      ["a paged list that is no object", { lot_queue_revs: [], lot_queue_revs_next: next("a") }, {}],
      ["a paged list with no entry", { lot_queue_revs: {}, lot_queue_revs_next: next("a") }, {}],
      ["a paged project with no lot", { lot_queue_revs: { [PROJECT]: {} }, lot_queue_revs_next: next("a") }, {}],
      ["a cursor that is no pair", { lot_queue_revs: revs("a"), lot_queue_revs_next: "a" }, {}],
      ["a cursor that is not the greatest entry", { lot_queue_revs: revs("a", "b"), lot_queue_revs_next: next("a") }, {}],
      ["a cursor of another project than the greatest entry", { lot_queue_revs: revs("a"), lot_queue_revs_next: ["github.com/test/other", "a"] }, {}],
      ["an entry equal to the cursor asked", { lot_queue_revs: revs("b"), lot_queue_revs_next: next("b") }, { lot_revs_after: next("b") }],
      ["an entry before the cursor asked", { lot_queue_revs: revs("a"), lot_queue_revs_next: next("a") }, { lot_revs_after: next("b") }],
      ["a project key out of its grammar", { lot_queue_revs: { "Not A Key": { a: 1 } }, lot_queue_revs_next: ["Not A Key", "a"] }, {}],
      ["a lot id out of its grammar", { lot_queue_revs: revs("not an id"), lot_queue_revs_next: next("not an id") }, {}],
      ["a whole list beside a cursor", { lot_queue_revs: revs("a"), queue_revs: {}, lot_queue_revs_next: next("a") }, {}],
      ["a slice of entries that names no cursor", { lot_queue_revs: revs("a") }, {}],
      ["an empty slice past the cursor asked", { lot_queue_revs: {} }, { lot_revs_after: next("a") }],
      ["a high-water mark that moved within the reading", { lot_queue_revs_high_water: 7 }, { lot_revs_high_water: 6 }],
      ["a high-water mark that is no count", { lot_queue_revs_high_water: -1 }, {}],
    ])("%s refuses the whole page", (_, over, cursors) => {
      expect(readLotPullPage(page(over), { ...asked, ...cursors }, 0)).toMatchObject({ ok: false });
    });

    test("a reading keeps the way it first took the revisions: slices after a whole list and a whole list after slices are refused", () => {
      const slice = { lot_queue_revs: revs("a"), lot_queue_revs_next: next("a") };
      const whole = { lot_queue_revs: revs("a", "b"), queue_revs: {} };
      const takes = (over: Record<string, unknown>, mode: LotReading["revsMode"]) =>
        readLotPullPage(page(over), asked, 0, 0, undefined, 0, undefined, mode).ok;

      expect([takes(slice, "unknown"), takes(slice, "paged"), takes(slice, "whole")]).toEqual([true, true, false]);
      expect([takes(whole, "unknown"), takes(whole, "whole"), takes(whole, "paged")]).toEqual([true, true, false]);
      expect([takes({}, "paged"), takes({}, "whole")], "a page with no revisions fits either").toEqual([true, true]);

      const reading = fresh();
      takeLotPage(reading, read(slice));
      expect(reading.revsMode).toBe("paged");
      takeLotPage(reading, read({}));
      expect(reading.revsMode, "a page with none leaves the way as it was").toBe("paged");
    });

    test("a whole list is bounded as the revisions of a reading, alone since it replaces the one before", () => {
      const max = 10;
      const ids = (count: number) => Array.from({ length: count }, (_, i) => `lot-${String(i).padStart(3, "0")}`);
      const takes = (count: number, heldRevs: number) =>
        readLotPullPage(page({ lot_queue_revs: revs(...ids(count)), queue_revs: {} }), asked, 0, 0, undefined, heldRevs, max).ok;

      expect([takes(max, 0), takes(max + 1, 0), takes(max, max)]).toEqual([true, false, true]);
    });

    test("a slice holds LOT_REVS_PAGE entries at most", () => {
      const ids = (count: number) => Array.from({ length: count }, (_, i) => `lot-${String(i).padStart(7, "0")}`);
      const holding = (count: number) =>
        readLotPullPage(page({ lot_queue_revs: revs(...ids(count)), lot_queue_revs_next: next(ids(count).at(-1)!) }), asked, 0).ok;

      expect([holding(LOT_REVS_PAGE), holding(LOT_REVS_PAGE + 1)]).toEqual([true, false]);
    });

    test("a reading lists no more revisions than its budget, a whole list adding nothing to it", () => {
      const max = 10;
      const read = (heldRevs: number) =>
        readLotPullPage(page({ lot_queue_revs: revs("a", "b"), lot_queue_revs_next: next("b") }), asked, 0, 0, undefined, heldRevs, max);

      expect(read(max - 2).ok).toBe(true);
      expect(read(max - 1)).toEqual({ ok: false, error: expect.stringContaining(`${max + 1} queue revisions, ${max} at most`) });
      expect(readLotPullPage(page({ lot_queue_revs: revs("a", "b"), queue_revs: {} }), asked, 0, 0, undefined, max, max).ok).toBe(true);
      expect(LOT_READING_REVS_MAX / LOT_REVS_PAGE + 1).toBeLessThanOrEqual(LOT_READING_PAGES_MAX);
    });

    test("a reading replaces a whole list, appends the slices of a paged one and keeps the cursor through a page with none", () => {
      const whole = fresh();
      takeLotPage(whole, read({ lot_queue_revs: revs("a"), queue_revs: {} }));
      takeLotPage(whole, read({ lot_queue_revs: revs("a", "b"), queue_revs: {} }));
      expect([whole.revs, whole.revCount, whole.items, whole.next.lot_revs_after]).toEqual([[revs("a", "b")], 0, 8, undefined]);

      const paged = fresh();
      takeLotPage(paged, read({ lot_queue_revs: revs("a", "b"), lot_queue_revs_next: next("b"), lot_queue_revs_high_water: 9 }));
      takeLotPage(paged, read({}));
      expect(paged.next.lot_revs_after, "a page with no revisions leaves the cursor where it was").toEqual(next("b"));
      expect(paged.next.lot_revs_high_water, "and the high-water mark").toBe(9);
      takeLotPage(paged, read({ lot_queue_revs: revs("c"), lot_queue_revs_next: next("c") }));
      expect([paged.revs, paged.revCount, paged.items, paged.next.lot_revs_after, paged.next.lot_revs_high_water]).toEqual([
        [revs("a", "b"), revs("c")],
        3,
        15,
        next("c"),
        9,
      ]);
    });

    test("the slices of a reading join into one list, a whole one stays as written and a lot listed twice is named", () => {
      expect(mergeLotQueueRevs([])).toBeUndefined();
      expect(mergeLotQueueRevs([revs("a")])).toEqual(revs("a"));
      expect(mergeLotQueueRevs([revs("a", "b"), { [PROJECT]: { c: 3 }, "github.com/test/other": { a: 1 } }])).toEqual({
        [PROJECT]: { a: 1, b: 2, c: 3 },
        "github.com/test/other": { a: 1 },
      });
      expect(mergeLotQueueRevs([revs("a"), revs("a")])).toEqual(expect.stringContaining("listed twice"));
      expect(Object.getPrototypeOf(mergeLotQueueRevs([revs("a"), revs("b")]))).toBeNull();
    });
  });
});

describe("linked lots", () => {
  test("a transfer ties its two lots, and a later one the third, in any order, leaving the others", () => {
    const mutations = [{ lot_ids: ["b", "c"] }, { lot_ids: ["a", "b"] }, { lot_ids: ["d"] }, { lot_ids: ["e", "f"] }];

    expect(linkedLots(mutations, ["a"])).toEqual(["a", "b", "c"]);
    expect(linkedLots(mutations, ["d"])).toEqual(["d"]);
  });
});

type Elsewhere = [string, string | null, string | null][];

/** The envelope a gesture on these lots would journal. */
function written(lots: LotGestureLot[], elsewhere: Elsewhere = []): AutonomousDelta {
  const { meta, ops } = lotGestureDelta(lots, new Map(elsewhere.map(([id, from, to]) => [id, { from, to }])));
  const touched = [...new Set([...lotQueueDeltaLots(ops), ...meta.map((change) => change.lot_id)])];
  return {
    lots: lots
      .filter((entry) => touched.includes(entry.lot_id))
      .map(({ lot_id, before }) => ({
        lot_id,
        base: before === null ? { kind: "new" as const } : known(before),
        execution_refs: [],
      })),
    default_queue: touched.includes("default") ? {} : null,
    meta,
    ops,
  };
}

const parses = (delta: AutonomousDelta) => parseAutonomousDelta(wireDeltaLots(delta), delta.meta, delta.ops);

/** What the mutation makes of each lot, replayed over its bases. */
function replayed(delta: AutonomousDelta) {
  const proposal = proposeLots(delta, null);
  if (!proposal.ok) throw new Error(JSON.stringify(proposal));
  return Object.fromEntries(proposal.lots);
}

describe("settling a version 3 mutation", () => {
  const answered = { lot_id: "one", upstream_rev: 7, queue_rev: 2, snapshot: snap({ name: "accepted" }) };
  const receipt = (over: Record<string, unknown> = {}) => ({
    mutation_id: "mutation-1",
    payload_hash: "h",
    outcome: "merged",
    lots: [answered],
    default_queue_rev: 5,
    items: [],
    replayed: false,
    ...over,
  });
  const read = (raw: unknown, writesDefault = true) => readLotMutationReceipt(raw, "mutation-1", ["one"], writesDefault);

  test("a receipt gives the accepted state of each lot written, and a conflict gives its id and no state", () => {
    expect(read(receipt())).toEqual({
      ok: true,
      receipt: {
        outcome: "merged",
        conflict_id: null,
        accepted: new Map([["one", { upstream_rev: 7, snapshot: answered.snapshot }]]),
        default_queue_rev: 5,
        items: [],
      },
    });
    expect(read(receipt({ outcome: "conflict", conflict_id: "conflict-1", default_queue_rev: undefined }), false)).toEqual({
      ok: true,
      receipt: { outcome: "conflict", conflict_id: "conflict-1", accepted: new Map(), default_queue_rev: null, items: [] },
    });
  });

  test("a receipt gives a default revision exactly when the mutation writes the default queue", () => {
    const without = receipt({ default_queue_rev: undefined });
    const conflict = receipt({ outcome: "conflict", conflict_id: "conflict-1" });
    expect([read(without).ok, read(receipt(), false).ok, read(conflict, false).ok]).toEqual([false, false, false]);
    expect([read(without, false).ok, read(conflict).ok]).toEqual([true, true]);
  });

  test.each<[string, unknown]>([
    ["no body", null],
    ["another mutation", receipt({ mutation_id: "mutation-2" })],
    ["an unknown outcome", receipt({ outcome: "elsewhere" })],
    ["a lot left out", receipt({ lots: [] })],
    ["another lot in place of the one written", receipt({ lots: [{ ...answered, lot_id: "two" }] })],
    ["a lot listed twice", receipt({ lots: [answered, answered] })],
    ["a revision that is no count", receipt({ lots: [{ ...answered, upstream_rev: -1 }] })],
    ["an absent lot", receipt({ lots: [{ ...answered, snapshot: null }] })],
    ["a snapshot with another key", receipt({ lots: [{ ...answered, snapshot: { ...answered.snapshot, extra: 1 } }] })],
    ["a default revision that is no count", receipt({ default_queue_rev: "5" })],
    ["cards that are no list", receipt({ items: {} })],
    ["a conflict without its id", receipt({ outcome: "conflict" })],
  ])("a receipt with %s is not acted on", (_, raw) => {
    expect(read(raw)).toMatchObject({ ok: false });
  });

  test("the delay before a resend doubles from one pass and stops growing", () => {
    expect([1, 2, 3, 6, 7, 8, 5000].map(lotSendDelayPasses)).toEqual([1, 2, 4, 32, 64, 64, 64]);
  });

  const renamed = (name: string, before: LotSnapshot, ops: AutonomousDelta["ops"] = []): AutonomousDelta => ({
    lots: [{ lot_id: "one", base: known(before, 3), execution_refs: [] }],
    default_queue: { expected_queue_rev: 1 },
    meta: [{ op: "rename", lot_id: "one", name }],
    ops,
  });

  const open = (...deltas: AutonomousDelta[]) => deltas.map((delta) => ({ delta, blocked: false }));

  test("later mutations take the accepted lot and then each other as base, at the answered default revision", () => {
    const accepted = snap({ name: "accepted", color: 2 });
    const stale = snap();

    const { rebased, proposals, failed } = rebaseLotDeltas(
      new Map([["one", { upstream_rev: 7, snapshot: accepted }]]),
      open(renamed("second", stale), renamed("third", { ...stale, name: "second" })),
      9
    );

    expect(rebased.map((delta) => [delta!.lots[0]!.base, delta!.default_queue])).toEqual([
      [known(accepted, 7), { expected_queue_rev: 9 }],
      [known({ ...accepted, name: "second" }, 7), { expected_queue_rev: 9 }],
    ]);
    expect([proposals.get("one"), failed]).toEqual([{ ...accepted, name: "third" }, []]);
  });

  /** A rename of one lot alone, off the default queue. */
  const apart = (lot_id: string, name: string): AutonomousDelta => ({
    lots: [{ lot_id, base: known(snap(), 3), execution_refs: [] }],
    default_queue: null,
    meta: [{ op: "rename", lot_id, name }],
    ops: [],
  });
  const gone = (): AutonomousDelta => ({
    ...apart("one", "unreplayable"),
    ops: [{ op: "place", ids: ["x"], at: "end", lot_id: "one" }],
  });

  test("one that does not replay stops what shares a lot with it, and nothing else", () => {
    const accepted = snap({ members: ["y"], waves: [["y"]] });

    const { rebased, proposals, failed, stuck } = rebaseLotDeltas(
      new Map([["one", { upstream_rev: 7, snapshot: accepted }]]),
      open(renamed("second", snap()), gone(), apart("one", "behind"), apart("two", "free")),
      null
    );

    expect([rebased.map((delta) => delta?.default_queue), failed, [...stuck]]).toEqual([
      [{ expected_queue_rev: 1 }, undefined, undefined, null],
      [1],
      ["one"],
    ]);
    expect([proposals.get("one"), proposals.get("two")?.name]).toEqual([{ ...accepted, name: "second" }, "free"]);
  });

  test("a blocked one is not rewritten, nor what shares a lot with it", () => {
    const { rebased, failed, stuck } = rebaseLotDeltas(
      new Map(),
      [{ delta: apart("one", "blocked"), blocked: true }, ...open(apart("one", "behind"), apart("two", "free"))],
      null
    );

    expect([rebased.map((delta) => delta !== null), failed, [...stuck]]).toEqual([[false, false, true], [], ["one"]]);
  });
});

describe("a lot gesture as a mutation", () => {
  const created: LotGestureLot = { lot_id: "made", before: null, after: snap({ members: ["x"], waves: [] }) };
  const reordered: LotGestureLot = { lot_id: "one", before: snap(), after: snap({ waves: [["x", "y"]] }) };
  const source: LotGestureLot = { lot_id: "one", before: snap(), after: snap({ members: ["y"], waves: [["y"]] }) };
  const target: LotGestureLot = {
    lot_id: "two",
    before: snap({ members: ["z"], waves: [["z"]] }),
    after: snap({ members: ["x", "z"], waves: [["z"]] }),
  };
  // The card a closure keeps is a terminal one, which no wave holds.
  const shut: LotGestureLot = {
    lot_id: "one",
    before: snap({ waves: [["x"]] }),
    after: closed({ name: "renamed", members: ["y"], waves: [] }),
  };
  const unseen: LotGestureLot = {
    lot_id: "one",
    before: snap(),
    after: snap({ members: ["w", "x", "y"], waves: [["x"], ["w"], ["y"]] }),
  };

  test.each<[string, LotGestureLot[], Elsewhere]>([
    ["a creation holding a card brought from the default queue", [created], [["x", "default", "made"]]],
    ["a new order", [reordered], []],
    ["a transfer", [source, target], [["x", "one", "two"]]],
    ["a renaming closure that releases a card", [shut], [["x", "one", null]]],
    ["a card the earlier snapshot never showed", [unseen], []],
    ["a card said to come from the lot that never showed it", [unseen], [["w", "one", "one"]]],
  ])("%s replays over what it was seen on", (_, lots, elsewhere) => {
    const delta = written(lots, elsewhere);

    expect(parses(delta)).toMatchObject({ ok: true });
    expect(replayed(delta)).toEqual(Object.fromEntries(lots.map((entry) => [entry.lot_id, entry.after])));
  });

  test("a transfer is one move, and a closure is its change beside the move of the released cards", () => {
    expect(written([source, target], [["x", "one", "two"]]).ops).toEqual([
      { op: "move_members", ids: ["x"], from: "one", to: "two" },
    ]);
    const closing = written([shut], [["x", "one", null]]);
    expect([closing.meta.map((change) => change.op), closing.ops]).toEqual([
      ["rename", "close"],
      [{ op: "move_members", ids: ["x"], from: "one", to: null }],
    ]);
  });

  test("a gesture that changes nothing writes nothing", () => {
    expect(lotGestureDelta([{ lot_id: "one", before: snap(), after: snap() }], new Map())).toEqual({ meta: [], ops: [] });
  });

  test("a move between the default queue and no lot is written without any named lot", () => {
    expect(written([], [["x", null, "default"]])).toEqual({
      lots: [],
      default_queue: {},
      meta: [],
      ops: [{ op: "move_members", ids: ["x"], from: null, to: "default" }],
    });
  });

  test("joined mutations keep the first base of each lot, the creation and the first default revision", () => {
    const first = { ...written([created], [["x", "default", "made"]]), default_queue: { expected_queue_rev: 4 } };
    const renamed = { lot_id: "made", before: created.after, after: { ...created.after, name: "renamed" } };
    const second = { ...written([renamed]), default_queue: { expected_queue_rev: 9 } };

    const merged = mergeLotDeltas([first, { ...second, ops: [{ op: "clear", lot_id: "default" }] }])!;

    expect([merged.lots, merged.default_queue, merged.meta.map((change) => change.op)]).toEqual([
      first.lots,
      { expected_queue_rev: 4 },
      ["create", "rename"],
    ]);
    expect(parses(merged)).toMatchObject({ ok: true });
  });

  test("two mutations past 500 changes together are not joined", () => {
    const renames = (count: number): AutonomousDelta => ({
      ...written([{ lot_id: "one", before: snap(), after: snap({ name: "renamed" }) }]),
      meta: Array.from({ length: count }, () => ({ op: "rename" as const, lot_id: "one", name: "renamed" })),
    });

    expect([mergeLotDeltas([renames(250), renames(250)]) === null, mergeLotDeltas([renames(250), renames(251)])]).toEqual([
      false,
      null,
    ]);
  });

  test("a pending default queue mutation first brings in the cards it ranks from outside the queue", () => {
    const ops: QueueDeltaOp[] = [
      { op: "place", ids: ["new"], at: "end" },
      { op: "join", ids: ["queued"], anchor: "new" },
      { op: "remove", ids: ["gone"] },
    ];
    const delta = defaultQueueDelta(ops, new Set(["new", "gone"]), 3);

    expect(delta).toEqual({
      lots: [],
      default_queue: { expected_queue_rev: 3 },
      meta: [],
      ops: [
        { op: "move_members", ids: ["new"], from: null, to: "default" },
        ...ops.map((op) => ({ ...op, lot_id: "default" })),
      ],
    });
    expect(parses(delta)).toMatchObject({ ok: true });
    expect(defaultQueueDelta([{ op: "clear" }], new Set(), null).default_queue).toEqual({});
  });
});

describe("what the held facts tell of executions", () => {
  const of = (execution_ref: string, origin_broker_id = "broker-a") => ({
    ...base,
    origin_broker_id,
    fact_id: "f",
    execution_ref,
  });
  const key = (card_id: string, operation_id = "op-1", origin_broker_id = "broker-a", operator_id = "operator-secret") => ({
    origin_broker_id,
    operator_id,
    operation_id,
    card_id,
  });
  const opened = (ref: string, origin?: string): LotFact => ({ ...start("f", ref), ...of(ref, origin), payload: { epoch: 1 } });
  const sent = (ref: string, card_id: string, operation_id = "op-1", operator_id = "operator-secret"): LotFact => ({
    ...of(ref),
    kind: "send",
    payload: { card_id, operation_id, operator_id },
  });
  const claimed = (ref: string, card_id: string, operation_id = "op-1"): LotFact => ({
    ...of(ref),
    kind: "claim",
    payload: key(card_id, operation_id),
  });
  const settled = (ref: string, ...sends: ReturnType<typeof key>[]): LotFact => ({ ...of(ref), kind: "settle", payload: { sends } });
  const interrupted = (ref: string, reason: "run-ended" | "controller-gone"): LotFact => ({
    ...of(ref),
    kind: "interrupt",
    payload: { reason },
  });
  const ended = (ref: string): LotFact => ({ ...of(ref), kind: "close", payload: {} });

  const row = (seq: number, fact: LotFact | null, over: Partial<HeldLotFact> = {}): HeldLotFact => ({
    seq,
    fact,
    written_here: false,
    relayed_by: null,
    received_at: null,
    ...over,
  });
  const told = (...facts: LotFact[]) => foldLotEffects(facts.map((fact, i) => row(i + 1, fact)), new Map(), 0);
  const cards = (count: number) => Array.from({ length: count }, (_, i) => `card-${i}`);
  const running = (ref: string, count: number) => cards(count).map((card) => sent(ref, card));
  const line = (card_id: string, operation_id: string, claim: boolean, settle: boolean) => ({
    card_id,
    operation_id,
    claimed: claim,
    settled: settle,
  });

  test("two sends of one card are two entries, a claim or a settlement marks the send it names alone, unsettled first", () => {
    const effects = told(
      sent("run", "x", "op-1"),
      sent("run", "x", "op-2"),
      sent("run", "x", "op-1", "operator-other"),
      claimed("run", "x", "op-2"),
      settled("run", key("x", "op-1")),
      claimed("run", "y")
    );

    expect(effects.executions[0]!.sends).toEqual([
      line("x", "op-2", true, false),
      line("x", "op-1", false, false),
      line("y", "op-1", true, false),
      line("x", "op-1", false, true),
    ]);
    expect([effects.executions[0]!.sends_total, effects.unreadable]).toEqual([4, 0]);
    expect(JSON.stringify(effects)).not.toContain("operator-");
  });

  test("a close outweighs an interruption and keeps its reason; open executions come first, then the latest heard of", () => {
    const effects = told(
      opened("stopped"),
      opened("going"),
      opened("over"),
      interrupted("stopped", "run-ended"),
      interrupted("over", "controller-gone"),
      ended("over")
    );

    expect(effects.executions.map((e) => [e.execution_ref, e.state, e.interrupt_reason, e.last_fact.kind, e.last_fact.seq])).toEqual([
      ["stopped", "interrupted", "run-ended", "interrupt", 4],
      ["going", "running", null, "start", 2],
      ["over", "closed", "controller-gone", "close", 6],
    ]);
  });

  test("two origins naming one execution are two entries, each with its own sends, relay, date and controller", () => {
    const effects = foldLotEffects(
      [
        row(3, opened("run"), { written_here: true }),
        row(4, opened("run", "broker-b"), { relayed_by: "replica-first-01" }),
        row(7, settled("run", key("x")), { written_here: true, received_at: "2026-03-01T00:00:00.000Z" }),
        row(9, { ...settled("run", key("z")), origin_broker_id: "broker-b" }, { relayed_by: "replica-second-2" }),
      ],
      new Map([["run", "peer-here"]]),
      0
    );

    expect(effects.executions).toMatchObject([
      { origin_broker_id: "broker-b", controller: null, relayed_by: "replica-first-01", state: "running", sends: [] },
      {
        origin_broker_id: "broker-a",
        controller: "peer-here",
        relayed_by: null,
        sends: [line("x", "op-1", false, true)],
        last_fact: { kind: "settle", seq: 7, received_at: "2026-03-01T00:00:00.000Z" },
      },
    ]);
    // The settlement of broker-b names a send of broker-a.
    expect([effects.executions_total, effects.facts_seq, effects.unreadable]).toEqual([2, 9, 1]);
  });

  test("one execution ref of one origin under two lots makes two entries, read back as two", () => {
    const effects = told(opened("run"), { ...sent("run", "x"), lot_id: "two" });

    expect(effects.executions.map((e) => [e.lot_id, e.sends_total])).toEqual([
      ["two", 1],
      ["one", 0],
    ]);
    expect(readLotEffects(structuredClone(effects))).toEqual(effects);
  });

  test("unservable facts, facts naming a send out of grammar and waiting rows are counted, and the first move the number", () => {
    const longest = "o".repeat(128);
    const effects = foldLotEffects(
      [
        row(1, sent("run", "x", longest)),
        row(2, sent("run", "no card")),
        row(3, sent("run", "x", `${longest}o`)),
        row(4, settled("run", key("a b"), key("c d"), key("y", "op 2"), key("z"))),
        row(8, null),
      ],
      new Map(),
      5
    );

    expect([effects.unreadable, effects.facts_seq]).toEqual([9, 8]);
    expect(effects.executions[0]!.sends).toEqual([line("x", longest, false, false), line("z", "op-1", false, true)]);
    expect(foldLotEffects([], new Map(), 0)).toEqual({ facts_seq: 0, unreadable: 0, executions_total: 0, executions: [] });
  });

  test("32 executions and 32 sends of each are listed, every total counted before the cut", () => {
    const wideRun = told(...running("run", 33), settled("run", key("card-0")));
    const [only] = wideRun.executions;
    expect([only!.sends_total, only!.sends.length, only!.sends.at(-1)!.card_id]).toEqual([33, 32, "card-32"]);
    expect(told(...running("run", 32)).executions[0]!.sends).toHaveLength(32);

    const many = told(...cards(33).map((ref) => opened(ref)));
    expect([many.executions_total, many.executions.length, many.executions.at(-1)!.execution_ref]).toEqual([33, 32, "card-1"]);
  });

  test("256 sends are listed across the executions, taken in their order", () => {
    const effects = told(...cards(10).flatMap((ref) => running(ref, 30)));

    expect(effects.executions.map((e) => e.sends.length)).toEqual([30, 30, 30, 30, 30, 30, 30, 30, 16, 0]);
    expect(effects.executions.map((e) => e.sends_total)).toEqual(Array(10).fill(30));
    expect(readLotEffects(structuredClone(effects))).toEqual(effects);
  });

  test("served effects read back as folded, and any value outside the grammar or the bounds refuses them whole", () => {
    const effects = foldLotEffects(
      [
        row(1, opened("run"), { written_here: true }),
        row(2, sent("run", "x"), { written_here: true, received_at: "2026-03-01T00:00:00.000Z" }),
        row(3, interrupted("other", "run-ended"), { relayed_by: "replica-first-01" }),
      ],
      new Map([["run", "peer-here"]]),
      1
    );
    expect(readLotEffects(structuredClone(effects))).toEqual(effects);
    expect(readLotEffects({ ...effects, executions: [], executions_total: 0 }).executions).toEqual([]);

    type Loose = Record<string, any>;
    const spoiled = (spoil: (all: Loose, run: Loose) => void) => () => {
      const copy = structuredClone(effects) as Loose;
      spoil(copy, copy.executions.find((e: Loose) => e.execution_ref === "run"));
      return readLotEffects(copy);
    };
    const listing = (sends: number[]) => () => {
      const executions = sends.map((count, i) => ({ ...told(...running("run", count)).executions[0]!, execution_ref: `run-${i}` }));
      return readLotEffects({ facts_seq: 1, unreadable: 0, executions_total: sends.length, executions });
    };
    const full: number[] = Array(8).fill(32);
    const refused: [string, () => unknown][] = [
      ["nothing", () => readLotEffects(null)],
      ["an unknown key", spoiled((all) => (all.extra = 1))],
      ["an operator on an execution", spoiled((_, run) => (run.operator_id = "o"))],
      ["a run on a send", spoiled((_, run) => (run.sends[0].run_ref = "r"))],
      ["an unknown key of the last fact", spoiled((_, run) => (run.last_fact.extra = 1))],
      ["a negative number", spoiled((all) => (all.facts_seq = -1))],
      ["a count that is no number", spoiled((all) => (all.unreadable = Number.NaN))],
      ["a count that is a text", spoiled((all) => (all.executions_total = "2"))],
      ["a total over its list", spoiled((all) => (all.executions_total = 3))],
      ["a total under its list", spoiled((all) => (all.executions_total = 1))],
      ["executions that are no list", spoiled((all) => (all.executions = {}))],
      ["an entry twice", spoiled((all, run) => (all.executions = [run, run]))],
      ["33 executions", listing(Array(33).fill(1))],
      ["257 sends", listing([...full, 1])],
      ["a send total under its list", spoiled((_, run) => (run.sends_total = 0))],
      ["33 sends", spoiled((_, run) => ((run.sends_total = 33), (run.sends = Array(33).fill(run.sends[0]))))],
      ["a send total that is no number", spoiled((_, run) => (run.sends_total = Number.NaN))],
      ["the default queue", spoiled((_, run) => (run.lot_id = "default"))],
      ["an execution ref", spoiled((_, run) => (run.execution_ref = "a b"))],
      ["an origin", spoiled((_, run) => (run.origin_broker_id = "short"))],
      ["a relay", spoiled((_, run) => (run.relayed_by = "No One"))],
      ["a controller", spoiled((_, run) => (run.controller = 5))],
      ["a state", spoiled((_, run) => (run.state = "paused"))],
      ["a reason", spoiled((_, run) => (run.interrupt_reason = "toString"))],
      ["a card", spoiled((_, run) => (run.sends[0].card_id = "a b"))],
      ["an operation", spoiled((_, run) => (run.sends[0].operation_id = "o".repeat(129)))],
      ["a claim", spoiled((_, run) => (run.sends[0].claimed = "true"))],
      ["a settlement", spoiled((_, run) => delete run.sends[0].settled)],
      ["no last fact", spoiled((_, run) => (run.last_fact = null))],
      ["a kind", spoiled((_, run) => (run.last_fact.kind = "resume"))],
      ["a fact number of 0", spoiled((_, run) => (run.last_fact.seq = 0))],
      ["a date", spoiled((_, run) => (run.last_fact.received_at = "2026-03-01"))],
    ];
    for (const [what, read] of refused) expect(read, what).toThrow(TypeError);
    expect(listing(full)).not.toThrow();
  });

  test("effects listing fewer sends than a total and the room left allow, in the order served, are refused whole", () => {
    const effects = told(...cards(10).flatMap((ref) => running(ref, 30)));
    const altered = (alter: (executions: typeof effects.executions) => void) => () => {
      const copy = structuredClone(effects);
      alter(copy.executions);
      return readLotEffects(copy);
    };

    expect(altered(() => {})).not.toThrow();
    expect(altered((all) => all[0]!.sends.pop())).toThrow(TypeError);
    expect(altered((all) => all[8]!.sends.pop())).toThrow(TypeError);
    expect(altered((all) => all.reverse())).toThrow(TypeError);
  });

  test("a conflict detail says its effects, why they are omitted, or neither, and never both", () => {
    const effects = told(opened("run"));
    expect(readLotEffectsPart({})).toEqual({});
    expect(readLotEffectsPart(structuredClone({ effects, other: 1 }))).toEqual({ effects });
    for (const effects_omitted of ["facts_over_limit", "facts_over_bytes"]) {
      expect(readLotEffectsPart({ effects_omitted }) as unknown).toEqual({ effects_omitted });
    }

    for (const raw of [
      { effects, effects_omitted: "facts_over_limit" },
      { effects: null },
      { effects_omitted: null },
      { effects_omitted: "facts_over_time" },
      { effects_omitted: "toString" },
    ]) {
      expect(() => readLotEffectsPart(raw), JSON.stringify(raw)).toThrow(TypeError);
    }
  });

  test("a list of card places longer than a conflict can cite is refused before any entry is read", () => {
    const places = Array.from({ length: LOT_CONFLICT_CARD_PLACES_MAX + 1 }, (_, n) => ({
      card_id: `card-${n}`,
      lot_id: null,
      queue: null,
      terminal: false,
    }));
    const bound = `card_places holds ${places.length} entries, ${LOT_CONFLICT_CARD_PLACES_MAX} at most`;

    expect(() => readLotCardPlacesPart({ card_places: places })).toThrow(bound);
    expect(() => readLotCardPlacesPart({ card_places: places.map(() => null) })).toThrow(bound);
    expect(readLotCardPlacesPart({ card_places: places.slice(1) }).card_places).toHaveLength(LOT_CONFLICT_CARD_PLACES_MAX);
  });

  test("a conflict detail lists the places of cards or none, and one entry out of grammar refuses the list", () => {
    const held = { card_id: "card-1", lot_id: "lot-1", queue: 2, terminal: false };
    const loose = { card_id: "card-2", lot_id: null, queue: null, terminal: true };
    const queued = { card_id: "card-3", lot_id: "default", queue: 1, terminal: false };
    const card_places = [held, loose, queued];
    expect(readLotCardPlacesPart({})).toEqual({});
    expect(readLotCardPlacesPart(structuredClone({ card_places, other: 1 }))).toEqual({ card_places });
    expect(readLotCardPlacesPart({ card_places: [] })).toEqual({ card_places: [] });

    for (const raw of [
      null,
      {},
      [null],
      [{ ...held, operator_id: "operator" }],
      [{ ...held, card_id: "no id" }],
      [{ ...held, lot_id: "" }],
      [{ ...held, lot_id: undefined }],
      [{ ...held, queue: 0 }],
      [{ ...held, queue: 1.5 }],
      [{ ...held, queue: Number.NaN }],
      [{ ...held, queue: "2" }],
      [{ ...held, terminal: 0 }],
      [held, loose, { ...held, lot_id: null }],
    ]) {
      expect(() => readLotCardPlacesPart({ card_places: raw }), JSON.stringify(raw)).toThrow(TypeError);
    }
  });

  test("a conflict detail serves the default queue at the revision it names, why it is omitted, or neither, and never both", () => {
    const default_queue = { rev: 4, waves: [["card-1", "card-2"], ["card-3"]] };
    expect(readLotDefaultQueuePart({})).toEqual({});
    expect(readLotDefaultQueuePart(structuredClone({ default_queue, default_queue_rev: 4, other: 1 }))).toEqual({ default_queue });
    const empty = { rev: 0, waves: [] };
    expect(readLotDefaultQueuePart({ default_queue: empty, default_queue_rev: 0 })).toEqual({ default_queue: empty });
    expect(readLotDefaultQueuePart({ default_queue_omitted: "queue_over_limit" }) as unknown).toEqual({
      default_queue_omitted: "queue_over_limit",
    });

    for (const raw of [
      { default_queue, default_queue_rev: 5 },
      { default_queue },
      { default_queue, default_queue_rev: "4" },
      { default_queue: { ...default_queue, extra: 1 }, default_queue_rev: 4 },
      { default_queue: { rev: 4 }, default_queue_rev: 4 },
      { default_queue: { rev: -1, waves: [] }, default_queue_rev: -1 },
      { default_queue: { rev: 4, waves: [[]] }, default_queue_rev: 4 },
      { default_queue: { rev: 4, waves: [["card-1"], ["card-1"]] }, default_queue_rev: 4 },
      { default_queue: { rev: 4, waves: [["card-1", "card-1"]] }, default_queue_rev: 4 },
      { default_queue: { rev: 4, waves: [["no id"]] }, default_queue_rev: 4 },
      { default_queue: { rev: 4, waves: "card-1" }, default_queue_rev: 4 },
      { default_queue: null, default_queue_rev: 4 },
      { default_queue, default_queue_omitted: "queue_over_limit", default_queue_rev: 4 },
      { default_queue_omitted: null },
      { default_queue_omitted: "queue_over_time" },
      { default_queue_omitted: "toString" },
    ]) {
      expect(() => readLotDefaultQueuePart(raw), JSON.stringify(raw)).toThrow(TypeError);
    }
  });

  test("a default queue naming more cards than a queue delta may is refused before any entry is read", () => {
    const read = (waves: unknown) => readLotDefaultQueuePart({ default_queue: { rev: 1, waves }, default_queue_rev: 1 });
    const cards = (count: number, prefix: string) => Array.from({ length: count }, (_, n) => `${prefix}-${n}`);

    expect(read([cards(QUEUE_DELTA_MAX_IDS, "card")]).default_queue?.waves[0]).toHaveLength(QUEUE_DELTA_MAX_IDS);
    expect(() => read(new Array(QUEUE_DELTA_MAX_IDS + 1).fill(null))).toThrow(
      `default_queue waves holds ${QUEUE_DELTA_MAX_IDS + 1} entries, ${QUEUE_DELTA_MAX_IDS} at most`
    );
    expect(() => read([new Array(QUEUE_DELTA_MAX_IDS + 1).fill(null)])).toThrow(
      `a wave of the default queue holds ${QUEUE_DELTA_MAX_IDS + 1} entries, ${QUEUE_DELTA_MAX_IDS} at most`
    );
    expect(() => read([cards(3000, "first"), cards(2001, "second")])).toThrow(
      `a wave of the default queue holds 2001 entries, 2000 at most`
    );
    expect(read([cards(3000, "first"), cards(2000, "second")]).default_queue?.waves).toHaveLength(2);
  });
});
