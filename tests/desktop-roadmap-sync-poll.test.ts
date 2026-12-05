import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDeckRoadmapSyncPoll,
  createRoadmapSyncPoll,
  DECK_POLL_CADENCE_MS,
  hostLabel,
  REDIRECT_REPROBE_MS,
  registerRoadmapSyncChannel,
  ROADMAP_SYNC_POLL_BOUND_MS
} from "../desktop/src/main/roadmap-sync-poll.ts";
import { reachedWithin } from "./_bounded-await.ts";
import { computeDeckProjectKey, RoadmapRequestError, setRoadmapRequestTimeout, type LotConflictList } from "../desktop/src/main/roadmap-service.ts";
import { initDeckLog, onDeckError } from "../desktop/src/main/log.ts";
import type { RoadmapLotOfflineView, RoadmapSyncConflict, RoadmapSyncEvent, RoadmapSyncStatus } from "../desktop/src/shared/types.ts";

const NO_ROUTE = new RoadmapRequestError("not found", 404, "/roadmap/sync/status");
const DOWN = new Error("connection refused");

type Answer = RoadmapSyncStatus | Error | Promise<RoadmapSyncStatus>;

const NO_LOTS: LotConflictList = { supported: true, conflicts: [], complete: true };

function harness(first: Answer, host?: string) {
  const seen = { reads: 0, conflictReads: 0, lotReads: 0, signals: [] as AbortSignal[], asked: [] as (string | undefined)[] };
  const events: RoadmapSyncEvent[] = [];
  const info: string[] = [];
  const warned: unknown[] = [];
  const reported: unknown[] = [];
  const cardFailures: unknown[] = [];
  const lotFailures: unknown[] = [];
  let answer = first;
  const world = {
    project: "own",
    now: 0,
    cards: async (): Promise<RoadmapSyncConflict[]> => [],
    lots: async (): Promise<LotConflictList> => NO_LOTS
  };
  const poll = createRoadmapSyncPoll({
    host,
    now: () => world.now,
    open: () => ({
      project: () => world.project,
      status: async (signal, project) => {
        seen.asked.push(project);
        seen.reads++;
        seen.signals.push(signal);
        if (answer instanceof Error) throw answer;
        return answer;
      },
      conflicts: async () => {
        seen.conflictReads++;
        return world.cards();
      },
      lotConflicts: async () => {
        seen.lotReads++;
        return world.lots();
      }
    }),
    broadcast: (_channel, event) => events.push(event),
    logInfo: (message) => info.push(message),
    traceFailure: (error) => warned.push(error),
    reportFailure: (error) => reported.push(error),
    reportCardsFailure: (error) => cardFailures.push(error),
    reportLotFailure: (error) => lotFailures.push(error)
  });
  const answers = (next: Answer): void => {
    answer = next;
  };
  const ticks = async (count: number): Promise<void> => {
    for (let i = 0; i < count; i++) await poll.poll();
  };
  return { poll, answers, ticks, seen, events, info, warned, reported, cardFailures, lotFailures, world };
}

const OWN_HELD = { project_key: "own", lot_id: "lot-a", conflict_id: "c-1" };
const offline = (over: Partial<RoadmapLotOfflineView> = {}): RoadmapLotOfflineView => ({
  sharing: "supported",
  blocked: [],
  blocked_total: 0,
  conflicts: [OWN_HELD],
  conflicts_total: 1,
  resolutions: [{ project_key: "own", conflict_id: "c-1", resolution_id: "resolution-1", state: "pending", code: null }],
  resolutions_total: 1,
  ...over
});
const COUNTS = { open_shape: 1, open_fact: 0, refused: 0 };
const listed = (revision: number, complete = true, conflict_id = "c-1"): LotConflictList => ({
  supported: true,
  conflicts: [{ conflict_id, revision }],
  complete
});
const card = (id: string): RoadmapSyncConflict => ({ local: { id, updated_at: "t" }, remote: { content_rev: 1 } }) as unknown as RoadmapSyncConflict;

test("the last poll that answered is read back, one that broadcast nothing included", async () => {
  const h = harness({ mode: "local", lot_conflicts: COUNTS });
  expect(h.poll.current()).toBeNull();
  await h.ticks(1);
  expect(h.poll.current()).toEqual({ projectKey: "own", event: h.events[0]! });
  h.world.project = "other";
  await h.ticks(1);
  expect(h.events).toHaveLength(1);
  expect(h.poll.current()?.projectKey).toBe("other");
});

test.each<[string, Answer]>([
  ["a broker silent on lots", { mode: "local" }],
  ["a broker without the sync route", NO_ROUTE]
])("%s is read back under no project, and a later failed poll changes nothing", async (_name, first) => {
  const h = harness(first);
  await h.ticks(1);
  const told = h.poll.current();
  expect(told).toEqual({ projectKey: null, event: h.events[0]! });
  h.answers(DOWN);
  h.poll.reprobe();
  await h.ticks(1);
  expect(h.poll.current()).toEqual(told);
});

test.each<[string, string, string | undefined]>([
  ["an empty name", "", undefined],
  ["a blank name", "  \t ", undefined],
  ["a padded name", " DESK-1 ", "DESK-1"],
  ["a long name", "d".repeat(200), "d".repeat(64)],
  ["a name hiding a character", "DESK\u202e1", "DESK<U+202E>1"],
  ["a name broken by a line feed", "DESK\n1", "DESK<U+000A>1"],
  ["a name holding a tab", "DESK\t1", "DESK<U+0009>1"]
])("the machine name shown for %s", (_what, raw, shown) => {
  expect(hostLabel(raw)).toBe(shown);
});

test.each<[string, Answer]>([
  ["a state read", { mode: "local" }],
  ["a broker without the sync route", NO_ROUTE]
])("the machine name goes with %s, broadcast and read back, and an unknown one adds nothing", async (_what, first) => {
  const named = harness(first, "DESK-1");
  await named.ticks(1);
  expect([named.events[0]!.host, named.poll.current()?.event.host]).toEqual(["DESK-1", "DESK-1"]);
  const unnamed = harness(first);
  await unnamed.ticks(1);
  expect(unnamed.events[0]).not.toHaveProperty("host");
});

test.each<[RoadmapSyncStatus["mode"], (string | undefined)[]]>([
  ["replica", [undefined, "own", "own"]],
  ["local", [undefined, undefined, undefined]],
  ["upstream", [undefined, undefined, undefined]]
])("the status of a broker seen as %s is asked about the open project once it is known to hold a journal", async (mode, asked) => {
  const h = harness({ mode });
  await h.ticks(3);
  expect(h.seen.asked).toEqual(asked);
});

test("the journal counts leave with the open project's lines alone, beside what bounds them", async () => {
  const own = { project_key: "own", lot_id: "lot-a", waiting: 1, blocked: 0 };
  const bounds = { unshared_total: 300, unshared_truncated: true as const, unshared_unreadable: 2 };
  const h = harness({ mode: "replica", lot_offline: offline({ unshared: [{ ...own, project_key: "theirs", waiting: 7 }, own], ...bounds }) });
  await h.ticks(1);
  expect(h.events[0]!.status.lot_offline).toMatchObject({ unshared: [own], ...bounds });
});

test("the current state channel serves the broadcast payload, null before a poll answered", async () => {
  const h = harness({ mode: "local", lot_conflicts: COUNTS });
  const channels = new Map<string, (event: unknown) => unknown>();
  registerRoadmapSyncChannel((channel, fn) => channels.set(channel, fn), h.poll.current);
  const read = (): unknown => channels.get("roadmapSync:current")!({});
  expect(read()).toBeNull();
  await h.ticks(1);
  expect(read()).toBe(h.events[0]!);
});

test.each<[string, RoadmapSyncStatus, number]>([
  ["a local broker announcing nothing", { mode: "local" }, 0],
  ["a replica announcing nothing", { mode: "replica" }, 0],
  ["a local broker counting lot conflicts", { mode: "local", lot_conflicts: COUNTS }, 2],
  ["a broker told to defer upstream counting lot conflicts", { mode: "upstream", lot_conflicts: COUNTS }, 2],
  ["a replica with offline lots", { mode: "replica", lot_offline: offline() }, 2],
  ["a broker whose lot counts are unreadable", { mode: "local", lot_conflicts: "unreadable" }, 2]
])("the lot list of %s is read only as its status announces it", async (_name, status, asked) => {
  const h = harness(status);
  await h.ticks(2);
  expect(h.seen.lotReads).toBe(asked);
  expect(h.events[0]!.lot_list !== undefined).toBe(asked > 0);
});

test("a failed card read keeps the status coming, with the last cards of the project said stale, reported once", async () => {
  const h = harness({ mode: "replica" });
  h.world.cards = async () => [card("a")];
  await h.ticks(1);
  h.world.cards = async () => {
    throw DOWN;
  };
  h.answers({ mode: "replica", pending_push: 2 });
  await h.ticks(3);
  expect(h.events.at(-1)).toEqual({ status: { mode: "replica", pending_push: 2 }, conflicts: [card("a")], conflicts_stale: true });
  expect([h.events.length, h.cardFailures, h.reported, h.warned]).toEqual([2, [DOWN], [], []]);
  h.world.cards = async () => [card("a")];
  await h.ticks(1);
  expect(h.events.at(-1)).not.toHaveProperty("conflicts_stale");
  h.world.cards = async () => {
    throw DOWN;
  };
  await h.ticks(1);
  expect(h.cardFailures).toHaveLength(2);
});

test("a failed lot read keeps the status coming, with the last list of that project alone", async () => {
  const h = harness({ mode: "local", lot_conflicts: COUNTS });
  h.world.lots = async () => listed(1);
  await h.ticks(1);
  h.world.lots = async () => {
    throw DOWN;
  };
  await h.ticks(2);
  expect(h.events.at(-1)!.lot_list).toEqual({ conflicts: [{ conflict_id: "c-1", revision: 1 }], complete: true, stale: true });
  h.world.project = "another";
  await h.ticks(1);
  expect(h.events.at(-1)!.lot_list).toEqual({ conflicts: [], complete: false, stale: true });
  expect([h.lotFailures, h.cardFailures]).toEqual([[DOWN], []]);
});

test("a broker that announces lot conflicts and serves no list is never read as having none", async () => {
  const h = harness({ mode: "local", lot_conflicts: COUNTS });
  h.world.lots = async () => ({ supported: false });
  await h.ticks(1);
  expect(h.events[0]!.lot_list).toEqual({ conflicts: [], complete: false, stale: true });
  expect(h.lotFailures).toHaveLength(1);
});

test("the lot read starts while the card read is still waiting", async () => {
  const h = harness({ mode: "replica", lot_offline: offline() });
  let release!: (cards: RoadmapSyncConflict[]) => void;
  h.world.cards = () => new Promise((resolve) => (release = resolve));
  const polled = h.poll.poll();
  await reachedWithin(
    (async () => {
      while (h.seen.lotReads === 0) await Bun.sleep(1);
    })(),
    "the lot read starting beside the card read",
    1000
  );
  release([]);
  await polled;
  expect(h.events).toHaveLength(1);
});

const MOVES: [string, (h: ReturnType<typeof harness>) => void][] = [
  ["a lot counter", (h) => h.answers({ mode: "local", lot_conflicts: { ...COUNTS, refused: 1 } })],
  ["a conflict revision", (h) => (h.world.lots = async () => listed(2))],
  ["one conflict taking the place of another at the same revision", (h) => (h.world.lots = async () => listed(1, true, "c-2"))],
  ["the list being cut", (h) => (h.world.lots = async () => listed(1, false))],
  [
    "a resolution",
    (h) =>
      h.answers({
        mode: "local",
        lot_conflicts: COUNTS,
        lot_offline: offline({ resolutions: [{ project_key: "own", conflict_id: "c-1", resolution_id: "resolution-1", state: "refused", code: "lot_resolution_stale" }] })
      })
  ],
  ["the lot status turning unreadable", (h) => h.answers({ mode: "local", lot_conflicts: COUNTS, lot_offline: "unreadable" })]
];

test.each(MOVES)("a move of %s alone is broadcast once", async (_name, move) => {
  const h = harness({ mode: "local", lot_conflicts: COUNTS, lot_offline: offline() });
  h.world.lots = async () => listed(1);
  await h.ticks(2);
  move(h);
  await h.ticks(2);
  expect(h.events).toHaveLength(2);
});

test("the lot status leaves with the open project's entries alone, a cut list keeping a total above its length", async () => {
  const theirs = { project_key: "theirs", lot_id: "lot-z", conflict_id: "c-9" };
  const h = harness({
    mode: "replica",
    lot_offline: offline({
      blocked: [{ project_key: "theirs", mutation_id: "mutation-1", lot_ids: ["lot-z"], code: "replay_failed" }],
      blocked_total: 1,
      conflicts: [theirs, OWN_HELD],
      conflicts_total: 300
    })
  });
  await h.ticks(1);
  const sent = h.events[0]!.status.lot_offline as RoadmapLotOfflineView;
  expect([sent.blocked, sent.blocked_total, sent.conflicts, sent.conflicts_total]).toEqual([[], 0, [OWN_HELD], 299]);
  expect([sent.resolutions.length, sent.resolutions_total]).toEqual([1, 1]);
  expect(JSON.stringify(h.events[0])).not.toContain("theirs");
});

test("a resolution of another project leaves neither its entry nor its place in the total", async () => {
  const [own] = offline().resolutions;
  const theirs = { ...own!, project_key: "theirs", conflict_id: "c-9", resolution_id: "resolution-9" };
  const h = harness({ mode: "replica", lot_offline: offline({ resolutions: [theirs, own!], resolutions_total: 2 }) });
  await h.ticks(1);
  const sent = h.events[0]!.status.lot_offline as RoadmapLotOfflineView;
  expect([sent.resolutions, sent.resolutions_total]).toEqual([[own!], 1]);
});

const quarantine = (...lots: [string, string, "pull" | "push-refused"][]) => ({
  total: lots.length,
  lots: lots.map(([project_key, lot_id, source]) => ({ project_key, lot_id, source }))
});

test("a quarantine appearing, changing where it was seen and leaving is broadcast each time", async () => {
  const h = harness({ mode: "local" });
  await h.ticks(1);
  for (const lot_quarantine of [quarantine(["own", "lot-a", "push-refused"]), quarantine(["own", "lot-a", "pull"]), undefined]) {
    h.answers({ mode: "local", lot_quarantine });
    await h.ticks(2);
  }
  expect(h.events.map((event) => event.status.lot_quarantine)).toEqual([
    undefined,
    quarantine(["own", "lot-a", "push-refused"]),
    quarantine(["own", "lot-a", "pull"]),
    undefined
  ]);
});

test("a principal's quarantine leaves with the open project's lots alone, the ones past the cut staying in the total", async () => {
  const served = quarantine(["theirs", "lot-z", "pull"], ["own", "lot-a", "pull"]);
  const h = harness({ mode: "local", lot_quarantine: { ...served, total: 300 } });
  await h.ticks(1);
  expect(h.events[0]!.status.lot_quarantine).toEqual({ total: 299, lots: [served.lots[1]!] });
  expect(JSON.stringify(h.events[0])).not.toContain("theirs");
  h.answers({ mode: "local", lot_quarantine: quarantine(["theirs", "lot-z", "pull"]) });
  await h.ticks(1);
  expect(h.events.at(-1)!.status.lot_quarantine).toBeUndefined();
});

test.each(["local", "upstream", "replica"] as const)("the status of a %s broker is read on every tick", async (mode) => {
  const h = harness({ mode });
  await h.ticks(3);
  expect(h.seen.reads).toBe(3);
  expect(h.seen.signals.every((signal) => !signal.aborted)).toBe(true);
  expect(h.events).toEqual([{ status: { mode }, conflicts: [] }]);
});

test.each<["local" | "upstream" | "replica", number]>([
  ["local", 0],
  ["upstream", 0],
  ["replica", 2]
])("card conflicts of a %s broker are asked %d time(s) in two ticks", async (mode, asked) => {
  const h = harness({ mode });
  await h.ticks(2);
  expect(h.seen.conflictReads).toBe(asked);
});

test.each(["lot_blocked_facts", "lot_unreadable_facts"] as const)("a move of %s alone is broadcast, and its disappearance too", async (counter) => {
  const h = harness({ mode: "local" });
  await h.ticks(1);
  h.answers({ mode: "local", [counter]: 1 });
  await h.ticks(2);
  h.answers({ mode: "local", [counter]: 2 });
  await h.ticks(1);
  h.answers({ mode: "local" });
  await h.ticks(1);
  expect(h.events.map((event) => event.status[counter])).toEqual([undefined, 1, 2, undefined]);
});

test("a broker without the route is told inert once and left alone until a reprobe", async () => {
  const h = harness({ mode: "local", lot_blocked_facts: 1 });
  await h.ticks(1);
  h.answers(NO_ROUTE);
  await h.ticks(3);
  expect([h.seen.reads, h.info.length, h.warned.length, h.reported.length]).toEqual([2, 1, 0, 0]);
  expect(h.events.at(-1)).toEqual({ status: { mode: "local" }, conflicts: [] });

  h.poll.reprobe();
  await h.ticks(3);
  expect([h.seen.reads, h.info.length, h.events.length]).toEqual([3, 1, 2]);

  h.poll.reprobe();
  h.answers({ mode: "local" });
  await h.ticks(2);
  expect(h.seen.reads).toBe(5);
});

test("a legacy broker reprobed during an outage stays parked", async () => {
  const h = harness(NO_ROUTE);
  await h.ticks(1);
  h.poll.reprobe();
  h.answers(DOWN);
  await h.ticks(3);
  expect([h.seen.reads, h.warned, h.reported]).toEqual([2, [DOWN], []]);
});

const REDIRECT = (status: number): RoadmapRequestError => new RoadmapRequestError("redirected", status, "/roadmap/sync/status");

test.each([300, 302, 399])("a status read redirected with %d is told inert and asked again once per cooldown, journalled once", async (status) => {
  const h = harness({ mode: "replica" });
  await h.ticks(1);
  const refusal = REDIRECT(status);
  h.answers(refusal);
  await h.ticks(3);
  h.world.now = REDIRECT_REPROBE_MS - 1;
  await h.ticks(2);
  expect([h.seen.reads, h.reported, h.warned.length, h.info.length]).toEqual([2, [refusal], 0, 0]);
  expect(h.events.at(-1)).toEqual({ status: { mode: "local" }, conflicts: [] });

  for (const waits of [1, 2]) {
    h.world.now = waits * REDIRECT_REPROBE_MS;
    await h.ticks(3);
    expect([h.seen.reads, h.reported.length]).toEqual([2 + waits, 1]);
  }
});

test.each([
  ["status", "reported"],
  ["card", "cardFailures"],
  ["lot", "lotFailures"]
] as const)("a redirected %s read parks the poll, and one mended without any reprobe resumes the three reads after the cooldown", async (read, failures) => {
  const served: RoadmapSyncStatus = { mode: "replica", lot_conflicts: { open_shape: 1, open_fact: 0, refused: 0 } };
  const h = harness(served);
  const { cards, lots } = h.world;
  const redirect = async (): Promise<never> => {
    throw REDIRECT(302);
  };
  if (read === "status") h.answers(REDIRECT(302));
  if (read === "card") h.world.cards = redirect;
  if (read === "lot") h.world.lots = redirect;
  await h.ticks(3);
  expect([h.seen.reads, h[failures].length]).toEqual([1, 1]);
  h.world.now = REDIRECT_REPROBE_MS;
  await h.ticks(3);
  expect([h.seen.reads, h[failures].length]).toEqual([2, 1]);

  h.answers(served);
  Object.assign(h.world, { cards, lots });
  const [cardReads, lotReads] = [h.seen.conflictReads, h.seen.lotReads];
  h.world.now = 2 * REDIRECT_REPROBE_MS;
  await h.ticks(2);
  expect([h.seen.reads, h.seen.conflictReads - cardReads, h.seen.lotReads - lotReads]).toEqual([4, 2, 2]);
});

test.each(["local", "upstream", "replica"] as const)("a status redirected after a %s mode is established is journalled, exactly once", async (mode) => {
  const h = harness({ mode });
  await h.ticks(1);
  h.answers(REDIRECT(302));
  await h.ticks(3);
  expect([h.reported.length, h.warned.length]).toEqual([1, 0]);
});

test.each<[string, Answer]>([
  ["served", { mode: "local" }],
  ["lost", DOWN]
])("a cooldown probe found %s lifts the park: every tick reads again, and a new redirect is journalled again", async (_name, answer) => {
  const h = harness(REDIRECT(302));
  await h.ticks(1);
  h.world.now = REDIRECT_REPROBE_MS;
  h.answers(answer);
  await h.ticks(3);
  expect(h.seen.reads).toBe(4);
  const said = h.reported.length;
  h.answers(REDIRECT(302));
  await h.ticks(1);
  expect(h.reported.length).toBe(said + 1);
});

test("a reprobe asks a poll parked on a redirect at once", async () => {
  const h = harness(REDIRECT(302));
  await h.ticks(1);
  h.poll.reprobe();
  await h.ticks(2);
  expect([h.seen.reads, h.reported.length]).toEqual([2, 1]);
});

test("a missing route is not asked again however long the poll waits, unless a reprobe finds a redirect there", async () => {
  const h = harness(NO_ROUTE);
  await h.ticks(1);
  h.world.now = 10 * REDIRECT_REPROBE_MS;
  await h.ticks(3);
  expect(h.seen.reads).toBe(1);

  h.poll.reprobe();
  h.answers(REDIRECT(302));
  await h.ticks(2);
  h.world.now = 11 * REDIRECT_REPROBE_MS;
  h.answers({ mode: "local" });
  await h.ticks(2);
  expect(h.seen.reads).toBe(4);
});

test.each(["local", "upstream"] as const)("a failure of a %s broker goes to the log file alone, once per outage", async (mode) => {
  const h = harness({ mode });
  await h.ticks(1);
  h.answers(DOWN);
  await h.ticks(3);
  expect([h.seen.reads, h.warned.length, h.reported.length]).toEqual([4, 1, 0]);
  h.answers({ mode });
  await h.ticks(1);
  h.answers(DOWN);
  await h.ticks(2);
  expect([h.warned.length, h.reported.length]).toEqual([2, 0]);
});

test.each<[string, RoadmapSyncStatus | null]>([
  ["a replica", { mode: "replica" }],
  ["a broker that never answered", null]
])("a failure of %s is reported once, and the read goes on", async (_name, before) => {
  const h = harness(before ?? DOWN);
  if (before) {
    await h.ticks(1);
    h.answers(DOWN);
  }
  await h.ticks(3);
  expect([h.seen.reads, h.reported.length, h.warned.length]).toEqual([before ? 4 : 3, 1, 0]);
});

test("a poll called while a read is running reads nothing, so no older answer lands after a newer one", async () => {
  let answerFirst!: (status: RoadmapSyncStatus) => void;
  const h = harness(new Promise<RoadmapSyncStatus>((resolve) => (answerFirst = resolve)));
  const first = h.poll.poll();
  h.answers({ mode: "local", lot_blocked_facts: 2 });
  await h.poll.poll();
  expect(h.seen.reads).toBe(1);
  expect(h.events).toEqual([]);
  answerFirst({ mode: "local", lot_blocked_facts: 1 });
  await first;
  await h.ticks(1);
  expect(h.events.map((event) => event.status.lot_blocked_facts)).toEqual([1, 2]);
});

test("a broker that cannot even be opened leaves the next poll free to read", async () => {
  let opens = 0;
  const reported: unknown[] = [];
  const poll = createRoadmapSyncPoll({
    open: () => {
      opens++;
      throw DOWN;
    },
    broadcast: () => {},
    logInfo: () => {},
    traceFailure: () => {},
    reportFailure: (error) => reported.push(error),
    reportCardsFailure: () => {},
    reportLotFailure: () => {}
  });
  await poll.poll();
  await poll.poll();
  expect([opens, reported]).toEqual([2, [DOWN]]);
});

describe("the poll as the Deck builds it", () => {
  const ENV = ["APPDATA", "XDG_CONFIG_HOME", "CLAUDE_PEERS_PORT", "CLAUDE_PEERS_BROKER_URL", "CLAUDE_PEERS_BROKER_TOKEN", "CLAUDE_PEERS_OFFLINE_REPLICA"];
  const before = ENV.map((name) => [name, process.env[name]] as const);
  let dir: string;
  let stub: ReturnType<typeof Bun.serve>;
  let status: () => Response | Promise<Response>;
  let conflicts: (body: Record<string, unknown>) => Response | Promise<Response>;
  let asked: unknown[] = [];
  let statusBodies: unknown[] = [];

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sync-poll-"));
    stub = Bun.serve({
      port: 0,
      fetch: async (req) => {
        if (new URL(req.url).pathname === "/roadmap/sync/status") {
          statusBodies.push(await req.json());
          return status();
        }
        const body = (await req.json()) as Record<string, unknown>;
        asked.push(body.project_key);
        return conflicts(body);
      }
    });
    for (const name of ENV) delete process.env[name];
    // An empty config root: the endpoint comes from the port alone, never from this machine's file.
    Object.assign(process.env, { APPDATA: dir, XDG_CONFIG_HOME: dir, CLAUDE_PEERS_PORT: String(stub.port) });
  });
  afterAll(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    setRoadmapRequestTimeout();
    onDeckError(() => {});
    stub.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  function deck(projectDir: () => string = () => dir) {
    const logs = mkdtempSync(join(dir, "logs-"));
    initDeckLog(logs);
    const journal: string[] = [];
    onDeckError((scope, text) => journal.push(`[${scope}] ${text}`));
    const sent: [string, unknown][] = [];
    asked = [];
    conflicts = () => Response.json({ items: [] });
    const poll = createDeckRoadmapSyncPoll({ projectDir, broadcast: (channel, payload) => sent.push([channel, payload]) });
    return { poll, journal, sent, log: () => readFileSync(join(logs, "main.log"), "utf-8") };
  }

  test("reads the broker the environment names and sends its state on the roadmap sync channel", async () => {
    status = () => Response.json({ mode: "local", lot_blocked_facts: 1 });
    const h = deck();
    await h.poll.poll();
    expect(h.sent).toMatchObject([["roadmap:sync", { status: { mode: "local", lot_blocked_facts: 1 }, conflicts: [] }]]);
    expect(h.sent).toHaveLength(1);
  });

  test("asks a replica for the journal counts of the open project", async () => {
    status = () => Response.json({ mode: "replica" });
    const h = deck();
    statusBodies = [];
    await h.poll.poll();
    await h.poll.poll();
    expect(statusBodies).toEqual([{}, { project_key: computeDeckProjectKey(dir) }]);
  });

  test("names the machine it runs on in what it sends", async () => {
    status = () => Response.json({ mode: "local" });
    const h = deck();
    await h.poll.poll();
    expect(hostLabel(hostname())).toBeString();
    expect((h.sent[0]![1] as RoadmapSyncEvent).host).toBe(hostLabel(hostname())!);
  });

  test("bounds the status read by its own signal, so the default request deadline journals nothing", async () => {
    status = async () => {
      await Bun.sleep(50);
      return Response.json({ mode: "local" });
    };
    setRoadmapRequestTimeout(1);
    const h = deck();
    try {
      await h.poll.poll();
    } finally {
      setRoadmapRequestTimeout();
    }
    expect([h.sent.length, h.journal]).toEqual([1, []]);
  });

  test.each<[string, RoadmapSyncStatus | null]>([
    ["status", null],
    ["card conflict", { mode: "replica" }],
    ["lot conflict", { mode: "local", lot_conflicts: { open_shape: 1, open_fact: 0, refused: 0 } }]
  ])("a redirected %s route is asked once over three ticks and journalled once", async (_name, answer) => {
    const redirect = (): Response => new Response(null, { status: 307, headers: { location: "/elsewhere" } });
    let served = 0;
    status = () => {
      served++;
      return answer ? Response.json(answer) : redirect();
    };
    const h = deck();
    conflicts = redirect;
    for (let tick = 0; tick < 3; tick++) await h.poll.poll();
    expect([served, asked.length, h.journal.length]).toEqual([1, answer ? 1 : 0, 1]);
  });

  test("asks an announced lot list for the open project, and journals its failure as its own", async () => {
    status = () => Response.json({ mode: "local", lot_conflicts: { open_shape: 1, open_fact: 0, refused: 0 } });
    const h = deck();
    conflicts = () => Response.json({ items: [], broker_id: "broker-b", lot_conflict_heads: [{ conflict_id: "c-1", revision: 3 }], complete: true });
    await h.poll.poll();
    expect(asked).toEqual([computeDeckProjectKey(dir)]);
    expect(h.sent).toMatchObject([["roadmap:sync", { lot_list: { conflicts: [{ conflict_id: "c-1", revision: 3 }], complete: true } }]]);
    conflicts = () => Response.json({ error: "boom" }, { status: 500 });
    await h.poll.poll();
    expect(h.journal).toEqual([expect.stringContaining("lot conflict read failed")]);
    expect(h.sent).toHaveLength(2);
  });

  test("a replica answer without the pulled source is stale, never empty and complete", async () => {
    status = () => Response.json({ mode: "replica", lot_offline: { sharing: "supported", blocked: [], conflicts: [], resolutions: [] } });
    const h = deck();
    let source: string | undefined;
    const heads = () => ({ items: [], broker_id: "broker-b", lot_conflict_heads: [], complete: true, lot_conflicts_source: source });
    conflicts = (body) => Response.json(body.lot_conflict_heads ? heads() : { items: [] });
    await h.poll.poll();
    expect(h.sent).toMatchObject([["roadmap:sync", { lot_list: { conflicts: [], complete: false, stale: true } }]]);
    expect(h.journal).toEqual([expect.stringContaining("lot conflict read failed")]);
    source = "pulled";
    await h.poll.poll();
    expect((h.sent.at(-1)![1] as RoadmapSyncEvent).lot_list).toStrictEqual({ conflicts: [], complete: true });
  });

  test("a lot list served in another order is the same list, broadcast once", async () => {
    status = () => Response.json({ mode: "local", lot_conflicts: { open_shape: 2, open_fact: 0, refused: 0 } });
    const h = deck();
    const served = [{ conflict_id: "c-1", revision: 1 }, { conflict_id: "c-2", revision: 4 }];
    conflicts = () => Response.json({ items: [], broker_id: "broker-b", lot_conflict_heads: served, complete: true });
    await h.poll.poll();
    served.reverse();
    await h.poll.poll();
    expect(asked).toHaveLength(2);
    expect(h.sent).toHaveLength(1);
  });

  test("asks a replica's conflicts for the project the host names at each read", async () => {
    status = () => Response.json({ mode: "replica" });
    const projects = [mkdtempSync(join(dir, "alpha-")), mkdtempSync(join(dir, "beta-"))];
    let open = projects[0]!;
    const h = deck(() => open);
    await h.poll.poll();
    open = projects[1]!;
    await h.poll.poll();
    const keys = projects.map(computeDeckProjectKey);
    expect(new Set(keys).size).toBe(2);
    expect(asked).toEqual(keys);
  });

  test.each<[string, RoadmapSyncStatus]>([
    ["card conflicts route of a replica", { mode: "replica" }],
    ["lot list route of a local broker", { mode: "local", lot_conflicts: { open_shape: 1, open_fact: 0, refused: 0 } }]
  ])("gives a silent %s up at the poll's one bound, under the tick, and traces it once", async (_name, told) => {
    let reads = 0;
    status = () => {
      reads++;
      return Response.json(told);
    };
    const h = deck();
    const bounds: number[] = [];
    const given: AbortController[] = [];
    const realTimeout = AbortSignal.timeout;
    AbortSignal.timeout = (ms: number) => {
      bounds.push(ms);
      given.push(new AbortController());
      return given.at(-1)!.signal;
    };
    try {
      for (let tick = 0; tick < 2; tick++) {
        let arrived!: () => void;
        const silent = new Promise<void>((resolve) => (arrived = resolve));
        conflicts = () => {
          arrived();
          return new Promise<Response>(() => {});
        };
        const polled = h.poll.poll();
        await reachedWithin(silent, "the conflicts read reaching the broker", 2000);
        given[tick]!.abort(new DOMException("The operation timed out.", "TimeoutError"));
        await reachedWithin(polled, "the poll giving the conflicts read up", 2000);
      }
    } finally {
      AbortSignal.timeout = realTimeout;
    }
    expect([reads, bounds]).toEqual([2, [ROADMAP_SYNC_POLL_BOUND_MS, ROADMAP_SYNC_POLL_BOUND_MS]]);
    expect(h.journal).toHaveLength(1);
    expect(ROADMAP_SYNC_POLL_BOUND_MS).toBeLessThan(DECK_POLL_CADENCE_MS);
  });

  test.each<[string, number]>([
    ["local", 0],
    ["replica", 1]
  ])("a failed read of a %s broker is in the log file, with %d journal entries", async (mode, entries) => {
    status = () => Response.json({ mode });
    const h = deck();
    await h.poll.poll();
    status = () => Response.json({ error: "boom" }, { status: 500 });
    await h.poll.poll();
    expect(h.log()).toContain("[roadmap] replication status poll failed");
    expect(h.journal).toHaveLength(entries);
  });

  test("a broker without the route is noted in the log file alone", async () => {
    status = () => new Response("not found", { status: 404 });
    const h = deck();
    await h.poll.poll();
    expect(h.log()).toContain("[roadmap] broker has no /roadmap/sync/status route");
    expect(h.journal).toEqual([]);
    expect(h.sent).toEqual([["roadmap:sync", { status: { mode: "local" }, conflicts: [], host: hostLabel(hostname()) }]]);
  });
});
