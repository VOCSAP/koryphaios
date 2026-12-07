import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDeckLog, onDeckError } from "../desktop/src/main/log.ts";
import { readLotConflictDetailAnswer, registerLotConflictChannel } from "../desktop/src/main/roadmap-lot-detail.ts";
import { lotConflictChoices, lotConflictModel } from "../desktop/src/shared/roadmap-lot-conflict.ts";
import { canonicalAutonomousDelta, parseAutonomousDelta, type LotBase } from "../shared/roadmap-lot-sync.ts";

const PROJECT = "github.com/vocsap/demo";
const L = "11111111-aaaa-4bbb-8ccc-222222222222";
const OTHER = "33333333-aaaa-4bbb-8ccc-444444444444";
const BROKER = "broker-principal-0001";
const CONFLICT = "conflict-0001";

const SNAPSHOT = {
  name: "Release",
  color: 2,
  closed_at: null,
  created_by: "deck",
  created_at: "2026-11-01T10:00:00.000Z",
  members: ["card-a", "card-b"],
  waves: [["card-a"], ["card-b"]],
  execution_refs: []
};
const BASE: LotBase = { kind: "known", upstream_rev: 3, snapshot: SNAPSHOT };

function mutation(base: LotBase | null = BASE, name = "Offline", lot_id = L): object {
  const parsed = parseAutonomousDelta([{ lot_id, base, execution_refs: [] }], [{ op: "rename", lot_id, name }], []);
  if (!parsed.ok) throw new Error(parsed.error);
  return JSON.parse(canonicalAutonomousDelta(PROJECT, parsed.delta)) as object;
}

/** A mutation that moves a card of lot L to `to`, the default queue or another lot. */
function movingTo(to: string): object {
  const other = to === "default" ? { lot_id: to } : { lot_id: to, base: { ...BASE, snapshot: { ...SNAPSHOT, members: [], waves: [] } }, execution_refs: [] };
  const parsed = parseAutonomousDelta(
    [{ lot_id: L, base: BASE, execution_refs: [] }, other],
    [],
    [{ op: "move_members", ids: ["card-a"], from: L, to }]
  );
  if (!parsed.ok) throw new Error(parsed.error);
  return JSON.parse(canonicalAutonomousDelta(PROJECT, parsed.delta)) as object;
}

function overQueue(ops: object[], rev?: number, defaultOnly = false): object {
  const lots = [
    ...(defaultOnly ? [] : [{ lot_id: L, base: BASE, execution_refs: [] }]),
    { lot_id: "default", ...(rev === undefined ? {} : { expected_queue_rev: rev }) }
  ];
  const parsed = parseAutonomousDelta(lots, [], ops);
  if (!parsed.ok) throw new Error(parsed.error);
  return JSON.parse(canonicalAutonomousDelta(PROJECT, parsed.delta)) as object;
}

const branch = (over: Record<string, unknown> = {}) => ({ replica_id: "replica-0001", mutation_id: "mutation-0001", mutation: mutation(), ...over });
const current = (lot_id = L) => ({ lot_id, upstream_rev: 7, queue_rev: 4, snapshot: SNAPSHOT, purged: null });
const EFFECTS = { facts_seq: 4, unreadable: 0, executions_total: 0, executions: [] };
const execution = (lot_id: string, execution_ref: string) => ({
  lot_id,
  execution_ref,
  origin_broker_id: BROKER,
  relayed_by: null,
  controller: null,
  state: "running",
  interrupt_reason: null,
  sends_total: 0,
  sends: [],
  last_fact: { kind: "start", seq: 1, received_at: null }
});

const detail = (over: Record<string, unknown> = {}) => ({
  conflict_id: CONFLICT,
  project_key: PROJECT,
  revision: 2,
  lot_ids: [L],
  card_ids: ["card-a"],
  reasons: ["name"],
  state: "open",
  merged_into: null,
  resolution_id: null,
  bases: [{ lot_id: L, base: BASE }],
  branches: [branch()],
  unreadable: 0,
  current: [current()],
  default_queue_rev: 9,
  effects: EFFECTS,
  ...over
});

const answer = (over: Record<string, unknown> = {}, served: unknown = detail()) => ({ broker_id: BROKER, lot_conflicts: [served], ...over });

function read(raw: unknown, project = PROJECT, conflict = CONFLICT) {
  const result = readLotConflictDetailAnswer(raw, project, conflict);
  if (result.kind !== "read") throw new Error(result.kind);
  return result;
}

function traced<T>(run: () => T): [T, string[]] {
  const traces: string[] = [];
  onDeckError((scope, text) => {
    if (scope === "roadmap") traces.push(text);
  });
  try {
    return [run(), traces];
  } finally {
    onDeckError(() => {});
  }
}

describe("a lot conflict detail", () => {
  test("is read whole, each mutation replayed over its own base", () => {
    const { effects, broker_id, input } = read(answer());
    expect([broker_id, effects]).toEqual([BROKER, { kind: "read", effects: EFFECTS }]);
    expect(input).toMatchObject({ conflict_id: CONFLICT, revision: 2, unreadable: 0, default_queue_rev: 9, current: [current()] });
    expect(input.branches).toEqual([
      {
        kind: "mutation",
        replica_id: "replica-0001",
        mutation_id: "mutation-0001",
        proposal: "replayed",
        lots: [{ lot_id: L, base: BASE, proposed: { ...SNAPSHOT, name: "Offline" } }]
      }
    ]);
  });

  test.each([
    ["an unknown base", mutation(null), "unknown_base"],
    ["a base seen closed", mutation({ kind: "known", upstream_rev: 3, snapshot: { ...SNAPSHOT, closed_at: "2026-11-02T10:00:00.000Z", color: null, members: [], waves: [] } }), "invalid"]
  ])("a mutation over %s is told as %s, with no proposal", (_what, served, proposal) => {
    const [first] = read(answer({}, detail({ branches: [branch({ mutation: served })] }))).input.branches;
    expect(first).toMatchObject({ proposal, lots: [{ lot_id: L, proposed: null }] });
  });

  test("a mutation that also moves into the default queue, from a principal that serves none, is not replayed and cannot be adopted", () => {
    const { input, effects } = read(answer({}, detail({ branches: [branch({ mutation: movingTo("default") })] })));
    expect(input.branches).toMatchObject([{ proposal: "touches_default_queue", lots: [{ lot_id: L, base: BASE, proposed: null }] }]);
    const choices = lotConflictChoices(lotConflictModel(input, effects));
    expect([choices.keep_refused, choices.adopt[0]!.refused]).toEqual([null, ["branch_not_replayable"]]);
  });

  const QUEUE = { rev: 9, waves: [["queued-1"], ["queued-2"]] };
  const over = (mutation: object, served: Record<string, unknown> = { default_queue: QUEUE }) =>
    read(answer({}, detail({ branches: [branch({ mutation })], ...served })));
  const refusedOf = (result: ReturnType<typeof read>) =>
    lotConflictChoices(lotConflictModel(result.input, result.effects)).adopt[0]!.refused;

  test("a mutation that quotes no revision and only moves a card to the default queue is replayed when the queue is served", () => {
    const result = over(overQueue([{ op: "move_members", ids: ["card-a"], from: L, to: "default" }]));
    expect(result.input.default_queue).toEqual(QUEUE);
    expect(result.input.branches).toMatchObject([
      { proposal: "replayed", lots: [{ lot_id: L, proposed: { members: ["card-b"] } }], queue: { entering: ["card-a"], leaving: [] } }
    ]);
    expect(refusedOf(result)).toEqual([]);
  });

  test("a mutation that takes cards out of the default queue at the revision served says which leave", () => {
    const result = over(overQueue([{ op: "move_members", ids: ["queued-1"], from: "default", to: L }], 9));
    expect(result.input.branches).toMatchObject([
      {
        proposal: "replayed",
        lots: [{ lot_id: L, proposed: { members: ["card-a", "card-b", "queued-1"] } }],
        queue: { entering: [], leaving: ["queued-1"] }
      }
    ]);
    expect(refusedOf(result)).toEqual([]);
  });

  test("a mutation that ranks the default queue at the revision served is replayed over the waves served and tells its ranks", () => {
    const rank = [{ op: "place", lot_id: "default", ids: ["queued-2"], at: "start" }];
    const result = over(overQueue(rank, 9, true));
    expect(result.input.branches).toMatchObject([{ proposal: "replayed", queue: { entering: [], leaving: [], ranks: [{ op: "place", ids: ["queued-2"], at: "start" }] } }]);
    expect(refusedOf(result)).toEqual([]);
  });

  test("a rank the waves served cannot take is not replayed", () => {
    const result = over(overQueue([{ op: "place", lot_id: "default", ids: ["queued-2"], before: "gone" }], 9, true));
    expect(result.input.branches).toMatchObject([{ proposal: "invalid" }]);
    expect(refusedOf(result)).toEqual(["branch_not_replayable"]);
  });

  const MOVE = [{ op: "move_members", ids: ["card-a"], from: L, to: "default" }];
  const RANK = [{ op: "place", lot_id: "default", ids: ["queued-2"], at: "start" }];
  const CLEAR = [{ op: "clear", lot_id: "default" }];
  test.each([
    ["a revision other than the one served", overQueue(MOVE, 8), { default_queue: QUEUE }, "default_queue_moved"],
    ["a rank quoting a revision other than the one served", overQueue(RANK, 8, true), { default_queue: QUEUE }, "default_queue_moved"],
    ["a default queue the principal omits", overQueue(MOVE, 9), { default_queue_omitted: "queue_over_limit" }, "default_queue_omitted"],
    ["a default queue the principal does not serve", overQueue(MOVE, 9), {}, "touches_default_queue"],
    ["a clear of the default queue, which a resolution cannot write", overQueue(CLEAR, 9, true), { default_queue: QUEUE }, "default_queue_ranked"]
  ])("a mutation over %s is not replayed, tells no queue and cannot be adopted", (_what, mutation, served, proposal) => {
    const result = over(mutation, served);
    expect(result.input.branches).toMatchObject([{ proposal }]);
    expect(result.input.branches[0]).not.toHaveProperty("queue");
    expect(refusedOf(result)).toEqual(["branch_not_replayable"]);
  });

  test("the copies of a diverged fact keep their origin, or none when unservable", () => {
    const copies = [{ fingerprint: "a".repeat(64), fact: { origin_broker_id: BROKER } }, { fingerprint: "b".repeat(64), fact: null }];
    const served = detail({ conflict_id: "fact:fact-0001", branches: copies });
    expect(read(answer({}, served), PROJECT, "fact:fact-0001").input.branches).toEqual([
      { kind: "fact", fingerprint: "a".repeat(64), origin_broker_id: BROKER },
      { kind: "fact", fingerprint: "b".repeat(64), origin_broker_id: null }
    ]);
  });

  test("a replica that holds the summary alone answers unavailable, one that read its principal is read", () => {
    const { bases, branches, current: held, effects, ...summary } = detail();
    expect(readLotConflictDetailAnswer(answer({ lot_conflicts_source: "pulled" }, summary), PROJECT, CONFLICT)).toEqual({ kind: "unavailable" });
    expect(read(answer({ lot_conflicts_source: "upstream" })).input.conflict_id).toBe(CONFLICT);
  });

  const refused: [string, unknown, string?, string?][] = [
    ["asked for another project", answer(), "github.com/vocsap/other"],
    ["asked for another conflict", answer(), PROJECT, "conflict-0002"],
    ["from a source it does not name", answer({ lot_conflicts_source: "cached" })],
    ["holding two conflicts", { broker_id: BROKER, lot_conflicts: [detail(), detail()] }],
    ["without a broker", answer({ broker_id: undefined })],
    ["whose current misses a lot", answer({}, detail({ lot_ids: [L, OTHER] }))],
    ["whose current names another lot", answer({}, detail({ current: [current(OTHER)], branches: [] }))],
    ["whose current holds a lot too many", answer({}, detail({ current: [current(), current(OTHER)] }))],
    ["with a branch on a lot outside it", answer({}, detail({ lot_ids: [OTHER], current: [current(OTHER)] }))],
    ["with a branch on a lot outside it beside one of it", answer({}, detail({ branches: [branch({ mutation: movingTo(OTHER) })] }))],
    [
      "with a branch outside it after one inside",
      answer({}, detail({ branches: [branch(), branch({ mutation_id: "mutation-0002", mutation: mutation(BASE, "Offline", OTHER) })] }))
    ],
    ["with one bad branch among good ones", answer({}, detail({ branches: [branch(), branch({ mutation_id: "x" })] }))],
    ["with a mutation its grammar refuses", answer({}, detail({ branches: [branch({ mutation: { lots: [], default_queue: null, meta: [{}], ops: [] } })] }))],
    ["with a bad base", answer({}, detail({ bases: [{ lot_id: L, base: { kind: "known" } }] }))],
    ["with a textual purge date", answer({}, detail({ current: [{ ...current(), purged: { closed_at: 3 } }] }))],
    ["with a negative revision", answer({}, detail({ current: [{ ...current(), upstream_rev: -1 }] }))],
    ["with a negative default queue revision", answer({}, detail({ default_queue_rev: -1 }))],
    ["with a fractional count of unreadable entries", answer({}, detail({ unreadable: 0.5 }))],
    ["with a card placed at rank zero", answer({}, detail({ card_places: [{ card_id: "card-a", lot_id: L, queue: 0, terminal: false }] }))],
    ["with card places that are no list", answer({}, detail({ card_places: null }))],
    [
      "with a rank of the default queue that quotes no revision",
      answer({}, detail({ branches: [branch({ mutation: { lots: [], default_queue: { expected_queue_rev: null }, meta: [], ops: [{ op: "place", lot_id: "default", ids: ["card-a"], at: "start" }] } })] }))
    ],
    ["with a default queue read at another revision", answer({}, detail({ default_queue: { rev: 8, waves: [] } }))],
    ["with a card twice in the default queue", answer({}, detail({ default_queue: { rev: 9, waves: [["card-a"], ["card-a"]] } }))],
    ["with a default queue both served and omitted", answer({}, detail({ default_queue: { rev: 9, waves: [] }, default_queue_omitted: "queue_over_limit" }))]
  ];
  test.each(refused.map(([what, raw, project = PROJECT, conflict = CONFLICT]) => [what, raw, project, conflict] as const))(
    "an answer %s throws",
    (_what, raw, project, conflict) => {
      expect(() => readLotConflictDetailAnswer(raw, project, conflict)).toThrow(/is not readable/);
    }
  );

  const PLACES = [
    { card_id: "card-done", lot_id: null, queue: null, terminal: true },
    { card_id: "card-moved", lot_id: OTHER, queue: 5, terminal: false },
    { card_id: "card-queued", lot_id: "default", queue: 2, terminal: false }
  ];

  test("keeps the places of cited cards a principal serves, and carries none from one that serves none", () => {
    expect(read(answer({}, detail({ card_places: PLACES }))).input.card_places).toStrictEqual(PLACES);
    expect(read(answer({}, detail({ card_places: [] }))).input.card_places).toStrictEqual([]);
    expect(read(answer()).input).not.toHaveProperty("card_places");
  });

  test("effects a broker does not serve are unsupported, and said nowhere", () => {
    const [result, traces] = traced(() => read(answer({}, detail({ effects: undefined }))));
    expect([result.effects, traces]).toEqual([{ kind: "unsupported" }, []]);
  });

  test.each([
    ["refused by their reader", { ...EFFECTS, facts_seq: -1 }],
    ["naming a lot outside the conflict", { ...EFFECTS, executions_total: 1, executions: [execution(OTHER, "execution-1")] }],
    [
      "naming a lot outside the conflict beside one of it",
      {
        ...EFFECTS,
        executions_total: 2,
        executions: [execution(L, "execution-1"), execution(OTHER, "execution-2")]
      }
    ]
  ])("effects %s leave the detail read, unreadable and traced", (_what, effects) => {
    const [result, traces] = traced(() => read(answer({}, detail({ effects }))));
    expect(result.effects).toEqual({ kind: "unreadable" });
    expect(traces).toHaveLength(1);
    expect(traces[0]).toContain(CONFLICT);
  });

  test.each(["facts_over_limit", "facts_over_bytes"])("effects omitted as %s are read as omitted, and said nowhere", (effects_omitted) => {
    const [result, traces] = traced(() => read(answer({}, detail({ effects: undefined, effects_omitted }))));
    expect([result.effects, traces]).toEqual([{ kind: "omitted" }, []]);
  });

  test.each([
    ["omitted for a reason outside the set", { effects: undefined, effects_omitted: "facts_over_age" }],
    ["omitted for no reason", { effects: undefined, effects_omitted: null }],
    ["both served and omitted", { effects_omitted: "facts_over_limit" }]
  ])("effects %s leave the detail read, unreadable and traced", (_what, over) => {
    const [result, traces] = traced(() => read(answer({}, detail(over))));
    expect(result.effects).toEqual({ kind: "unreadable" });
    expect(traces).toHaveLength(1);
    expect(traces[0]).toContain(CONFLICT);
  });

  const OWN = { facts_seq: 99, unreadable: 1, executions_total: 1, executions: [execution(L, "own-execution")] };
  const relayed = (over: Record<string, unknown>) => answer({ lot_conflicts_source: "upstream" }, detail(over));

  test("what a replica holds unconfirmed is read beside the effects, which stay the principal's", () => {
    const result = read(relayed({ own_effects: OWN }));
    expect(result.own).toStrictEqual({ kind: "read", effects: OWN } as never);
    expect(result.effects).toStrictEqual({ kind: "read", effects: EFFECTS } as never);
  });

  test("a replica that tells nothing of its own leaves no trace of it", () => {
    expect(read(relayed({}))).not.toHaveProperty("own");
  });

  test.each(["facts_over_limit", "facts_over_bytes"])("unconfirmed facts omitted as %s are read as omitted", (own_effects_omitted) => {
    const [result, traces] = traced(() => read(relayed({ own_effects_omitted })));
    expect([result.own, result.effects.kind, traces]).toEqual([{ kind: "omitted" }, "read", []]);
  });

  test.each([
    ["refused by their reader", { own_effects: { ...OWN, facts_seq: -1 } }],
    ["holding a key of the wire", { own_effects: { ...OWN, "marker-from-the-wire": 1 } }],
    ["served as nothing", { own_effects: null }],
    ["both served and omitted", { own_effects: OWN, own_effects_omitted: "facts_over_limit" }],
    ["naming a lot outside the conflict", { own_effects: { ...OWN, executions: [execution(OTHER, "own-execution")] } }]
  ])("unconfirmed facts %s are unreadable alone, traced without a word of the broker", (_what, over) => {
    const [result, traces] = traced(() => read(relayed(over)));
    expect([result.own, result.effects.kind]).toEqual([{ kind: "unreadable" }, "read"]);
    expect(traces).toHaveLength(1);
    expect(traces[0]).toContain(CONFLICT);
    expect(traces[0]).not.toContain("marker-from-the-wire");
  });

  test.each([{ own_effects: OWN }, { own_effects_omitted: "facts_over_limit" }])(
    "a broker answering as principal tells nothing written here",
    (over) => {
      const [result, traces] = traced(() => read(answer({}, detail(over))));
      expect(result).not.toHaveProperty("own");
      expect(traces).toEqual([]);
    }
  );

  test("the journal of unreadable effects quotes nothing the broker sent", () => {
    const [result, traces] = traced(() => read(answer({}, detail({ effects: { ...EFFECTS, "marker-from-the-wire": 1 } }))));
    expect([result.effects, traces.length]).toEqual([{ kind: "unreadable" }, 1]);
    expect(traces[0]).not.toContain("marker-from-the-wire");
  });

  test("why a detail is not readable reaches the log file and never the journal", () => {
    const refusedLot = mutation() as { lots: object[] };
    refusedLot.lots[0] = { ...refusedLot.lots[0], "marker-from-the-wire": 1 };
    const dir = mkdtempSync(join(tmpdir(), "lot-detail-log-"));
    initDeckLog(dir);
    try {
      const [, traces] = traced(() =>
        expect(() => read(answer({}, detail({ branches: [branch({ mutation: refusedLot })] })))).toThrow(/is not readable/)
      );
      expect(traces).toEqual(["the detail of a lot conflict is not readable, detail in the Deck log file"]);
      const log = readFileSync(join(dir, "main.log"), "utf-8");
      expect(log).toContain("marker-from-the-wire");
      expect(log).toContain(CONFLICT);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the lot conflict channel", () => {
  const asked: string[] = [];
  let handler: (event: unknown, ...args: unknown[]) => unknown = () => undefined;
  const channels: string[] = [];
  registerLotConflictChannel(
    (channel, fn) => {
      channels.push(channel);
      handler = fn;
    },
    async (conflictId) => {
      asked.push(conflictId);
      return { kind: "unknown" };
    }
  );

  test("passes the conflict id alone, whatever else the window sends", async () => {
    await handler(null, "fact:fact-0001", "github.com/vocsap/other", "/etc");
    expect([channels, asked]).toEqual([["roadmapSync:lotConflict"], ["fact:fact-0001"]]);
  });

  test("a detail refused by its readers comes back with its conflict id and none of the broker's words", async () => {
    const refusedLot = mutation() as { lots: object[] };
    refusedLot.lots[0] = { ...refusedLot.lots[0], "marker-from-the-wire": 1 };
    const served = answer({}, detail({ branches: [branch({ mutation: refusedLot })] }));
    let answering: typeof handler = () => undefined;
    registerLotConflictChannel(
      (_channel, fn) => {
        answering = fn;
      },
      async (conflictId) => readLotConflictDetailAnswer(served, PROJECT, conflictId)
    );
    const error = (await Promise.resolve(answering(null, CONFLICT)).catch((thrown: unknown) => thrown)) as Error;
    expect([error.message, error.cause]).toEqual([`the detail of lot conflict ${CONFLICT} is not readable`, undefined]);
  });

  test.each([[undefined], [3], [""], ["../x"], ["fact:"], ["a".repeat(65)], [["conflict-0001"]]])("refuses %p without reading", (id) => {
    const before = asked.length;
    expect(() => handler(null, id)).toThrow("requires a lot conflict id");
    expect(asked.length).toBe(before);
  });
});
