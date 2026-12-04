import { describe, expect, test } from "bun:test";
import {
  createLotResolutionGestures,
  registerLotResolutionChannels,
  type LotResolutionGestures
} from "../desktop/src/main/lot-resolution-gestures.ts";
import { RoadmapRequestError } from "../desktop/src/main/roadmap-service.ts";
import type { LotConflictEffects, LotConflictInput, LotConflictSnapshot, LotOwnEffectsReading } from "../desktop/src/shared/roadmap-lot-conflict.ts";
import type { LotComposeResult, LotConflictDetailRead, LotResolveResult, RoadmapItem } from "../desktop/src/shared/types.ts";
import type { RoadmapSyncLotResolveRequest } from "../shared/types.ts";

const PROJECT = "github.com/vocsap/demo";
const LOT = "11111111-aaaa-4bbb-8ccc-222222222222";
const BROKER = "broker-principal-0001";
const CONFLICT = "conflict-0001";
const ADOPT = { kind: "adopt", branch: 0 };
const KEEP = { kind: "keep" };
const NEVER_ISSUED = "00000000-0000-4000-8000-000000000000";
const MINUTES_10 = 600_000;

const snapshot = (over: Partial<LotConflictSnapshot> = {}): LotConflictSnapshot => ({
  name: "Release",
  color: 2,
  closed_at: null,
  created_by: "deck",
  created_at: "2026-11-01T10:00:00.000Z",
  members: ["a", "b", "c"],
  waves: [["a"]],
  execution_refs: [],
  ...over
});

interface World {
  project: string;
  url: string;
  token: string | null;
  clock: number;
  conflict: string;
  state: LotConflictInput["state"];
  upstream_rev: number;
  facts_seq: number;
  broker_id: string;
}

function detailOf(world: World, conflict: string): LotConflictDetailRead {
  const base = { kind: "known" as const, upstream_rev: 3, snapshot: snapshot() };
  const input: LotConflictInput = {
    conflict_id: conflict,
    project_key: world.project,
    revision: 2,
    lot_ids: [LOT],
    card_ids: ["a", "b", "c"],
    reasons: ["waves"],
    state: world.state,
    merged_into: null,
    resolution_id: null,
    bases: [{ lot_id: LOT, base }],
    branches: [
      {
        kind: "mutation",
        replica_id: "replica-0001",
        mutation_id: "mutation-0001",
        proposal: "replayed",
        lots: [{ lot_id: LOT, base, proposed: snapshot({ name: "Offline", waves: [["a"], ["b"], ["c"]] }) }]
      }
    ],
    unreadable: 0,
    current: [{ lot_id: LOT, upstream_rev: world.upstream_rev, queue_rev: 4, snapshot: snapshot(), purged: null }],
    default_queue_rev: 9
  };
  const effects = { facts_seq: world.facts_seq, unreadable: 0, executions_total: 0, executions: [] };
  return { kind: "read", input, effects: { kind: "read", effects }, broker_id: world.broker_id };
}

const card = (id: string, over: Partial<RoadmapItem> = {}) =>
  ({ id, lot_id: LOT, status: "planned", inactive: false, ...over }) as RoadmapItem;

const answered = (decision: RoadmapSyncLotResolveRequest, over: Record<string, unknown> = {}) => ({
  resolution_id: decision.resolution_id,
  conflict_id: decision.conflict_id,
  outcome: "resolved",
  replayed: false,
  ...over
});

function harness() {
  const world: World = {
    project: PROJECT,
    url: "http://broker",
    token: "bearer-1",
    clock: 1_000,
    conflict: CONFLICT,
    state: "open",
    upstream_rev: 7,
    facts_seq: 12,
    broker_id: BROKER
  };
  const read: string[] = [];
  const boards: string[] = [];
  const sent: RoadmapSyncLotResolveRequest[] = [];
  const traced: { message: string; error: unknown }[] = [];
  const journalled: string[] = [];
  const script = {
    detail: (conflict: string): LotConflictDetailRead | Promise<LotConflictDetailRead> => detailOf(world, conflict),
    cards: [card("a"), card("b"), card("c")],
    send: async (decision: RoadmapSyncLotResolveRequest): Promise<unknown> => answered(decision)
  };
  const gestures = createLotResolutionGestures({
    open: () => ({ endpoint: { url: world.url, token: world.token }, projectKey: world.project }),
    now: () => world.clock,
    read: async (_endpoint, _project, conflictId) => {
      read.push(conflictId);
      return script.detail(conflictId);
    },
    cards: async (_endpoint, project) => {
      boards.push(project);
      return script.cards;
    },
    send: (_endpoint, decision) => {
      sent.push(structuredClone(decision));
      return script.send(decision);
    },
    trace: (message, error) => traced.push({ message, error }),
    reportFailure: () => journalled.push("failure")
  });
  return { gestures, world, script, read, boards, sent, traced, journalled };
}

async function shown(gestures: LotResolutionGestures, choice: object = KEEP, conflict = CONFLICT) {
  const composed = await gestures.compose(conflict, choice);
  if (!composed.ok) throw new Error(JSON.stringify(composed));
  return composed;
}

/** Resolves what was just composed, and answers both. */
async function signed(gestures: LotResolutionGestures, choice: object = KEEP) {
  const composed = await shown(gestures, choice);
  const result = await gestures.resolve(composed.preview);
  return { composed, result, again: () => gestures.resolve(composed.preview) };
}

const code = (result: LotComposeResult | LotResolveResult): string =>
  result.ok ? "ok" : result.code === "composition" ? result.refusal.code : result.code;

const refusedBy = (status: number, body?: unknown) => () =>
  Promise.reject(new RoadmapRequestError("broker said SECRET-TEXT", status, "/roadmap/sync/resolve", body));

const lost = () => Promise.reject(new TypeError("fetch failed"));

/** A reading that answers only when released. */
function held(answer: () => LotConflictDetailRead) {
  let release = (): void => {};
  const reading = new Promise<LotConflictDetailRead>((resolve) => (release = () => resolve(answer())));
  return { reading, release: () => release() };
}

describe("what the window may ask", () => {
  test("an argument out of shape is refused before anything is read", async () => {
    const { gestures, read, sent } = harness();
    const choices: unknown[] = [
      null,
      "keep",
      [KEEP],
      { kind: "merge", branch: 0 },
      { kind: "keep", branch: 0 },
      { kind: "adopt" },
      { kind: "adopt", branch: -1 },
      { kind: "adopt", branch: 0.5 },
      { kind: "adopt", branch: "0" },
      { kind: "new_lot", branch: 0, broker_id: BROKER }
    ];
    for (const choice of choices) expect([choice, code(await gestures.compose(CONFLICT, choice))]).toEqual([choice, "invalid_request"]);
    for (const conflict of ["a b", "", 7, "fact:"]) expect(code(await gestures.compose(conflict, KEEP))).toBe("invalid_request");
    const handles: unknown[] = [null, 7, "", "a-preview", `${NEVER_ISSUED}0`, `x${NEVER_ISSUED}`, { preview: NEVER_ISSUED }];
    for (const handle of handles) expect([handle, code(await gestures.resolve(handle))]).toEqual([handle, "invalid_request"]);
    expect([read.length, sent.length]).toEqual([0, 0]);
  });

  test("a branch the reading does not hold is refused, and no preview is held", async () => {
    const { gestures, sent, journalled } = harness();
    for (const branch of [1, 4_000_000_000]) {
      for (const kind of ["adopt", "new_lot"]) expect(code(await gestures.compose(CONFLICT, { kind, branch }))).toBe("invalid_request");
    }
    expect([sent, journalled]).toEqual([[], []]);
  });

  test("signing takes the preview alone: whatever else the window sends with it is not read", async () => {
    const { gestures, world, sent } = harness();
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    registerLotResolutionChannels((channel, fn) => handlers.set(channel, fn), gestures);
    const composed = (await handlers.get("roadmapSync:composeLotResolution")!(null, CONFLICT, KEEP)) as LotComposeResult;
    if (!composed.ok) throw new Error(JSON.stringify(composed));
    expect(composed.seen).toEqual({ revision: 2, facts_seq: 12 });
    world.facts_seq = 13;

    const forged = { revision: 2, facts_seq: 13 };
    const result = await handlers.get("roadmapSync:resolveLotConflict")!(null, composed.preview, forged, composed.resolution_id);

    expect([code(result as LotResolveResult), sent]).toEqual(["read_moved", []]);
    expect((await shown(gestures)).resolution_id).toBe(composed.resolution_id);
  });
});

describe("composing and signing", () => {
  test("what was composed is what leaves, bound to the broker the detail names", async () => {
    const { gestures, sent, boards } = harness();

    const { composed, result } = await signed(gestures, ADOPT);

    expect(composed.writes.map((write) => [write.lot_id, write.after.name])).toEqual([[LOT, "Offline"]]);
    expect(result).toEqual({ ok: true, outcome: "resolved", replayed: false });
    expect(sent).toMatchObject([
      { resolution_id: composed.resolution_id, broker_id: BROKER, by: "deck", project_key: PROJECT, conflict_id: CONFLICT, revision: 2 }
    ]);
    expect(boards).toEqual([PROJECT, PROJECT]);
  });

  test("keeping the principal reads no card", async () => {
    const { gestures, boards, sent } = harness();

    await signed(gestures, KEEP);

    expect([boards, sent.length]).toEqual([[], 1]);
  });

  const own = (over: Partial<LotConflictEffects> = {}): LotOwnEffectsReading => ({
    kind: "read",
    effects: { facts_seq: 99, unreadable: 0, executions_total: 0, executions: [], ...over }
  });

  test.each<[string, LotOwnEffectsReading]>([
    ["numbered apart", own()],
    ["cut", own({ executions_total: 3 })],
    ["holding unlisted entries", own({ unreadable: 2 })],
    ["unreadable", { kind: "unreadable" }],
    ["omitted", { kind: "omitted" }]
  ])("what a replica holds unconfirmed, %s, changes nothing of what is composed, seen and signed", async (_what, held) => {
    const { gestures, world, script, sent } = harness();
    const bare = await shown(gestures, ADOPT);
    script.detail = (conflict) => ({ ...(detailOf(world, conflict) as Extract<LotConflictDetailRead, { kind: "read" }>), own: held });

    expect(await gestures.resolve(bare.preview)).toMatchObject({ ok: true, outcome: "resolved" });
    const beside = await shown(gestures, ADOPT);

    expect(beside.seen).toEqual({ revision: 2, facts_seq: 12 });
    expect({ ...beside, preview: bare.preview }).toEqual(bare);
    expect(sent).toHaveLength(1);
  });

  test("a card finished, archived or inactive on the board ranks in no wave", async () => {
    const { gestures, script } = harness();
    for (const over of [{ status: "done" }, { status: "archived" }, { inactive: true }] as Partial<RoadmapItem>[]) {
      script.cards = [card("a"), card("b", over), card("c")];
      const composed = await shown(gestures, ADOPT);
      expect([over, composed.writes[0]!.after.waves]).toEqual([over, [["a"], ["c"]]]);
    }
    script.cards = [card("a"), card("b")];
    expect(await gestures.compose(CONFLICT, ADOPT)).toEqual({
      ok: false,
      code: "composition",
      refusal: { code: "card_unknown", card_ids: ["c"] }
    });
  });

  const MOVED: [string, (world: World) => void][] = [
    ["a lot revision alone", (world) => (world.upstream_rev = 8)],
    ["the facts alone, the resolution id unchanged", (world) => (world.facts_seq = 13)],
    ["the broker behind the detail, the content unchanged", (world) => (world.broker_id = "broker-principal-0002")],
    ["the broker address", (world) => (world.url = "http://elsewhere")],
    ["the broker bearer", (world) => (world.token = "bearer-2")],
    ["the project of the Deck", (world) => (world.project = "github.com/vocsap/other")]
  ];

  test.each(MOVED)("a preview is not signed once %s moved", async (_what, move) => {
    const { gestures, world, sent } = harness();
    const composed = await shown(gestures, ADOPT);
    move(world);

    const result = await gestures.resolve(composed.preview);

    expect([code(result), sent]).toEqual(["read_moved", []]);
  });

  const OMITTED = { code: "refused_by_choices", reasons: ["effects_omitted"] };
  const SHUT = snapshot({ color: null, closed_at: "2026-12-01T10:00:00.000Z", members: [], waves: [] });

  test.each([
    ["keep", KEEP, snapshot(), { code: "read_moved" }],
    ["adopt", ADOPT, snapshot(), OMITTED],
    ["new_lot", { kind: "new_lot", branch: 0 }, SHUT, OMITTED]
  ])("a preview of %s is not signed once the effects are omitted", async (_kind, choice, principal, refusal) => {
    const { gestures, world, script, sent } = harness();
    const served = (conflict: string) => {
      const detail = detailOf(world, conflict) as Extract<LotConflictDetailRead, { kind: "read" }>;
      return { ...detail, input: { ...detail.input, current: [{ ...detail.input.current[0]!, snapshot: principal }] } };
    };
    script.detail = served;
    const composed = await shown(gestures, choice);
    script.detail = (conflict) => ({ ...served(conflict), effects: { kind: "omitted" } });

    const result = await gestures.resolve(composed.preview);

    expect([result, sent]).toEqual([{ ok: false, code: "composition", refusal } as LotResolveResult, []]);
  });

  test("a detail not available, unknown or too wide is told apart and nothing is sent", async () => {
    const { gestures, script, sent } = harness();
    const composed = await shown(gestures, ADOPT);
    for (const kind of ["unavailable", "unknown", "too_wide"] as const) {
      script.detail = () => ({ kind });
      expect(code(await gestures.compose(CONFLICT, ADOPT))).toBe(`detail_${kind}`);
      expect(code(await gestures.resolve(composed.preview))).toBe(`detail_${kind}`);
    }
    expect(sent).toEqual([]);
  });

  test("a failed reading is told to the journal without its words, the error kept for the log file", async () => {
    const { gestures, script, traced, journalled, sent } = harness();
    script.detail = () => Promise.reject(new Error("SECRET-TEXT"));

    const result = await gestures.compose(CONFLICT, KEEP);

    expect([result, sent, journalled]).toEqual([{ ok: false, code: "failed" }, [], ["failure"]]);
    expect((traced[0]!.error as Error).message).toBe("SECRET-TEXT");
  });
});

describe("how long a preview holds", () => {
  test("a handle never issued is unknown, nothing read or sent", async () => {
    const { gestures, read, sent } = harness();
    await shown(gestures);

    expect(code(await gestures.resolve(NEVER_ISSUED))).toBe("preview_unknown");
    expect([read.length, sent.length]).toEqual([1, 0]);
  });

  test("a preview is signed until ten minutes after it was composed, and not from then on", async () => {
    const { gestures, world, sent } = harness();
    const early = await shown(gestures);
    world.clock += MINUTES_10 - 1;
    expect(code(await gestures.resolve(early.preview))).toBe("ok");
    const late = await shown(gestures);
    world.clock += MINUTES_10;

    expect(code(await gestures.resolve(late.preview))).toBe("preview_unknown");
    expect(sent).toHaveLength(1);
  });

  test("an answered preview is spent", async () => {
    const { gestures, sent } = harness();
    const { again } = await signed(gestures);

    expect([code(await again()), sent.length]).toEqual(["preview_unknown", 1]);
  });

  test("of two previews of one conflict the newest alone holds, even when composed alike", async () => {
    const { gestures, sent } = harness();
    const first = await shown(gestures);
    const second = await shown(gestures);
    expect(second.preview).not.toBe(first.preview);

    expect(code(await gestures.resolve(first.preview))).toBe("preview_unknown");
    expect(sent).toEqual([]);
    expect(code(await gestures.resolve(second.preview))).toBe("ok");
  });

  test("a preview replaced while its conflict was read again sends nothing", async () => {
    const { gestures, world, script, sent } = harness();
    const first = await shown(gestures);
    const slow = held(() => detailOf(world, CONFLICT));
    script.detail = () => slow.reading;
    const signing = gestures.resolve(first.preview);
    script.detail = (conflict) => detailOf(world, conflict);
    await shown(gestures);
    slow.release();

    expect([code(await signing), sent]).toEqual(["preview_unknown", []]);
  });

  const conflicts = (count: number) => Array.from({ length: count }, (_, i) => `conflict-${i}`);
  const composedEach = async (gestures: LotResolutionGestures, names: string[]) => {
    const handles: string[] = [];
    for (const name of names) handles.push((await shown(gestures, KEEP, name)).preview);
    return handles;
  };

  test("sixteen previews are held, a seventeenth evicting the one composed longest ago", async () => {
    const { gestures } = harness();
    const sixteen = await composedEach(gestures, conflicts(16));
    expect(code(await gestures.resolve(sixteen[15]!))).toBe("ok");
    const refilled = await composedEach(gestures, ["conflict-15", "conflict-16"]);

    expect(code(await gestures.resolve(sixteen[0]!))).toBe("preview_unknown");
    expect(code(await gestures.resolve(sixteen[1]!))).toBe("ok");
    expect(code(await gestures.resolve(refilled[1]!))).toBe("ok");
  });

  test("composing a conflict again makes its preview the newest", async () => {
    const { gestures } = harness();
    const sixteen = await composedEach(gestures, conflicts(16));
    const [again] = await composedEach(gestures, ["conflict-0", "conflict-16"]);

    expect(code(await gestures.resolve(sixteen[1]!))).toBe("preview_unknown");
    expect(code(await gestures.resolve(again!))).toBe("ok");
  });
});

describe("an answer that never came", () => {
  test("the same decision leaves again, unread and unchanged, although the conflict now reads resolved", async () => {
    const { gestures, world, script, read, sent, journalled } = harness();
    script.send = lost;
    const first = await signed(gestures, ADOPT);
    expect(first.result).toEqual({ ok: false, code: "no_answer" });
    expect(journalled).toHaveLength(1);
    world.state = "resolved";
    world.upstream_rev = 99;
    script.send = async (decision) => answered(decision, { replayed: true });
    const readings = read.length;

    const second = await first.again();

    expect(second).toEqual({ ok: true, outcome: "resolved", replayed: true });
    expect([read.length - readings, sent.length]).toEqual([0, 2]);
    expect(sent[1]).toEqual(sent[0]!);
    expect(code(await first.again()), "an answered decision is forgotten").toBe("preview_unknown");
  });

  const FINAL: [string, () => Promise<unknown>, string][] = [
    ["a coded refusal", refusedBy(409, { code: "lot_conflict_stale" }), "lot_conflict_stale"],
    ["a code this Deck does not know", refusedBy(400, { code: "toString" }), "refused"],
    ["a 404 naming a code this Deck does not know", refusedBy(404, { code: "new_code" }), "refused"],
    ["a refusal without a code", refusedBy(413), "refused"],
    ["a redirect naming a known code", refusedBy(307, { code: "lot_conflict_stale" }), "lot_conflict_stale"],
    ["a broker without the route", refusedBy(404), "unsupported"]
  ];
  const LOST: [string, (decision: RoadmapSyncLotResolveRequest) => Promise<unknown>, string][] = [
    ["a transport failure", lost, "no_answer"],
    ["a server failure", refusedBy(500, {}), "no_answer"],
    ["a server failure naming a code", refusedBy(502, { code: "lot_conflict_stale" }), "no_answer"],
    ["an answer naming another resolution", async (d) => answered(d, { resolution_id: "cd".repeat(32) }), "no_answer"],
    ["an answer naming another conflict", async (d) => answered(d, { conflict_id: "conflict-0002" }), "no_answer"],
    ["an outcome this Deck does not know", async (d) => answered(d, { outcome: "done" }), "no_answer"],
    ["an answer not saying whether it replayed", async (d) => answered(d, { replayed: undefined }), "no_answer"],
    ["an answer that is no object", async () => "ok", "no_answer"]
  ];

  test.each([...FINAL.map((row) => [...row, 1] as const), ...LOST.map((row) => [...row, 2] as const)])(
    "after %s the preview sends again only when no answer came",
    async (_what, send, expected, sends) => {
      const { gestures, script, sent } = harness();
      script.send = send;
      const first = await signed(gestures);
      expect(code(first.result)).toBe(expected);

      await first.again();

      expect(sent).toHaveLength(sends);
    }
  );

  test("a decision awaiting its answer is not sent to another project or broker", async () => {
    const { gestures, world, script, sent } = harness();
    script.send = lost;
    const { again } = await signed(gestures);

    for (const [key, other] of [["project", "github.com/vocsap/other"], ["url", "http://elsewhere"], ["token", "bearer-2"]] as const) {
      const kept = world[key]!;
      world[key] = other;
      expect([key, code(await again()), sent.length]).toEqual([key, "read_moved", 1]);
      world[key] = kept;
    }
    await again();
    expect(sent).toHaveLength(2);
  });

  test("a decision awaiting its answer expires with its preview", async () => {
    const { gestures, world, script, sent } = harness();
    script.send = lost;
    const { again } = await signed(gestures);
    world.clock += MINUTES_10;

    expect([code(await again()), sent.length]).toEqual(["preview_unknown", 1]);
  });

  test("a new preview of the conflict takes the place of the one awaiting its answer", async () => {
    const { gestures, script, sent } = harness();
    script.send = lost;
    const first = await signed(gestures, KEEP);
    await shown(gestures, ADOPT);

    expect([code(await first.again()), sent.length]).toEqual(["preview_unknown", 1]);
  });

  test("a late success of an earlier decision leaves the later preview held", async () => {
    const { gestures, script, sent } = harness();
    let release = (): void => {};
    script.send = (decision) => new Promise((resolve) => (release = () => resolve(answered(decision))));
    const first = await shown(gestures, KEEP);
    const earlier = gestures.resolve(first.preview);
    while (sent.length === 0) await Promise.resolve();
    const releaseEarlier = release;
    script.send = lost;
    const later = await signed(gestures, ADOPT);
    releaseEarlier();
    expect(code(await earlier)).toBe("ok");

    expect(code(await later.again())).toBe("no_answer");
    expect(sent).toHaveLength(3);
  });
});

describe("what a refusal tells", () => {
  const CODES = [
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
    "lot_conflict_too_wide"
  ];
  const REASONS = [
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
    "fact_provenance"
  ];
  const blocked = () => {
    const world = harness();
    const told = async (body: Record<string, unknown>) => {
      world.script.send = refusedBy(409, { code: "lot_resolution_blocked", ...body });
      return (await signed(world.gestures)).result;
    };
    const strange = () => world.traced.filter((entry) => entry.message.includes("does not know")).map((entry) => (entry.error as Error).message);
    return { ...world, told, strange };
  };

  test("each refusal code of the broker keeps its name, with no word of the broker beside it", async () => {
    const { gestures, script, journalled } = harness();
    for (const refusal of CODES) {
      script.send = refusedBy(409, { code: refusal, error: "SECRET-TEXT", extra: "SECRET-TEXT" });
      expect((await signed(gestures)).result).toEqual({ ok: false, code: refusal } as LotResolveResult);
    }
    expect(journalled).toEqual([]);
  });

  test("every reason the broker may give keeps its name", async () => {
    const { told, strange } = blocked();

    expect(await told({ reasons: REASONS })).toEqual({ ok: false, code: "lot_resolution_blocked", reasons: REASONS } as LotResolveResult);
    expect(strange()).toEqual([]);
  });

  test("reasons this Deck cannot name become one entry, their text kept for the log file alone", async () => {
    const { told, strange, journalled } = blocked();

    const alone = await told({ reasons: ["secret_text"] });
    const mixed = await told({ reasons: ["open_send", "toString", 7, "waves", "unrecognised"] });

    expect(alone).toEqual({ ok: false, code: "lot_resolution_blocked", reasons: ["unrecognised"] });
    expect(mixed).toEqual({ ok: false, code: "lot_resolution_blocked", reasons: ["open_send", "waves", "unrecognised"] });
    expect(strange()).toEqual(['["secret_text"]', '["toString",7,"unrecognised"]']);
    expect(journalled).toEqual([]);
  });

  test("a reason list too long or no list is left out, and its text bounded in the log file", async () => {
    const { told, strange } = blocked();
    expect(await told({ reasons: Array<string>(32).fill("open_send") })).toMatchObject({ reasons: Array<string>(32).fill("open_send") });

    for (const reasons of [Array<string>(33).fill("open_send"), "SECRET-TEXT".repeat(200)]) {
      expect(await told({ reasons })).toEqual({ ok: false, code: "lot_resolution_blocked" });
    }
    expect(strange().map((text) => text.length <= 1024 && text.length > 0)).toEqual([true, true]);
  });

  test("revision and surviving conflict pass only in their grammar", async () => {
    const { told } = blocked();

    expect(await told({ revision: 3, merged_into: "fact:conflict-0009" })).toEqual({
      ok: false,
      code: "lot_resolution_blocked",
      revision: 3,
      merged_into: "fact:conflict-0009"
    });
    for (const body of [{ revision: 0 }, { revision: "3" }, { merged_into: "SECRET TEXT" }]) {
      expect([body, await told(body)]).toEqual([body, { ok: false, code: "lot_resolution_blocked" }]);
    }
  });

  test.each<[number, unknown]>([
    [300, undefined],
    [304, undefined],
    [307, undefined],
    [400, { error: "SECRET-TEXT" }],
    [403, { error: "author 'deck' is a reserved identity (operator-not-trusted) SECRET-TEXT" }],
    [408, undefined],
    [429, { code: 7 }],
    [499, undefined]
  ])("a %i under no code refuses for good, telling its status alone", async (status, body) => {
    const { gestures, script, sent, journalled } = harness();
    script.send = refusedBy(status, body);

    const { result, again } = await signed(gestures);

    expect(result).toEqual({ ok: false, code: "refused", status } as LotResolveResult);
    expect([code(await again()), sent.length, journalled]).toEqual(["preview_unknown", 1, ["failure"]]);
  });

  test("a broker's words stay out of the answer to the renderer", async () => {
    const { gestures, script, journalled, traced } = harness();
    for (const send of [refusedBy(500, { error: "SECRET-TEXT" }), refusedBy(400, { code: "new_code", error: "SECRET-TEXT" })]) {
      script.send = send;
      const { result } = await signed(gestures);
      expect(JSON.stringify(result)).not.toContain("SECRET");
    }
    expect(journalled).toEqual(Array(2).fill("failure"));
    expect(traced.map((entry) => (entry.error as Error).message)).toEqual(Array(2).fill("broker said SECRET-TEXT"));
  });
});
