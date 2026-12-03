import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDeckRoadmapSyncPoll,
  createRoadmapSyncPoll,
  DECK_POLL_CADENCE_MS,
  ROADMAP_SYNC_POLL_BOUND_MS
} from "../desktop/src/main/roadmap-sync-poll.ts";
import { reachedWithin } from "./_bounded-await.ts";
import { computeDeckProjectKey, RoadmapRequestError, setRoadmapRequestTimeout } from "../desktop/src/main/roadmap-service.ts";
import { initDeckLog, onDeckError } from "../desktop/src/main/log.ts";
import type { RoadmapSyncConflict, RoadmapSyncEvent, RoadmapSyncStatus } from "../desktop/src/shared/types.ts";

const NO_ROUTE = new RoadmapRequestError("not found", 404, "/roadmap/sync/status");
const DOWN = new Error("connection refused");

type Answer = RoadmapSyncStatus | Error | Promise<RoadmapSyncStatus>;

function harness(first: Answer) {
  const seen = { reads: 0, conflictReads: 0, signals: [] as AbortSignal[] };
  const events: RoadmapSyncEvent[] = [];
  const info: string[] = [];
  const warned: unknown[] = [];
  const reported: unknown[] = [];
  let answer = first;
  const poll = createRoadmapSyncPoll({
    open: () => ({
      status: async (signal) => {
        seen.reads++;
        seen.signals.push(signal);
        if (answer instanceof Error) throw answer;
        return answer;
      },
      conflicts: async (): Promise<RoadmapSyncConflict[]> => {
        seen.conflictReads++;
        return [];
      }
    }),
    broadcast: (_channel, event) => events.push(event),
    logInfo: (message) => info.push(message),
    traceFailure: (error) => warned.push(error),
    reportFailure: (error) => reported.push(error)
  });
  const answers = (next: Answer): void => {
    answer = next;
  };
  const ticks = async (count: number): Promise<void> => {
    for (let i = 0; i < count; i++) await poll.poll();
  };
  return { poll, answers, ticks, seen, events, info, warned, reported };
}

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
    reportFailure: (error) => reported.push(error)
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
  let conflicts: () => Response | Promise<Response>;
  let asked: unknown[] = [];

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sync-poll-"));
    stub = Bun.serve({
      port: 0,
      fetch: async (req) => {
        if (new URL(req.url).pathname === "/roadmap/sync/status") return status();
        asked.push(((await req.json()) as { project_key: unknown }).project_key);
        return conflicts();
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

  test("gives a silent conflicts route up at the poll's one bound, under the tick, and traces it once", async () => {
    let reads = 0;
    status = () => {
      reads++;
      return Response.json({ mode: "replica" });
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
    expect(h.sent).toEqual([["roadmap:sync", { status: { mode: "local" }, conflicts: [] }]]);
  });
});
