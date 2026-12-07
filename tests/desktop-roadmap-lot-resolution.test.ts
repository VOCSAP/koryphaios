import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  composeLotResolution,
  type LotResolutionCard,
  type LotResolutionChoice,
  type LotResolutionComposition,
  type LotResolutionRequest
} from "../desktop/src/main/roadmap-lot-resolution.ts";
import {
  lotConflictChoices,
  lotConflictModel,
  lotResolutionCards,
  releasedCards,
  type LotConflictBranch,
  type LotConflictBranchLot,
  type LotConflictBranchQueue,
  type LotConflictRankOp,
  type LotConflictCurrent,
  type LotConflictInput,
  type LotConflictSnapshot,
  type LotEffectsReading
} from "../desktop/src/shared/roadmap-lot-conflict.ts";
import { canonicalLotResolution, normalizeWaves, validateResolution, type LotPlanCard } from "../shared/roadmap-lot-sync.ts";
import { QUEUE_MUTATION_ID_REGEX } from "../shared/roadmap-lot-sync.ts";
import type { RoadmapItem } from "../desktop/src/shared/types.ts";

const PROJECT = "github.com/vocsap/demo";
const L = "11111111-aaaa-4bbb-8ccc-222222222222";
const M = "33333333-aaaa-4bbb-8ccc-444444444444";
const OUTSIDE = "55555555-aaaa-4bbb-8ccc-666666666666";
const CLOSED = "2026-12-01T10:00:00.000Z";

const snapshot = (over: Partial<LotConflictSnapshot> = {}): LotConflictSnapshot => ({
  name: "Release",
  color: 2,
  closed_at: null,
  created_by: "deck",
  created_at: "2026-11-01T10:00:00.000Z",
  members: ["a", "b", "c"],
  waves: [["a"], ["b"]],
  execution_refs: [],
  ...over
});
const shut = (over: Partial<LotConflictSnapshot> = {}) => snapshot({ closed_at: CLOSED, color: null, members: [], waves: [], ...over });
const known = (held: LotConflictSnapshot) => ({ kind: "known" as const, upstream_rev: 3, snapshot: held });

const held = (lot_id: string, now: LotConflictSnapshot | null, purged: string | null = null): LotConflictCurrent => ({
  lot_id,
  upstream_rev: lot_id === L ? 7 : 8,
  queue_rev: 4,
  snapshot: now,
  purged: purged === null ? null : { closed_at: purged }
});

const offline = (proposed: LotConflictSnapshot, base: LotConflictSnapshot = snapshot(), lot_id = L): LotConflictBranchLot => ({
  lot_id,
  base: known(base),
  proposed
});

interface World {
  current: LotConflictCurrent[];
  branch: LotConflictBranchLot[];
  bases?: LotConflictInput["bases"];
  cards?: Record<string, Partial<LotResolutionCard>>;
  conflict_id?: string;
  revision?: number;
  effects?: LotEffectsReading;
  queue?: LotConflictBranchQueue;
}

const READ: LotEffectsReading = { kind: "read", effects: { facts_seq: 12, unreadable: 0, executions_total: 0, executions: [] } };

/** Cards default to the lot whose snapshot holds them, else to no lot, open and active. */
function world(over: World): LotResolutionRequest {
  const branches: LotConflictBranch[] = [
    {
      kind: "mutation",
      replica_id: "replica-0001",
      mutation_id: "mutation-0001",
      proposal: "replayed",
      lots: over.branch,
      ...(over.queue ? { queue: over.queue } : {})
    }
  ];
  const cards = new Map<string, LotResolutionCard>();
  const mentioned = [
    ...over.current.flatMap((lot) => lot.snapshot?.members ?? []),
    ...over.branch.flatMap((lot) => [...(lot.proposed?.members ?? []), ...(lot.base?.kind === "known" ? lot.base.snapshot.members : [])])
  ];
  for (const id of [...mentioned, ...Object.keys(over.cards ?? {})]) {
    const lot_id = over.current.find((lot) => lot.snapshot?.members.includes(id))?.lot_id ?? null;
    cards.set(id, { lot_id, terminal: false, inactive: false, ...over.cards?.[id] });
  }
  const input: LotConflictInput = {
    conflict_id: over.conflict_id ?? "conflict-0001",
    project_key: PROJECT,
    revision: over.revision ?? 2,
    lot_ids: over.current.map((lot) => lot.lot_id),
    card_ids: [...new Set(mentioned)],
    reasons: ["waves"],
    state: "open",
    merged_into: null,
    resolution_id: null,
    bases: over.bases ?? over.branch.map((lot) => ({ lot_id: lot.lot_id, base: lot.base })),
    branches,
    unreadable: 0,
    current: over.current,
    default_queue_rev: 9
  };
  const effects = over.effects ?? READ;
  const model = lotConflictModel(input, effects);
  return {
    input,
    model,
    choices: lotConflictChoices(model),
    choice: { kind: "keep" },
    cards,
    broker_id: "broker-principal-0001",
    seen: { revision: input.revision, facts_seq: effects.kind === "read" ? effects.effects.facts_seq : null }
  };
}

const compose = (request: LotResolutionRequest, choice: LotResolutionChoice, over: Partial<LotResolutionRequest> = {}) =>
  composeLotResolution({ ...request, choice, ...over });

const plan = (lot: LotConflictSnapshot) => ({
  name: lot.name,
  color: lot.color,
  closed_at: lot.closed_at,
  members: [...lot.members].sort(),
  waves: normalizeWaves(lot.waves)
});

function accepted(request: LotResolutionRequest, composition: LotResolutionComposition) {
  if (!composition.ok) throw new Error(JSON.stringify(composition.refusal));
  const { body, writes, restored } = composition;
  const { input, cards } = request;
  canonicalLotResolution(body);
  expect(body.resolution_id).toMatch(QUEUE_MUTATION_ID_REGEX);
  const rank = (id: string): number | null => {
    for (const lot of input.current) {
      const at = lot.snapshot?.waves.findIndex((wave) => wave.includes(id)) ?? -1;
      if (at >= 0) return at + 1;
    }
    return cards.get(id)?.lot_id === "default" ? 1 : null;
  };
  const planCards = new Map<string, LotPlanCard>(
    [...cards].map(([id, card]) => [id, { lot_id: card.lot_id, queue: rank(id), terminal: card.terminal, inactive: card.inactive, directive: false }])
  );
  const outcome = validateResolution(body.resolution, {
    conflict: input,
    lot: (id) => {
      const now = input.current.find((lot) => lot.lot_id === id);
      return { upstream_rev: now?.upstream_rev ?? 0, snapshot: now?.snapshot ?? null, tombstone: now?.purged ?? null };
    },
    default_queue: {
      rev: input.default_queue_rev,
      waves: [[...cards].filter(([, card]) => card.lot_id === "default").map(([id]) => id)]
    },
    cards: () => planCards
  });
  if (!outcome.ok) throw new Error(`${outcome.code}: ${outcome.error}`);
  const announced = new Map([...writes.map((one) => [one.lot_id, plan(one.after)] as const)]);
  const judged = new Map([...outcome.writes].filter(([id]) => !outcome.restored.includes(id)).map(([id, lot]) => [id, plan(lot)] as const));
  expect(judged).toEqual(announced);
  expect(outcome.restored).toEqual(restored.map((one) => one.lot_id));
  return { body, writes: announced, restored, moves: outcome.moves, resolution: body.resolution as Record<string, unknown> };
}

const refusal = (composition: LotResolutionComposition) => (composition.ok ? "composed" : composition.refusal);

describe("keeping the principal", () => {
  const request = world({ current: [held(L, snapshot()), held(M, snapshot({ members: ["d"], waves: [["d"]] }))], branch: [offline(snapshot({ name: "Offline" }))] });

  test("the signed body names every lot at the revision read and changes nothing", () => {
    const done = accepted(request, compose(request, { kind: "keep" }));
    expect(done.body).toEqual({
      target: "lot_conflict",
      route: "/roadmap/sync/resolve",
      broker_id: "broker-principal-0001",
      project_key: PROJECT,
      conflict_id: "conflict-0001",
      revision: 2,
      resolution_id: done.body.resolution_id,
      resolution: { lots: [{ lot_id: L, expected_upstream_rev: 7 }, { lot_id: M, expected_upstream_rev: 8 }], meta: [], ops: [] },
      by: "deck"
    });
    expect([done.writes.size, done.moves]).toEqual([0, []]);
  });

  test("a provenance conflict is kept and nothing of it adopted", () => {
    const fact = world({ conflict_id: "fact:fact-0001", current: [held(L, snapshot())], branch: [offline(snapshot({ name: "Offline" }))] });
    accepted(fact, compose(fact, { kind: "keep" }));
    expect(refusal(compose(fact, { kind: "adopt", branch: 0 }))).toEqual({ code: "refused_by_choices", reasons: ["fact_conflict"] });
    expect(refusal(compose(fact, { kind: "new_lot", branch: 0 }))).toEqual({ code: "refused_by_choices", reasons: ["fact_conflict"] });
  });

  test.each([
    ["the conflict revision", { revision: 1, facts_seq: 12 }],
    ["the facts", { revision: 2, facts_seq: 11 }],
    ["facts that were not read", { revision: 2, facts_seq: null }]
  ])("nothing is composed once %s moved since the read", (_what, seen) => {
    expect(refusal(compose(request, { kind: "keep" }, { seen }))).toEqual({ code: "read_moved" });
  });

  test.each(["unsupported", "omitted"] as const)("a detail with effects %s is composed from its revision alone", (kind) => {
    const blind = world({ current: [held(L, snapshot())], branch: [offline(snapshot())], effects: { kind } });
    accepted(blind, compose(blind, { kind: "keep" }));
    expect(refusal(compose(blind, { kind: "keep" }, { seen: { revision: 1, facts_seq: null } }))).toEqual({ code: "read_moved" });
  });

  test("effects omitted since the read refuse a keep as moved", () => {
    const blind = world({ current: [held(L, snapshot())], branch: [offline(snapshot())], effects: { kind: "omitted" } });
    expect(refusal(compose(blind, { kind: "keep" }, { seen: { revision: 2, facts_seq: 12 } }))).toEqual({ code: "read_moved" });
  });
});

describe("adopting a branch that touches the default queue", () => {
  const adopt: LotResolutionChoice = { kind: "adopt", branch: 0 };
  const queued = { "q-1": { lot_id: "default" }, "q-2": { lot_id: "default" } };
  const lotWith = (members: string[], waves: string[][]) => snapshot({ members, waves });
  const rev = { lot_id: "default", expected_upstream_rev: 9 };

  test("a card taken to the default queue leaves its lot by a move, and the default queue is listed at the revision read", () => {
    const request = world({
      current: [held(L, snapshot())],
      branch: [offline(lotWith(["b", "c"], [["b"]]))],
      queue: { entering: ["a"], leaving: [] },
      cards: queued
    });
    const done = accepted(request, compose(request, adopt));
    expect(done.resolution.ops).toEqual([{ op: "move_members", ids: ["a"], from: L, to: "default" }]);
    expect(done.resolution.lots).toContainEqual(rev);
    expect(done.writes.get(L)).toEqual(plan(lotWith(["b", "c"], [["b"]])));
  });

  test("cards taken out of the default queue come into the lot by a move from it", () => {
    const request = world({
      current: [held(L, snapshot())],
      branch: [offline(lotWith(["a", "b", "c", "q-1"], [["a"], ["b"], ["q-1"]]))],
      queue: { entering: [], leaving: ["q-1"] },
      cards: queued
    });
    const done = accepted(request, compose(request, adopt));
    expect(done.resolution.ops).toContainEqual({ op: "move_members", ids: ["q-1"], from: "default", to: L });
    expect(done.resolution.lots).toContainEqual(rev);
    expect(done.writes.get(L)!.members).toEqual(["a", "b", "c", "q-1"]);
  });

  test("a card the principal holds in a lot outside the resolution is not taken to the default queue", () => {
    const request = world({
      current: [held(L, snapshot({ members: ["b", "c"], waves: [["b"]] }))],
      branch: [offline(lotWith(["b", "c"], [["b"]]), snapshot())],
      queue: { entering: ["a"], leaving: [] },
      cards: { ...queued, a: { lot_id: OUTSIDE } }
    });
    expect(refusal(compose(request, adopt))).toEqual({ code: "card_elsewhere", card_ids: ["a"] });
  });

  describe("a branch that ranks the cards of the default queue", () => {
    const ranked = (queue: LotConflictBranchQueue, cards: Record<string, Partial<LotResolutionCard>> = {}) => {
      const request = world({
        current: [held(L, snapshot())],
        branch: [offline(snapshot({ name: "Offline" }))],
        queue,
        cards: { ...queued, ...cards }
      });
      request.input.card_ids.push(...Object.keys({ ...queued, ...cards }));
      return request;
    };

    test("carries its ranks under the revision read, and the principal's judge writes the ranks that changed", () => {
      const request = ranked({ entering: [], leaving: [], ranks: [{ op: "place", ids: ["q-2"], at: "start" }] });
      const done = accepted(request, compose(request, adopt));
      expect(done.resolution.ops).toEqual([{ op: "place", ids: ["q-2"], at: "start", lot_id: "default" }]);
      expect(done.resolution.lots).toContainEqual(rev);
      expect(done.moves).toEqual([{ id: "q-1", lot_id: "default", queue: 2 }]);
    });

    test("ranks a card after the move that takes it into the queue", () => {
      const request = world({
        current: [held(L, snapshot())],
        branch: [offline(lotWith(["b", "c"], [["b"]]))],
        queue: { entering: ["a"], leaving: [], ranks: [{ op: "place", ids: ["a"], before: "q-1" }] },
        cards: queued
      });
      request.input.card_ids.push("q-1", "q-2");
      const done = accepted(request, compose(request, adopt));
      expect(done.resolution.ops).toEqual([
        { op: "move_members", ids: ["a"], from: L, to: "default" },
        { op: "place", ids: ["a"], before: "q-1", lot_id: "default" }
      ]);
    });

    test("leaves out the cards finished or set aside, and a rank anchored on one", () => {
      const request = ranked(
        {
          entering: [],
          leaving: [],
          ranks: [
            { op: "place", ids: ["q-1", "q-2"], at: "end" },
            { op: "join", ids: ["q-1"], anchor: "q-3" }
          ]
        },
        { "q-2": { terminal: true }, "q-3": { lot_id: "default", inactive: true } }
      );
      const done = accepted(request, compose(request, adopt));
      expect(done.resolution.ops).toEqual([{ op: "place", ids: ["q-1"], at: "end", lot_id: "default" }]);
    });

    test("reads an archived card of the board as finished, as the dialog strikes it", () => {
      const request = ranked({ entering: [], leaving: [], ranks: [{ op: "place", ids: ["q-1", "q-2"], at: "end" }] });
      const board = [{ id: "q-2", lot_id: "default", status: "archived" }] as Pick<RoadmapItem, "id" | "lot_id" | "status" | "inactive">[];
      const cards = new Map([...request.cards, ...lotResolutionCards(board)]);
      const done = accepted(request, compose(request, adopt, { cards }));
      expect(done.resolution.ops).toEqual([{ op: "place", ids: ["q-1"], at: "end", lot_id: "default" }]);
    });

    test("lists the default queue only when a rank survives", () => {
      const request = ranked({ entering: [], leaving: [], ranks: [{ op: "place", ids: ["q-2"], at: "end" }] }, { "q-2": { terminal: true } });
      const done = accepted(request, compose(request, adopt));
      expect([done.resolution.ops, (done.resolution.lots as { lot_id: string }[]).map((lot) => lot.lot_id)]).toEqual([[], [L]]);
    });

    test.each([
      ["a ranked card", { op: "place", ids: ["q-1", "held"], at: "end" }],
      ["the card a rank goes before", { op: "place", ids: ["q-1"], before: "held" }],
      ["the card a rank goes after", { op: "place", ids: ["q-1"], after: "held" }],
      ["the anchor of a join", { op: "join", ids: ["q-1"], anchor: "held" }]
    ] as [string, LotConflictRankOp][])("is refused when %s is held outside the default queue", (_what, rank) => {
      const request = ranked({ entering: [], leaving: [], ranks: [rank] }, { held: { lot_id: OUTSIDE } });
      expect(refusal(compose(request, adopt))).toEqual({ code: "card_elsewhere", card_ids: ["held"] });
    });
  });

  test("a branch that touches no default queue writes none", () => {
    const request = world({ current: [held(L, snapshot())], branch: [offline(snapshot({ name: "Offline" }))], cards: queued });
    expect((accepted(request, compose(request, adopt)).resolution.lots as { lot_id: string }[]).map((lot) => lot.lot_id)).toEqual([L]);
  });
});

describe("adopting a branch", () => {
  const adopt: LotResolutionChoice = { kind: "adopt", branch: 0 };

  test("a plan changed offline replaces the principal's, whose rename and colour stay", () => {
    const request = world({
      current: [held(L, snapshot({ name: "Principal name", color: 5 })), held(M, snapshot({ members: ["d"], waves: [["d"]] }))],
      branch: [offline(snapshot({ waves: [["b"], ["a", "c"]] }))]
    });
    const done = accepted(request, compose(request, adopt));
    expect([...done.writes.keys()]).toEqual([L]);
    expect(done.writes.get(L)).toEqual({
      name: "Principal name",
      color: 5,
      closed_at: null,
      members: ["a", "b", "c"],
      waves: [["b"], ["a", "c"]]
    });
  });

  test("a rename made offline is taken without undoing the principal's plan", () => {
    const moved = snapshot({ members: ["a", "b", "c", "d"], waves: [["d"], ["a"], ["b"]] });
    const request = world({ current: [held(L, moved)], branch: [offline(snapshot({ name: "Offline name" }))] });
    expect(accepted(request, compose(request, adopt)).writes.get(L)).toEqual(plan({ ...moved, name: "Offline name" }));
  });

  test("a card finished or set aside since never enters a wave", () => {
    const request = world({
      current: [held(L, snapshot({ waves: [] }))],
      branch: [offline(snapshot({ waves: [["a"], ["b"], ["c"]] }))],
      cards: { a: { terminal: true }, c: { inactive: true } }
    });
    expect(accepted(request, compose(request, adopt)).writes.get(L)!.waves).toEqual([["b"]]);
  });

  test("a card taken from the default queue lists it at the revision read", () => {
    const request = world({
      current: [held(L, snapshot())],
      branch: [offline(snapshot({ members: ["a", "b", "c", "x"], waves: [["a"], ["b"], ["x"]] }))],
      cards: { x: { lot_id: "default" } }
    });
    request.input.card_ids.push("x");
    const done = accepted(request, compose(request, adopt));
    expect((done.resolution.lots as unknown[])[1]).toEqual({ lot_id: "default", expected_upstream_rev: 9 });
    expect(done.writes.get(L)!.members).toEqual(["a", "b", "c", "x"]);
  });

  test.each([
    ["held by a lot outside the conflict", { x: { lot_id: OUTSIDE } }, "card_elsewhere"],
    ["the board does not hold", {}, "card_unknown"]
  ])("a card %s is not taken", (_what, cards, code) => {
    const request = world({ current: [held(L, snapshot())], branch: [offline(snapshot({ members: ["a", "b", "c", "x"] }))], cards });
    if (code === "card_unknown") (request.cards as Map<string, unknown>).delete("x");
    expect(refusal(compose(request, adopt))).toEqual({ code: code as "card_elsewhere", card_ids: ["x"] });
  });

  test("a card the branch brought into a lot leaves the lot of the conflict that holds it now", () => {
    const request = world({
      current: [held(L, snapshot()), held(M, snapshot({ members: ["d", "e"], waves: [["d"], ["e"]] }))],
      branch: [offline(snapshot({ members: ["a", "b", "c", "d"], waves: [["a"], ["b"], ["d"]] }))]
    });
    const done = accepted(request, compose(request, adopt));
    expect(done.writes.get(M)).toMatchObject({ members: ["e"], waves: [["e"]] });
    expect(done.writes.get(L)!.members).toEqual(["a", "b", "c", "d"]);
  });

  test("a branch that closed an open lot closes it at its own date and releases the open cards", () => {
    const closedAt = "2026-11-20T08:00:00.000Z";
    const request = world({
      current: [held(L, snapshot())],
      branch: [offline(shut({ closed_at: closedAt, members: ["c"] }))],
      cards: { c: { terminal: true } }
    });
    const done = accepted(request, compose(request, adopt));
    expect(done.resolution.meta).toEqual([{ op: "close", lot_id: L, closed_at: closedAt }]);
    expect(done.writes.get(L)).toEqual({ name: "Release", color: null, closed_at: closedAt, members: ["c"], waves: [] });
  });

  test("a close made offline also releases a card the principal ranked in the lot since", () => {
    const bare = snapshot({ members: ["c"], waves: [] });
    const request = world({
      current: [held(L, snapshot({ members: ["c", "d"], waves: [["d"]] }))],
      branch: [offline(shut({ members: ["c"] }), bare)],
      cards: { c: { terminal: true } }
    });
    expect(accepted(request, compose(request, adopt)).writes.get(L)).toMatchObject({ closed_at: CLOSED, members: ["c"], waves: [] });
  });

  test("a card the branch released from a lot goes to no lot, and the screen reads it so", () => {
    const request = world({ current: [held(L, snapshot())], branch: [offline(snapshot({ members: ["a", "b"] }))] });
    const composition = compose(request, adopt);
    const done = accepted(request, composition);
    expect(done.writes.get(L)!.members).toEqual(["a", "b"]);
    expect(done.resolution.ops).toContainEqual({ op: "move_members", ids: ["c"], from: L, to: null });
    expect(composition.ok && releasedCards(composition.writes, composition.restored)).toEqual(["c"]);
  });

  test("a branch closing a lot with open work and waves keeps its finished cards and no wave", () => {
    const request = world({
      current: [held(L, snapshot())],
      branch: [offline(shut({ members: ["b", "c"], waves: [["b"]] }))],
      cards: { c: { terminal: true } }
    });
    const done = accepted(request, compose(request, adopt));
    expect(done.writes.get(L)).toEqual({ name: "Release", color: null, closed_at: CLOSED, members: ["c"], waves: [] });
  });

  test("a lot the branch made and the principal never held is created with its colour", () => {
    const made = snapshot({ name: "Offline lot", color: 6, members: ["x"], waves: [["x"]] });
    const request = world({ current: [held(L, null)], branch: [{ lot_id: L, base: { kind: "new" }, proposed: made }] });
    request.input.current[0]!.upstream_rev = 0;
    expect(accepted(request, compose(request, adopt)).writes.get(L)).toEqual(plan(made));
  });
});

describe("a lot closed on the principal", () => {
  const work = snapshot({ name: "Offline name", color: 4, members: ["a", "b", "c"], waves: [["b"], ["a"]] });
  const newLot: LotResolutionChoice = { kind: "new_lot", branch: 0 };
  const stranded = (over: Partial<World> = {}) =>
    world({ current: [held(L, shut({ members: ["c"] }))], branch: [offline(work)], cards: { c: { terminal: true } }, ...over });

  test("adopting is refused: it takes no change", () => {
    expect(refusal(compose(stranded(), { kind: "adopt", branch: 0 }))).toEqual({ code: "principal_closed", lot_ids: [L] });
  });

  test.each(["adopt", "new_lot"] as const)("effects omitted refuse %s", (kind) => {
    expect(refusal(compose(stranded({ effects: { kind: "omitted" } }), { kind, branch: 0 }))).toEqual({
      code: "refused_by_choices",
      reasons: ["effects_omitted"]
    });
  });

  test("the open work goes to a new lot named as offline and the closed one is left alone", () => {
    const request = stranded();
    const done = accepted(request, compose(request, newLot));
    const [[made, lot]] = [...done.writes] as [[string, unknown]];
    expect(done.writes.size).toBe(1);
    expect(made).not.toBe(L);
    expect(lot).toEqual({ name: "Offline name", color: 4, closed_at: null, members: ["a", "b"], waves: [["b"], ["a"]] });
    expect(done.restored).toEqual([]);
  });

  test("the ranks the branch made on the default queue are not carried into a new lot", () => {
    const request = stranded({
      queue: { entering: [], leaving: [], ranks: [{ op: "place", ids: ["q-1"], at: "end" }] },
      cards: { c: { terminal: true }, "q-1": { lot_id: "default" } }
    });
    request.input.card_ids.push("q-1");
    const done = accepted(request, compose(request, newLot));
    expect((done.resolution.ops as { lot_id?: string }[]).filter((op) => op.lot_id === "default")).toEqual([]);
    expect((done.resolution.lots as { lot_id: string }[]).map((lot) => lot.lot_id)).not.toContain("default");
  });

  test("the open lots of the same branch are adopted with it", () => {
    const other = snapshot({ members: ["d", "e"], waves: [["d"], ["e"]] });
    const request = stranded({
      current: [held(L, shut({ members: ["c"] })), held(M, other)],
      branch: [offline(work), offline({ ...other, waves: [["e"], ["d"]] }, other, M)]
    });
    expect(accepted(request, compose(request, newLot)).writes.get(M)!.waves).toEqual([["e"], ["d"]]);
  });

  test("a purged lot comes back closed with its finished cards when the common base names it", () => {
    const request = stranded({ current: [held(L, null, CLOSED)] });
    const done = accepted(request, compose(request, newLot));
    expect(done.restored).toEqual([{ lot_id: L, members: ["c"] }]);
    expect([...done.writes.values()].map((lot) => lot.members)).toEqual([["a", "b"]]);
    expect(refusal(compose(request, { kind: "adopt", branch: 0 }))).toEqual({ code: "principal_closed", lot_ids: [L] });
  });

  test("a purged lot no common base names is not restored, and its work still moves", () => {
    const request = stranded({ current: [held(L, null, CLOSED)], bases: [{ lot_id: L, base: null }] });
    const done = accepted(request, compose(request, newLot));
    expect([done.restored, done.writes.size]).toEqual([[], 1]);
  });

  test("a purged lot with no open work is restored alone", () => {
    const request = stranded({ current: [held(L, null, CLOSED)], cards: { a: { terminal: true }, b: { terminal: true }, c: { terminal: true } } });
    const done = accepted(request, compose(request, newLot));
    expect([done.restored, done.writes.size]).toEqual([[{ lot_id: L, members: ["a", "b", "c"] }], 0]);
  });

  test("a lot closed on both sides is adopted without a write", () => {
    const both = shut({ members: ["c"] });
    const request = world({ current: [held(L, both)], branch: [offline(both)], cards: { c: { terminal: true } } });
    const done = accepted(request, compose(request, { kind: "adopt", branch: 0 }));
    expect([done.writes.size, done.resolution.meta, done.resolution.ops, done.restored]).toEqual([0, [], [], []]);
  });

  test("keeping the principal brings no purged lot back", () => {
    const request = stranded({ current: [held(L, null, CLOSED)] });
    const done = accepted(request, compose(request, { kind: "keep" }));
    expect([done.restored, "restore" in done.resolution, done.writes.size]).toEqual([[], false, 0]);
  });

  test("an open lot has no closed work to move", () => {
    const request = world({ current: [held(L, snapshot())], branch: [offline(work)] });
    expect(refusal(compose(request, newLot))).toEqual({ code: "nothing_closed" });
  });

  test("a decision read twice is the same body, and a moved conflict gives other ids", () => {
    const once = accepted(stranded(), compose(stranded(), newLot));
    const twice = accepted(stranded(), compose(stranded(), newLot));
    expect(twice.body).toEqual(once.body);
    const later = stranded({ revision: 3 });
    const moved = accepted(later, compose(later, newLot));
    expect(moved.body.resolution_id).not.toBe(once.body.resolution_id);
    expect([...moved.writes.keys()]).not.toEqual([...once.writes.keys()]);
    expect(accepted(stranded(), compose(stranded(), { kind: "keep" })).body.resolution_id).not.toBe(once.body.resolution_id);
  });

  test("two decisions that differ by one name alone take two ids, each the whole hash of its content", () => {
    const renamed = (name: string) => {
      const request = world({ current: [held(L, snapshot())], branch: [offline(snapshot({ name }))] });
      return accepted(request, compose(request, { kind: "adopt", branch: 0 })).body;
    };
    const [one, two] = [renamed("One"), renamed("Two")];
    expect(one.resolution_id).not.toBe(two.resolution_id);
    expect(one.resolution_id).toBe(createHash("sha256").update(canonicalLotResolution(one)).digest("hex"));
  });
});

/** The composer reads the card rows of this broker, the judge those of the principal. */
describe("cards this broker still places in a lot of the conflict", () => {
  const work = snapshot({ name: "Offline name", color: 4, members: ["a", "b", "c"], waves: [["b"], ["a"]] });
  const newLot: LotResolutionChoice = { kind: "new_lot", branch: 0 };
  const here = (principal: LotResolutionRequest, places: Record<string, string> = {}) =>
    new Map([...principal.cards].map(([id, card]) => [id, { ...card, lot_id: places[id] ?? L }]));
  const closedSince = (cards: World["cards"] = {}) => world({ current: [held(L, shut())], branch: [offline(work)], cards });
  const members = (writes: Map<string, { members: string[] }>) => [...writes.values()].map((lot) => lot.members);

  test("the work a close on the principal released moves to a new lot", () => {
    const principal = closedSince();
    const done = accepted(principal, compose(principal, newLot, { cards: here(principal) }));
    expect(members(done.writes)).toEqual([["a", "b", "c"]]);
  });

  test("a purged lot takes back its finished card and the open ones move", () => {
    const principal = world({ current: [held(L, null, CLOSED)], branch: [offline(work)], cards: { c: { terminal: true } } });
    const done = accepted(principal, compose(principal, newLot, { cards: here(principal) }));
    expect([done.restored, members(done.writes)]).toEqual([[{ lot_id: L, members: ["c"] }], [["a", "b"]]]);
  });

  test("a finished card the principal holds in another lot of the conflict is not put back in the purged one", () => {
    const principal = world({
      current: [held(L, null, CLOSED), held(M, snapshot({ members: ["c"], waves: [] }))],
      branch: [offline(work)],
      cards: { c: { terminal: true } }
    });
    const done = accepted(principal, compose(principal, newLot, { cards: here(principal) }));
    expect([done.restored, members(done.writes)]).toEqual([[{ lot_id: L, members: [] }], [["a", "b"]]]);
  });

  test("a card the principal took out of an open lot comes back when the branch is adopted", () => {
    const principal = world({
      current: [held(L, snapshot({ members: ["a", "b"], waves: [["a"], ["b"]] }))],
      branch: [offline(snapshot({ waves: [["b"], ["a"], ["c"]] }))]
    });
    const done = accepted(principal, compose(principal, { kind: "adopt", branch: 0 }, { cards: here(principal) }));
    expect(done.resolution.ops).toContainEqual({ op: "move_members", ids: ["c"], from: null, to: L });
    expect(done.writes.get(L)!.members).toEqual(["a", "b", "c"]);
  });

  test.each([
    ["queued in the default queue", "default", "default_queue, source"],
    ["moved to a lot outside the conflict", OUTSIDE, "source"]
  ])("a released card a principal serving no places has since %s is composed and refused by the judge", (_what, lot_id, reasons) => {
    const principal = closedSince({ c: { lot_id } });
    const composition = compose(principal, newLot, { cards: here(principal) });
    expect(composition.ok).toBe(true);
    expect(() => accepted(principal, composition)).toThrow(`blocked: the current state refuses the resolution: ${reasons}`);
  });

  test("a card this broker places in a lot outside the conflict is not taken", () => {
    const principal = closedSince();
    expect(refusal(compose(principal, newLot, { cards: here(principal, { c: OUTSIDE }) }))).toEqual({
      code: "card_elsewhere",
      card_ids: ["c"]
    });
  });

  test("a lot made offline is created with the cards this broker already places in it", () => {
    const made = snapshot({ name: "Offline lot", color: 6, members: ["x"], waves: [["x"]] });
    const principal = world({ current: [held(L, null)], branch: [{ lot_id: L, base: { kind: "new" }, proposed: made }] });
    principal.input.current[0]!.upstream_rev = 0;
    const done = accepted(principal, compose(principal, { kind: "adopt", branch: 0 }, { cards: here(principal) }));
    expect(done.writes.get(L)).toEqual(plan(made));
  });
});

describe("places the principal serves", () => {
  const work = snapshot({ name: "Offline name", color: 4, members: ["a", "b", "c"], waves: [["b"], ["a"]] });
  const newLot: LotResolutionChoice = { kind: "new_lot", branch: 0 };
  /** This broker still places every card in the lot the principal closed. */
  const stale = (principal: LotResolutionRequest, over: Record<string, Partial<LotResolutionCard>> = {}) =>
    new Map([...principal.cards].map(([id, card]) => [id, { ...card, lot_id: L, ...over[id] }]));
  function closedAndPlaced(cards: World["cards"] = {}, unheld: string[] = []): LotResolutionRequest {
    const principal = world({ current: [held(L, shut())], branch: [offline(work)], cards });
    principal.input.card_places = [...principal.cards]
      .filter(([id]) => !unheld.includes(id))
      .map(([card_id, card]) => ({ card_id, lot_id: card.lot_id, queue: card.lot_id === "default" ? 1 : null, terminal: card.terminal }));
    return principal;
  }

  test("a released card the principal has moved to a lot outside the conflict is refused at composition", () => {
    const principal = closedAndPlaced({ c: { lot_id: OUTSIDE } });
    expect(refusal(compose(principal, newLot, { cards: stale(principal) }))).toEqual({ code: "card_elsewhere", card_ids: ["c"] });
  });

  test("a released card the principal has queued in the default queue is taken at the revision read", () => {
    const principal = closedAndPlaced({ c: { lot_id: "default" } });
    const done = accepted(principal, compose(principal, newLot, { cards: stale(principal) }));
    expect(done.resolution.lots as unknown[]).toContainEqual({ lot_id: "default", expected_upstream_rev: 9 });
    expect([...done.writes.values()].map((lot) => lot.members)).toEqual([["a", "b", "c"]]);
  });

  test("a cited card the principal holds no row of is unknown, whatever this broker still shows", () => {
    const principal = closedAndPlaced({}, ["c"]);
    expect(refusal(compose(principal, newLot, { cards: stale(principal) }))).toEqual({ code: "card_unknown", card_ids: ["c"] });
  });

  test("a card the principal holds finished is left out of the moved work, though open here", () => {
    const principal = closedAndPlaced({ c: { terminal: true } });
    const done = accepted(principal, compose(principal, newLot, { cards: stale(principal, { c: { terminal: false } }) }));
    expect([...done.writes.values()].map((lot) => lot.members)).toEqual([["a", "b"]]);
  });

  test("a card set aside is read on this broker, the places carrying no such mark", () => {
    const principal = closedAndPlaced();
    const composition = compose(principal, newLot, { cards: stale(principal, { a: { inactive: true } }) });
    expect(composition.ok && composition.writes.map((one) => one.after.waves)).toEqual([[["b"]]]);
  });

  /** The principal places `card` in `lot`, which no snapshot of the conflict says. */
  function placedWithoutSnapshot(request: LotResolutionRequest, card: string, lot: string): LotResolutionRequest {
    request.cards.get(card)!.lot_id = lot;
    const snapshotted = new Set(request.input.current.flatMap((one) => one.snapshot?.members ?? []));
    request.input.card_places = [...request.cards]
      .filter(([id]) => !snapshotted.has(id))
      .map(([card_id, held]) => ({ card_id, lot_id: held.lot_id, queue: null, terminal: held.terminal }));
    return request;
  }

  test.each<[string, () => LotResolutionRequest, LotResolutionChoice]>([
    ["moved to a new lot", () => world({ current: [held(L, shut())], branch: [offline(snapshot({ members: ["c"], waves: [["c"]] }))] }), newLot],
    [
      "taken into another lot of the conflict",
      () =>
        world({
          current: [held(L, snapshot({ members: ["a", "b"], waves: [["a"], ["b"]] })), held(M, snapshot({ members: ["d"], waves: [["d"]] }))],
          branch: [offline(snapshot({ members: ["d", "c"], waves: [["d"], ["c"]] }), snapshot({ members: ["d"], waves: [["d"]] }), M)],
        }),
      { kind: "adopt", branch: 0 },
    ],
  ])("a card the principal places in a lot of the conflict no snapshot lists is refused when %s", (_what, make, choice) => {
    const request = placedWithoutSnapshot(make(), "c", L);
    expect(refusal(compose(request, choice))).toEqual({ code: "card_elsewhere", card_ids: ["c"] });
  });

  test("a card the principal places in the very lot that takes it is composed, and the principal accepts", () => {
    const lot = snapshot({ members: ["a", "b"], waves: [["a"], ["b"]] });
    const request = placedWithoutSnapshot(world({ current: [held(L, lot)], branch: [offline(snapshot({ waves: [["b"], ["a"], ["c"]] }))] }), "c", L);
    expect(accepted(request, compose(request, { kind: "adopt", branch: 0 })).writes.get(L)!.members).toEqual(["a", "b", "c"]);
  });

  test("a finished card the principal still places in a purged lot goes back to it", () => {
    const principal = placedWithoutSnapshot(world({ current: [held(L, null, CLOSED)], branch: [offline(work)], cards: { c: { terminal: true } } }), "c", L);
    const done = accepted(principal, compose(principal, newLot, { cards: stale(principal) }));
    expect(done.restored).toEqual([{ lot_id: L, members: ["c"] }]);
  });

  test("a card a snapshot of the conflict holds needs no served place", () => {
    const request = world({ current: [held(L, snapshot())], branch: [offline(snapshot({ waves: [["b"], ["a", "c"]] }))] });
    request.input.card_places = [];
    expect(accepted(request, compose(request, { kind: "adopt", branch: 0 })).writes.get(L)!.waves).toEqual([["b"], ["a", "c"]]);
  });
});

describe("wire bounds", () => {
  test("more lots changed than a resolution takes is refused", () => {
    const lots = Array.from({ length: 501 }, (_, i) => `lot-${i}`);
    const bare = snapshot({ members: [], waves: [] });
    const request = world({ current: lots.map((id) => held(id, bare)), branch: lots.map((id) => offline({ ...bare, name: "Offline" }, bare, id)) });
    expect(refusal(compose(request, { kind: "adopt", branch: 0 }))).toEqual({ code: "too_large" });
  });

  test("more cards moved than a resolution names is refused", () => {
    const many = Array.from({ length: 5001 }, (_, i) => `card-${i}`);
    const bare = snapshot({ members: [], waves: [] });
    const request = world({ current: [held(L, bare)], branch: [offline({ ...bare, members: many }, bare)] });
    expect(refusal(compose(request, { kind: "adopt", branch: 0 }))).toEqual({ code: "too_large" });
  });
});
