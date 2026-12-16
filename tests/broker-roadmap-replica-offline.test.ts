// What a replica reads of lots processed offline, over two real brokers with the
// flag on. A proxy this file controls records each pull and may rewrite its
// answer; a third replica with the flag off witnesses what stays unchanged.
// Every wait is on a condition of one of the brokers, never on a duration.

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LOT_DELTA_EXECUTIONS_MAX,
  LOT_EFFECT_FACTS_MAX,
  LOT_UNSHARED_MAX,
  LOT_FACT_PAGE,
  LOT_LIST_PAGE,
  LOT_READING_ITEMS_MAX,
  LOT_READING_LOTS_MAX,
  LOT_READING_PAGES_MAX,
  LOT_REVS_PAGE,
  LOT_STATE_PAGE,
  LOT_TOMBSTONE_PAGE,
  canonicalAutonomousDelta,
  parseAutonomousDelta,
  wireDeltaLots,
} from "../shared/roadmap-lot-sync.ts";
import { ROADMAP_FILE_FORMAT, ROADMAP_LOT_NAME_MAX } from "../shared/roadmap-lot.ts";
import { readLotConflictDetailAnswer } from "../desktop/src/main/roadmap-lot-detail.ts";
import { composeLotResolution } from "../desktop/src/main/roadmap-lot-resolution.ts";
import { lotConflictChoices, lotConflictModel } from "../desktop/src/shared/roadmap-lot-conflict.ts";
import { reachedWithin } from "./_bounded-await.ts";
import {
  deckAuthored,
  lotAuthored,
  groupId,
  mintRunCredential,
  openBrokerDb,
  registerAttestedInstance,
  sha256Hex,
  startBroker,
  stopBroker,
  type PostFn,
  type RunCredential,
  type TestBroker,
} from "./_helper.ts";
import { PLAN_LOG_ENV, ROW_LOG_ENV } from "./_query-count.ts";

const bearer = randomUUID();
const PK = "github.com/vocsap/replica-offline";
const WAIT_MS = 20_000;
const SLOW = 60_000;

type Answer = Record<string, any>;
interface Exchange {
  request: Record<string, unknown>;
  answer: Answer;
}

let upstream: TestBroker;
let replica: TestBroker;
let plain: TestBroker;
let proxy: ReturnType<typeof Bun.serve>;
let replicaId = "";
let upstreamBrokerId = "";
/** The pulls of the flagged replica and what it was answered. */
const exchanges: Exchange[] = [];
/** The raw body of every pull of the unflagged replica. */
const plainPulls: string[] = [];
/** Rewrites the answers served to the flagged replica. */
let rewrite: ((answer: Answer) => void) | null = null;
/** The queue mutations the flagged replica sent. */
let queueDeltas = 0;
/** Cards whose content push the proxy refuses, so that they stay pending. */
const refusedPushes = new Set<string>();
/** Handles the content pushes of the flagged replica in place of the plain forward. */
let contentPush: ((request: Answer, forward: (sent: Answer) => Promise<Response>) => Promise<Response>) | null = null;
/** Run before the proxy forwards a pull of the flagged replica, while the upstream has yet to answer it. */
let beforePull: (() => void | Promise<void>) | null = null;
/** Answers the queue mutations of the flagged replica in place of the upstream. */
let queueDeltaAnswer: ((request: Answer) => Response) | null = null;
/** The same for its lock claims and releases. */
let lockAnswer: ((request: Answer) => Response | Promise<Response>) | null = null;
/** The raw body of every queue mutation and lock request either replica sent. */
const relayed: { path: string; body: string }[] = [];
/** Run before the proxy forwards a queue mutation of the flagged replica. */
let beforeQueueDelta: (() => Promise<void>) | null = null;
/** How many answers of the upstream to the flagged replica's queue mutations are lost on the way back. */
let lostAnswers = 0;
/** Answers the resolutions the flagged replica relays in place of the upstream. */
let relayAnswer: ((request: Answer) => Response) | null = null;
/** The same for its readings of one lot conflict. */
let conflictAnswer: ((request: Answer) => Response) | null = null;
/** Answers the queue mutations of the unflagged replica in place of the upstream. */
let plainAnswer: (() => Response) | null = null;
/** The batches of lot facts the flagged replica pushed. */
const factPushes: Answer[] = [];
/** Answers those batches in place of the upstream; null forwards the batch. */
let factsAnswer: ((request: Answer) => Response | null) | null = null;
/** Cuts the flagged replica off: every request it sends meets an outage. */
let cutOff = false;
let requestsCutOff = 0;
/** The cards whose content the flagged replica pushed, with the status each carried and the pulls answered by then. */
const contentPushed: [string, string, number][] = [];
/** Where the flagged replica logs the rows it reads from the upstream card places and the lot facts. */
const rowLogDir = mkdtempSync(join(tmpdir(), "lot-rows-"));
const rowLog = join(rowLogDir, "rows.log");
const planLog = join(rowLogDir, "plans.log");

type Param = string | number | null;

function sql(broker: TestBroker, statement: string, ...params: Param[]): void {
  const db = openBrokerDb(broker.dbPath);
  try {
    db.run(statement, params);
  } finally {
    db.close();
  }
}

function rows<T = Record<string, unknown>>(broker: TestBroker, statement: string, ...params: Param[]): T[] {
  const db = openBrokerDb(broker.dbPath, { readonly: true });
  try {
    return db.query(statement).all(...params) as T[];
  } finally {
    db.close();
  }
}

const meta = (broker: TestBroker, key: string): string | null =>
  rows<{ value: string }>(broker, "SELECT value FROM roadmap_sync_meta WHERE key = ?", key)[0]?.value ?? null;

const lotCursors = () =>
  ["lot_facts_cursor", "lot_conflicts_cursor", "lot_tombstones_cursor"].map((key) => meta(replica, key));

async function until(what: string, condition: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${what}: not reached within ${WAIT_MS} ms`);
    await Bun.sleep(25);
  }
}

/** A replica asks for a page only once it has applied or refused the one before. */
async function furtherPulls(count: number): Promise<void> {
  const target = exchanges.length + count;
  await until(`${count} further pulls`, () => exchanges.length >= target);
}

const call = (path: string, body: unknown): Promise<Answer> => post(upstream, path, body);

async function post(broker: TestBroker, path: string, body: unknown): Promise<Answer> {
  const res = await fetch(`${broker.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
    body: JSON.stringify(body),
  });
  const answer = (await res.json()) as Answer;
  if (res.status !== 200) throw new Error(`${path} answered ${res.status}: ${JSON.stringify(answer)}`);
  return answer;
}

async function upstreamCard(title: string): Promise<string> {
  const answer = await call("/roadmap/upsert", { project_key: PK, title, by: "offline-seeder" });
  return answer.item.id as string;
}

const startFact = (lot_id: string, fact_id: string = randomUUID()) => ({
  fact_id,
  origin_broker_id: "broker-origin-1",
  project_key: PK,
  lot_id,
  execution_ref: `run-${randomUUID()}`,
  kind: "start",
  parents: [] as string[],
  frontier: { seen_facts: [] as string[], accepted_closed_predecessors: [] as string[] },
  payload: { epoch: 1 },
});

async function upstreamFact(fact: ReturnType<typeof startFact>): Promise<void> {
  await call("/roadmap/sync/push", { replica_id: "replica-seed-0001", facts: [fact] });
}

const INSERT_LOT =
  "INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at) VALUES (?, ?, 'lot', 'deck', '2026-01-01T00:00:00.000Z', ?)";
const CLOSED_AT = "2026-02-01T00:00:00.000Z";

function upstreamLot(id: string = randomUUID(), closedAt: string | null = null): string {
  sql(upstream, INSERT_LOT, PK, id, closedAt);
  return id;
}

/** A closed lot dropped by the upstream, which leaves its tombstone. */
function purgedLot(): string {
  const id = upstreamLot(randomUUID(), CLOSED_AT);
  sql(upstream, "DELETE FROM roadmap_lots WHERE project_key = ? AND id = ?", PK, id);
  return id;
}

function upstreamConflict(lotId: string, cardId: string): string {
  const id = randomUUID();
  sql(
    upstream,
    `INSERT INTO roadmap_sync_conflicts (conflict_id, project_key, revision, lot_ids, card_ids, bases, branches, reasons)
     VALUES (?, ?, 2, ?, ?, '[]', '[]', '["name"]')`,
    id,
    PK,
    JSON.stringify([lotId]),
    JSON.stringify([cardId])
  );
  return id;
}

const holds = (broker: TestBroker, table: string, column: string, id: string) =>
  rows(broker, `SELECT 1 FROM ${table} WHERE ${column} = ?`, id).length === 1;
const replicaHasCard = (id: string) => holds(replica, "roadmap_items", "id", id);
const replicaHasFact = (id: string) => holds(replica, "roadmap_lot_facts", "fact_id", id);
const replicaHasLot = (id: string) => holds(replica, "roadmap_lots", "id", id);
const replicaHasTombstone = (id: string) => holds(replica, "roadmap_lot_tombstones", "lot_id", id);
const replicaHasConflict = (id: string) => holds(replica, "roadmap_lot_upstream_conflicts", "conflict_id", id);

/** What every replica of this file is started with, behind the proxy. */
const replicaEnv = (): Record<string, string> => ({
  CLAUDE_PEERS_BROKER_URL: `http://127.0.0.1:${proxy.port}`,
  CLAUDE_PEERS_BROKER_TOKEN: bearer,
  CLAUDE_PEERS_OFFLINE_REPLICA: "1",
  CLAUDE_PEERS_SYNC_TICK_MS: "200",
  CLAUDE_PEERS_LOCK_SWEEP_SEC: "1",
});

beforeAll(async () => {
  upstream = await startBroker({
    CLAUDE_PEERS_BROKER_TOKEN: bearer,
    CLAUDE_PEERS_SERVE_REPLICAS: "1",
    CLAUDE_PEERS_LOT_OFFLINE: "1",
    // A fabricated lock owned by no peer here is freed by the next sweep unless it is parked: a 1 s sweep makes a missed park fail every time.
    CLAUDE_PEERS_LOCK_SWEEP_SEC: "1",
  });
  upstreamBrokerId = meta(upstream, "broker_id")!;
  proxy = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "POST" ? await req.text() : undefined;
      if (cutOff && body?.includes(replicaId)) {
        requestsCutOff += 1;
        return Response.json({ error: "cut off for a test" }, { status: 503 });
      }
      if (url.pathname === "/roadmap/sync/push" && body?.includes(replicaId)) {
        const pushed = JSON.parse(body) as Answer;
        if (pushed.item) contentPushed.push([pushed.item.id, pushed.item.status, exchanges.length]);
        if (pushed.facts && pushed.replica_id === replicaId) {
          factPushes.push(pushed);
          const fake = factsAnswer?.(pushed);
          if (fake) return fake;
        }
      }
      if (url.pathname === "/roadmap/sync/push" &&[...refusedPushes].some((id) => body?.includes(id))) {
        return Response.json({ error: "refused for a test" }, { status: 400 });
      }
      if (url.pathname === "/roadmap/sync/push" && contentPush && body?.includes(replicaId)) {
        const pushed = JSON.parse(body) as Answer;
        const forward = (sent: Answer) =>
          fetch(`${upstream.url}${url.pathname}`, {
            method: req.method,
            headers: { "content-type": "application/json", authorization: req.headers.get("authorization") ?? "" },
            body: JSON.stringify(sent),
          });
        if (pushed.item) return contentPush(pushed, forward);
      }
      if (url.pathname === "/roadmap/sync/pull" && body?.includes(replicaId)) await beforePull?.();
      if (url.pathname === "/roadmap/sync/conflicts" && conflictAnswer) return conflictAnswer(JSON.parse(body!) as Answer);
      if (url.pathname === "/roadmap/sync/resolve-relayed") {
        relayed.push({ path: url.pathname, body: body! });
        if (relayAnswer) return relayAnswer(JSON.parse(body!) as Answer);
      }
      if (url.pathname === "/roadmap/sync/queue-delta" || url.pathname === "/roadmap/sync/lock") {
        relayed.push({ path: url.pathname, body: body! });
        const fake = url.pathname === "/roadmap/sync/lock" ? lockAnswer : queueDeltaAnswer;
        if (fake && body!.includes(replicaId)) return fake(JSON.parse(body!) as Answer);
        if (url.pathname === "/roadmap/sync/queue-delta") {
          if (body!.includes(replicaId)) await beforeQueueDelta?.();
          else if (plainAnswer) return plainAnswer();
        }
      }
      const response = await fetch(`${upstream.url}${url.pathname}${url.search}`, {
        method: req.method,
        headers: { "content-type": "application/json", authorization: req.headers.get("authorization") ?? "" },
        body,
      });
      if (url.pathname === "/roadmap/sync/queue-delta" && body?.includes(replicaId)) {
        queueDeltas += 1;
        if (lostAnswers > 0) {
          lostAnswers -= 1;
          return Response.json({ error: "lost on the way back" }, { status: 503 });
        }
      }
      if (url.pathname !== "/roadmap/sync/pull" || body === undefined) return response;
      const request = JSON.parse(body) as Record<string, unknown>;
      if (request.replica_id !== replicaId) {
        plainPulls.push(body);
        return response;
      }
      const answer = (await response.json()) as Answer;
      rewrite?.(answer);
      exchanges.push({ request, answer });
      return Response.json(answer, { status: response.status });
    },
  });
  replica = await startBroker(
    { ...replicaEnv(), CLAUDE_PEERS_LOT_OFFLINE: "1", [ROW_LOG_ENV]: rowLog, [PLAN_LOG_ENV]: planLog },
    { command: ["bun", "--preload", "./tests/_query-count.ts", "broker.ts"] }
  );
  replicaId = meta(replica, "replica_id")!;
  plain = await startBroker(replicaEnv());
}, SLOW);

/** Cards the upstream holds queued keep their rank: a pull rewrites it, and a test may read it. */
function resetLocalRanks() {
  const queued = rows<{ id: string }>(
    upstream,
    "SELECT id FROM roadmap_items WHERE project_key = ? AND lot_id = 'default' AND queue IS NOT NULL",
    PK
  ).map((row) => row.id);
  sql(
    replica,
    `UPDATE roadmap_items SET queue = NULL WHERE project_key = ? AND lot_id = 'default' AND queue IS NOT NULL AND id NOT IN (${queued.map(() => "?").join(",")})`,
    PK,
    ...queued
  );
}

/** Every way the proxy departs from forwarding, undone so that a failed test does not reach the next. */
afterEach(() => {
  resetLocalRanks();
  rewrite = null;
  beforePull = null;
  queueDeltaAnswer = null;
  lockAnswer = null;
  beforeQueueDelta = null;
  lostAnswers = 0;
  relayAnswer = null;
  conflictAnswer = null;
  plainAnswer = null;
  factsAnswer = null;
  cutOff = false;
  contentPush = null;
  refusedPushes.clear();
});

afterAll(async () => {
  proxy?.stop(true);
  await Promise.all([plain, replica, upstream].filter(Boolean).map(stopBroker));
  rmSync(rowLogDir, { recursive: true, force: true });
});

let heldLot = "";
let heldFact = "";

test(
  "facts, tombstones and conflict summaries are read as observations bound to the upstream, and open no execution",
  async () => {
    heldLot = upstreamLot();
    const card = await upstreamCard("observed");
    const messagesBefore = rows(replica, "SELECT id FROM messages ORDER BY id");
    const fact = startFact(heldLot);
    heldFact = fact.fact_id;
    await upstreamFact(fact);
    const { frontier: _frontier, ...cited } = fact;
    const sentElsewhere = randomUUID();
    await upstreamFact({
      ...cited,
      fact_id: sentElsewhere,
      kind: "send",
      payload: { operator_id: "operator", operation_id: "operation", card_id: card },
    } as unknown as typeof fact);
    const claimedElsewhere = randomUUID();
    await upstreamFact({
      ...cited,
      fact_id: claimedElsewhere,
      kind: "claim",
      payload: { origin_broker_id: "broker-origin-1", operator_id: "operator", operation_id: "operation", card_id: card },
    } as unknown as typeof fact);
    const purged = purgedLot();
    const conflict = upstreamConflict(heldLot, card);

    await until(
      "the observations reach the replica",
      () =>
        replicaHasFact(heldFact) &&
        replicaHasFact(sentElsewhere) &&
        replicaHasFact(claimedElsewhere) &&
        replicaHasTombstone(purged) &&
        replicaHasConflict(conflict)
    );
    expect(
      rows(replica, "SELECT id FROM messages ORDER BY id"),
      "a pulled send or claim fact is an observation: no message is replayed from it"
    ).toEqual(messagesBefore);
    expect(
      rows(replica, "SELECT * FROM roadmap_lot_dispatched"),
      "the send registry holds only sends made on this broker: a pulled send fact adds none"
    ).toEqual([]);

    const stored = "SELECT fingerprint, execution_ref, parents, frontier, payload FROM roadmap_lot_facts WHERE fact_id = ?";
    expect(rows(replica, stored, heldFact)).toEqual(rows(upstream, stored, heldFact));
    expect(rows(replica, "SELECT COUNT(*) AS n FROM roadmap_lot_executions")).toEqual([{ n: 0 }]);
    expect(rows(replica, "SELECT * FROM roadmap_lot_upstream_conflicts WHERE conflict_id = ?", conflict)).toEqual([
      {
        conflict_id: conflict,
        project_key: PK,
        revision: 2,
        lot_ids: JSON.stringify([heldLot]),
        card_ids: JSON.stringify([card]),
        reasons: '["name"]',
        state: "open",
        merged_into: null,
        resolution_id: null,
      },
    ]);
    expect(rows(replica, "SELECT COUNT(*) AS n FROM roadmap_sync_conflicts")).toEqual([{ n: 0 }]);
    expect(rows(replica, "SELECT closed_at FROM roadmap_lot_tombstones WHERE lot_id = ?", purged)).toEqual([
      { closed_at: CLOSED_AT },
    ]);
    expect(meta(replica, "lot_upstream_broker_id")).toBe(upstreamBrokerId);
    const [last] = rows<{ facts: number; conflicts: number; tombstones: number }>(
      upstream,
      `SELECT (SELECT MAX(seq) FROM roadmap_lot_facts) AS facts,
              (SELECT MAX(change_seq) FROM roadmap_sync_conflicts) AS conflicts,
              (SELECT MAX(seq) FROM roadmap_lot_tombstones) AS tombstones`
    );
    await until("the cursors reach the last observations", () =>
      Bun.deepEquals(lotCursors(), [String(last!.facts), String(last!.conflicts), String(last!.tombstones)])
    );
  },
  SLOW
);

/** An execution of this replica and one send of it, written in SQL: a replica opens none by itself yet. */
function waitingSend(): { lot: string; ref: string } {
  const lot = randomUUID();
  const ref = randomUUID();
  sql(
    replica,
    `INSERT INTO roadmap_lot_executions
       (project_key, lot_id, epoch, state, operator_id, group_id, run_ref, controller_ref, controller_peer_id, started_at, execution_ref)
     VALUES (?, ?, 1, 'closed', 'operator', 'group', 'run', 'controller', 'peer', '2026-01-01T00:00:00.000Z', ?)`,
    PK,
    lot,
    ref
  );
  sql(
    replica,
    `INSERT INTO roadmap_lot_dispatched
       (project_key, lot_id, epoch, card_id, operator_id, operation_id, mode, target_peer_id, sent_at)
     VALUES (?, ?, 1, 'card', 'operator', ?, 'wave', 'peer', '2026-01-01T00:00:00.000Z')`,
    PK,
    lot,
    lot
  );
  return { lot, ref };
}

function forgetWaitingSend(lot: string, ref: string): void {
  sql(replica, "DELETE FROM roadmap_lot_facts WHERE execution_ref = ?", ref);
  sql(replica, "DELETE FROM roadmap_lot_dispatched WHERE lot_id = ?", lot);
  sql(replica, "DELETE FROM roadmap_lot_executions WHERE lot_id = ?", lot);
}

test(
  "a pulled fact claiming this replica's identity is set aside and never one of its chain",
  async () => {
    const { lot, ref } = waitingSend();
    const identity = meta(replica, "broker_id")!;
    // More heads than one fact may cite, all of the replica's own execution.
    const forged = Array.from({ length: 257 }, () => {
      const { frontier: _frontier, ...fact } = startFact(lot);
      return { ...fact, origin_broker_id: identity, execution_ref: ref, kind: "close", payload: {} };
    });
    const after = startFact(lot);
    try {
      // Seeded under the upstream: its own door refuses a batch leaving a lot this many heads.
      const db = openBrokerDb(upstream.dbPath);
      try {
        db.transaction(() => {
          for (const fact of forged) {
            db.run(
              `INSERT INTO roadmap_lot_facts
                 (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload)
               VALUES (?, ?, ?, ?, ?, ?, 'close', '[]', '{}')`,
              [fact.fact_id, "0".repeat(64), fact.origin_broker_id, PK, lot, ref]
            );
          }
          db.run(
            `INSERT INTO roadmap_lot_facts
               (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, frontier, payload)
             VALUES (?, ?, ?, ?, ?, ?, 'start', '[]', ?, '{"epoch":1}')`,
            [after.fact_id, "0".repeat(64), after.origin_broker_id, PK, lot, after.execution_ref, JSON.stringify(after.frontier)]
          );
        })();
      } finally {
        db.close();
      }
      await until("the facts after the forged ones reach the replica", () => replicaHasFact(after.fact_id));
      const marks = "SELECT written_here, COUNT(*) AS n FROM roadmap_lot_facts WHERE lot_id = ? GROUP BY written_here";
      expect(
        [rows(upstream, marks, lot), rows(replica, marks, lot)],
        "a fact received or pulled never takes the mark of one written here"
      ).toEqual([[{ written_here: 0, n: forged.length + 1 }], [{ written_here: 0, n: 1 }]]);

      sql(replica, "UPDATE roadmap_lot_dispatched SET settled_at = ?, settled_as = 'removed' WHERE lot_id = ?", CLOSED_AT, lot);
      await post(replica, "/roadmap/list", { project_key: PK });

      expect(rows(replica, "SELECT kind, parents, written_here FROM roadmap_lot_facts WHERE execution_ref = ?", ref)).toEqual([
        { kind: "settle", parents: "[]", written_here: 1 },
      ]);
    } finally {
      forgetWaitingSend(lot, ref);
      sql(upstream, "DELETE FROM roadmap_lot_facts WHERE lot_id = ?", lot);
    }
  },
  SLOW
);

test(
  "a fact of this replica read back from the upstream stays written here, and the next one cites it",
  async () => {
    const { lot, ref } = waitingSend();
    sql(
      replica,
      `INSERT INTO roadmap_lot_dispatched
         (project_key, lot_id, epoch, card_id, operator_id, operation_id, mode, target_peer_id, sent_at)
       VALUES (?, ?, 1, 'card-two', 'operator', ?, 'wave', 'peer', '2026-01-01T00:00:00.000Z')`,
      PK,
      lot,
      `${lot}-two`
    );
    const held = () =>
      rows<{ fact_id: string; seq: number; written_here: number; parents: string }>(
        replica,
        "SELECT fact_id, seq, written_here, parents FROM roadmap_lot_facts WHERE execution_ref = ? ORDER BY seq",
        ref
      );
    const settle = (operation: string) =>
      sql(replica, "UPDATE roadmap_lot_dispatched SET settled_at = ?, settled_as = 'removed' WHERE operation_id = ?", CLOSED_AT, operation);
    try {
      settle(lot);
      await until("the first settlement is written", () => held().length === 1);
      const [first] = held() as [ReturnType<typeof held>[number]];
      // As a replica sends its own facts: the row it holds, in the shape of the wire.
      const [row] = rows<Record<string, string>>(
        replica,
        `SELECT fact_id, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload
           FROM roadmap_lot_facts WHERE fact_id = ?`,
        first.fact_id
      ) as [Record<string, string>];
      await call("/roadmap/sync/push", {
        replica_id: replicaId,
        facts: [{ ...row, parents: JSON.parse(row.parents!), payload: JSON.parse(row.payload!) }],
      });
      const [{ seq }] = rows<{ seq: number }>(upstream, "SELECT seq FROM roadmap_lot_facts WHERE fact_id = ?", first.fact_id) as [
        { seq: number },
      ];
      await until("the replica reads its own fact back", () => Number(meta(replica, "lot_facts_cursor")) >= seq);

      expect(held(), "a copy read back is a replay: the row, its mark and its place stand").toEqual([first]);

      settle(`${lot}-two`);
      await post(replica, "/roadmap/list", { project_key: PK });
      expect(held()[1]).toMatchObject({ written_here: 1, parents: JSON.stringify([first.fact_id]) });
    } finally {
      forgetWaitingSend(lot, ref);
      sql(upstream, "DELETE FROM roadmap_lot_facts WHERE lot_id = ?", lot);
    }
  },
  SLOW
);

test(
  "a settlement waiting on a replica becomes a fact when a pull is applied",
  async () => {
    const { lot, ref } = waitingSend();
    const written = () => rows(replica, "SELECT kind FROM roadmap_lot_facts WHERE execution_ref = ?", ref);
    try {
      sql(replica, "UPDATE roadmap_lot_dispatched SET settled_at = ?, settled_as = 'removed' WHERE lot_id = ?", CLOSED_AT, lot);
      await until("the waiting settlement is written", () => written().length === 1);
      expect(written()).toEqual([{ kind: "settle" }]);
    } finally {
      forgetWaitingSend(lot, ref);
    }
  },
  SLOW
);

test(
  "a page holding one unreadable fact is refused whole: no card, no fact, no cursor",
  async () => {
    rewrite = (answer) => {
      answer.facts = [...answer.facts, { ...startFact(heldLot), token: "unlisted" }];
    };
    await furtherPulls(1);
    const before = lotCursors();
    const card = await upstreamCard("behind a bad fact");
    const fact = startFact(heldLot);
    await upstreamFact(fact);
    await furtherPulls(2);

    expect([replicaHasCard(card), replicaHasFact(fact.fact_id), lotCursors()]).toEqual([false, false, before]);

    rewrite = null;
    await until("the page applies once readable", () => replicaHasCard(card) && replicaHasFact(fact.fact_id));
  },
  SLOW
);

test(
  "a page whose storage fails moves no cursor",
  async () => {
    const fact = startFact(heldLot);
    sql(
      replica,
      `CREATE TRIGGER refuse_one_fact BEFORE INSERT ON roadmap_lot_facts WHEN new.fact_id = '${fact.fact_id}'
       BEGIN SELECT RAISE(ABORT, 'refused for a test'); END`
    );
    try {
      await furtherPulls(1);
      const cursors = () => [...lotCursors(), meta(replica, "upstream_cursor")];
      const before = cursors();
      // The fact goes first, so that no page holds what follows without it.
      await upstreamFact(fact);
      const card = await upstreamCard("behind a failed write");
      const conflict = upstreamConflict(heldLot, card);
      await furtherPulls(3);

      expect([cursors(), replicaHasCard(card), replicaHasConflict(conflict)]).toEqual([before, false, false]);

      sql(replica, "DROP TRIGGER refuse_one_fact");
      await until("the page applies once storable", () => replicaHasCard(card) && replicaHasFact(fact.fact_id));
    } finally {
      sql(replica, "DROP TRIGGER IF EXISTS refuse_one_fact");
    }
  },
  SLOW
);

test(
  "no lot is adopted and no tombstone dropped before the snapshot is complete",
  async () => {
    rewrite = (answer) => {
      answer.snapshot_complete = false;
    };
    await furtherPulls(1);
    const fresh = upstreamLot();
    // Purged then inserted again: listed among the lot states, and still tombstoned upstream.
    const restored = purgedLot();
    upstreamLot(restored, CLOSED_AT);
    // Only a reading begun after the lot came back lists it, and one is begun when the pass in progress ends.
    const listsRestored = ({ answer }: Exchange) =>
      (answer.lot_states as { lot_id: string }[]).some((state) => state.lot_id === restored);
    await until("an unfinished reading lists the restored lot", () => exchanges.some(listsRestored));
    await furtherPulls(1);

    expect([replicaHasLot(fresh), replicaHasLot(restored), replicaHasTombstone(restored)]).toEqual([false, false, true]);

    rewrite = null;
    // A reading begun before the lot came back does not list it: the next one does.
    await until(
      "a complete reading adopts the lots and drops the tombstone",
      () => replicaHasLot(fresh) && replicaHasLot(restored) && !replicaHasTombstone(restored)
    );
  },
  SLOW
);

test(
  "a lot changed between two pages of one reading gives no base that pairs its old revision with newer cards",
  async () => {
    const lot = upstreamLot();
    const late = await upstreamCard("enters between two pages");
    await caughtUp(lot);
    const before = stateOf(lot)!;
    let completing: Answer | null = null;
    // The first page naming the renamed lot is left unfinished, and a card enters that lot before the next one.
    rewrite = (opening) => {
      const states = opening.lot_states as { lot_id: string; upstream_rev: number }[];
      if (!states.some((state) => state.lot_id === lot && state.upstream_rev !== before.upstream_rev)) return;
      opening.snapshot_complete = false;
      beforePull = () => {
        beforePull = null;
        move(upstream, late, lot, 1);
        rewrite = (answer) => {
          if (completing === null) completing = answer;
          else answer.snapshot_complete = false;
        };
      };
    };
    sql(upstream, "UPDATE roadmap_lots SET name = 'renamed before the reading' WHERE id = ?", lot);
    await until("the reading completes", () => completing !== null);
    await furtherPulls(1);

    expect([stateOf(lot), places(late)]).toEqual([before, [[lot, 1]]]);
    const { snapshot_complete, lot_states_latest, lot_states_high_water } = completing as unknown as Answer;
    expect([snapshot_complete, lot_states_latest > lot_states_high_water]).toEqual([true, true]);

    rewrite = null;
    await caughtUp(lot);
    expect(stateOf(lot)!.base!.snapshot).toMatchObject({ name: "renamed before the reading", members: [late] });
  },
  SLOW
);

test(
  "the high-water mark goes back until the reading ends, and the next one starts without lot state cursors",
  async () => {
    const first = exchanges.length;
    const db = openBrokerDb(upstream.dbPath);
    let last = "";
    try {
      db.transaction(() => {
        for (let i = 0; i < 501; i++) {
          last = randomUUID();
          db.run(INSERT_LOT, [PK, last, null]);
        }
      })();
    } finally {
      db.close();
    }
    await until("the large reading is adopted", () => replicaHasLot(last));
    await furtherPulls(2);

    const seen = exchanges.slice(first);
    const followed = seen.slice(0, -1).map(({ answer }, i) => ({ answer, next: seen[i + 1]!.request }));
    expect(followed.some(({ answer }) => answer.snapshot_complete === false)).toBe(true);
    expect(followed.map(({ next }) => [next.lot_states_since, next.lot_states_high_water])).toEqual(
      followed.map(({ answer }) =>
        answer.snapshot_complete ? [undefined, undefined] : [answer.lot_states_next, answer.lot_states_high_water]
      )
    );
  },
  SLOW
);

test(
  "an upstream under another broker id gives nothing of its lots, said once, while cards keep flowing",
  async () => {
    rewrite = (answer) => {
      answer.broker_id = "broker-somebody-else";
    };
    await furtherPulls(1);
    const before = lotCursors();
    const lot = upstreamLot();
    const fact = startFact(lot);
    await upstreamFact(fact);
    const card = await upstreamCard("from somebody else");
    await until("the card still arrives", () => replicaHasCard(card));
    await furtherPulls(2);

    expect([replicaHasFact(fact.fact_id), replicaHasLot(lot), lotCursors()]).toEqual([false, false, before]);
    expect(meta(replica, "lot_upstream_broker_id")).toBe(upstreamBrokerId);
    const log = join(replica.env.CLAUDE_PEERS_LOG_DIR!, "broker.log");
    expect(existsSync(log)).toBe(true);
    expect(readFileSync(log, "utf8").split("is broker broker-somebody-else").length - 1).toBe(1);

    rewrite = null;
    await until("the bound upstream is read again", () => replicaHasFact(fact.fact_id) && replicaHasLot(lot));
  },
  SLOW
);

test(
  "a lot the upstream leaves out of its answers is kept",
  async () => {
    rewrite = (answer) => {
      answer.lot_states = [];
      answer.lots = [];
      // A paged list is never empty: an upstream holding no lot names no cursor.
      delete answer.lots_next;
    };
    await furtherPulls(1);
    const card = await upstreamCard("after the lot left the answers");
    await until("a later reading completes", () => replicaHasCard(card));
    await furtherPulls(1);

    expect(replicaHasLot(heldLot)).toBe(true);
    rewrite = null;
  },
  SLOW
);

test(
  "a fact served again with another content leaves the held copy, and the replica opens no conflict",
  async () => {
    const held = () => rows(replica, "SELECT * FROM roadmap_lot_facts WHERE fact_id = ?", heldFact);
    const before = held();
    rewrite = (answer) => {
      answer.facts = [startFact(heldLot, heldFact)];
    };
    await furtherPulls(1);
    const card = await upstreamCard("beside a diverged fact");
    await until("the page carrying the other copy applies", () => replicaHasCard(card));

    expect(held()).toEqual(before);
    expect(rows(replica, "SELECT COUNT(*) AS n FROM roadmap_sync_conflicts")).toEqual([{ n: 0 }]);
    rewrite = null;
  },
  SLOW
);

const withoutOfflineLots = (answer: Answer): void => {
  delete answer.lot_offline_protocol;
  delete answer.snapshot_complete;
};

const placed = (id: string) =>
  rows(replica, "SELECT title, lot_id, queue FROM roadmap_items WHERE id = ?", id)[0];
const pendingMoves = () => rows(replica, "SELECT sent_at FROM roadmap_queue_outbox");

/** The state the replica keeps of one lot, its snapshots parsed. */
function stateOf(lotId: string) {
  const row = rows<{ upstream_rev: number | null; base: string | null; remote_state: string | null }>(
    replica,
    "SELECT upstream_rev, base, remote_state FROM roadmap_lot_sync_state WHERE lot_id = ?",
    lotId
  )[0];
  return (
    row && {
      upstream_rev: row.upstream_rev,
      base: row.base === null ? null : (JSON.parse(row.base) as Answer),
      remote: row.remote_state === null ? null : (JSON.parse(row.remote_state) as Answer),
    }
  );
}

const upstreamRev = (lotId: string): number =>
  rows<{ coordination_rev: number }>(
    upstream,
    "SELECT coordination_rev FROM roadmap_lot_sync_state WHERE lot_id = ?",
    lotId
  )[0]!.coordination_rev;

/** A reading complete at the upstream's present revision of each lot has been applied. */
const caughtUp = (...lotIds: string[]): Promise<void> =>
  until("the replica takes in the lots as the upstream holds them", () =>
    lotIds.every((id) => stateOf(id)?.upstream_rev === upstreamRev(id))
  );

/** Runs `act` while a pull of the flagged replica is on its way, its answer yet to arrive. */
function whileAPullTravels(act: () => Promise<unknown>): Promise<unknown> {
  return new Promise((done, failed) => {
    beforePull = async () => {
      beforePull = null;
      await act().then(done, failed);
    };
  });
}

/**
 * The cursors as a broker that records no upstream card place leaves them, past
 * every row: only a pull that starts over serves one again.
 */
const moveUpstreamCursor = () =>
  sql(
    replica,
    "UPDATE roadmap_sync_meta SET value = '999999999' WHERE key IN ('upstream_cursor', 'upstream_lot_cursor')"
  );

const move = (broker: TestBroker, cardId: string, lotId: string | null, rank: number | null) =>
  sql(broker, "UPDATE roadmap_items SET lot_id = ?, queue = ? WHERE id = ?", lotId, rank, cardId);

async function upstreamMember(title: string, lotId: string, rank: number | null): Promise<string> {
  const card = await upstreamCard(title);
  move(upstream, card, lotId, rank);
  return card;
}

/** A card the replica first meets already placed, which no upsert door allows for a directive. */
function upstreamPlacedCard(kind: string, lotId: string, rank: number): string {
  const id = randomUUID();
  sql(
    upstream,
    `INSERT INTO roadmap_items (id, project_key, kind, title, directive, created_at, updated_at, lot_id, queue)
     VALUES (?, ?, ?, 'placed at birth', ?, datetime('now'), datetime('now'), ?, ?)`,
    id,
    PK,
    kind,
    kind === "directive" ? "clear" : null,
    lotId,
    rank
  );
  return id;
}

const places = (...cardIds: string[]) =>
  cardIds.map((id) => {
    const row = placed(id);
    return row === undefined ? undefined : [row.lot_id, row.queue];
  });

const upstreamPlaces = (cardId: string) =>
  rows(replica, "SELECT project_key, lot_id, wave_rank FROM roadmap_lot_upstream_places WHERE card_id = ?", cardId);

test.each<[string, (answer: Answer) => void]>([
  ["another broker id", (answer) => void (answer.broker_id = "broker-somebody-else")],
  ["no offline lots", withoutOfflineLots],
])(
  "once bound, a page naming %s brings card content and places nothing until the bound upstream is back",
  async (_, disguise) => {
    const queued = await upstreamCard("queued here while away");
    const moved = await upstreamCard("still here");
    await until("both cards arrive", () => replicaHasCard(queued) && replicaHasCard(moved));
    const bound = upstreamLot();
    await caughtUp(bound);
    const base = stateOf(bound)!.base;
    rewrite = (answer) => {
      disguise(answer);
      answer.lot_queue_revs = { [PK]: { default: 4242 } };
      answer.queue_revs = { [PK]: 4242 };
      delete answer.lot_queue_revs_next;
    };
    await furtherPulls(1);
    const sent = queueDeltas;
    await post(replica, "/roadmap/upsert", { project_key: PK, id: queued, queue: 1, by: "offline-seeder" });
    sql(upstream, "UPDATE roadmap_lots SET name = 'renamed away' WHERE id = ?", bound);
    const lot = upstreamLot();
    const place = "UPDATE roadmap_items SET lot_id = ?, queue = 3, title = ? WHERE id = ?";
    sql(upstream, place, lot, "moved upstream", moved);
    const born = await upstreamCard("born away");
    sql(upstream, place, lot, "born in a lot", born);
    await until(
      "the content arrives",
      () => placed(moved)?.title === "moved upstream" && placed(born)?.title === "born in a lot"
    );
    await furtherPulls(2);

    expect([placed(moved), placed(born)]).toEqual([
      { title: "moved upstream", lot_id: null, queue: null },
      { title: "born in a lot", lot_id: null, queue: null },
    ]);
    expect(replicaHasLot(lot)).toBe(false);
    expect(rows(replica, "SELECT 1 FROM roadmap_queue_upstream WHERE rev = 4242")).toEqual([]);
    expect([queueDeltas, pendingMoves()]).toEqual([sent, [{ sent_at: null }]]);
    expect([stateOf(bound)!.base, upstreamPlaces(moved), upstreamPlaces(born)]).toEqual([base, [], []]);

    rewrite = null;
    await until(
      "the bound upstream places the cards and takes the move",
      () =>
        placed(moved)?.lot_id === lot && placed(born)?.lot_id === lot && replicaHasLot(lot) && pendingMoves().length === 0
    );
    expect([placed(moved)?.queue, queueDeltas > sent]).toEqual([3, true]);
    await caughtUp(bound);
    expect([stateOf(bound)!.base!.snapshot.name, upstreamPlaces(moved)]).toEqual([
      "renamed away",
      [{ project_key: PK, lot_id: lot, wave_rank: 3 }],
    ]);
  },
  SLOW
);

const lockOf = (id: string) =>
  rows(
    replica,
    `SELECT locked, locked_by, locked_group, locked_by_token, locked_at, lock_scope, lock_contested_by
       FROM roadmap_items WHERE id = ?`,
    id
  )[0];
const unlocked = {
  locked: 0,
  locked_by: null,
  locked_group: null,
  locked_by_token: null,
  locked_at: null,
  lock_scope: null,
  lock_contested_by: "[]",
};

test(
  "once bound, a page without lot authority neither sets nor removes a lock",
  async () => {
    const lock = (id: string, title: string) =>
      sql(
        upstream,
        `UPDATE roadmap_items SET locked = 1, locked_by = 'deck', locked_at = datetime('now'), title = ?,
           lock_parked_at = datetime('now'), lock_parked_by = 'deck',
           lock_contested_by = '["agent@another-replica"]' WHERE id = ?`,
        title,
        id
      );
    const taken = await upstreamCard("free");
    const freed = await upstreamCard("to be locked");
    lock(freed, "locked by the bound upstream");
    await until(
      "the replica holds one lock of the bound upstream",
      () => replicaHasCard(taken) && placed(freed)?.title === "locked by the bound upstream"
    );
    const held = lockOf(freed);
    expect(held).toMatchObject({ locked: 1, locked_by: "deck", lock_scope: "remote" });

    rewrite = (answer) => {
      answer.broker_id = "broker-somebody-else";
    };
    await furtherPulls(1);
    lock(taken, "locked away");
    sql(
      upstream,
      `UPDATE roadmap_items SET locked = 0, locked_by = NULL, locked_at = NULL, lock_contested_by = '[]',
         lock_parked_at = NULL, lock_parked_by = NULL, title = 'freed away' WHERE id = ?`,
      freed
    );
    const born = await upstreamCard("born unlocked");
    lock(born, "born locked away");
    await until(
      "the content arrives",
      () =>
        placed(taken)?.title === "locked away" &&
        placed(freed)?.title === "freed away" &&
        placed(born)?.title === "born locked away"
    );

    expect([lockOf(taken), lockOf(freed), lockOf(born)]).toEqual([unlocked, held, unlocked]);

    rewrite = null;
    await until(
      "the bound upstream sets and removes the locks",
      () => lockOf(taken)?.locked === 1 && lockOf(born)?.locked === 1 && lockOf(freed)?.locked === 0
    );
  },
  SLOW
);

test(
  "before any upstream is bound, a page announcing no offline lots places lots as any replica does",
  async () => {
    let card = "";
    let lot = "";
    try {
      await whileAPullTravels(async () => {
        sql(replica, "DELETE FROM roadmap_sync_meta WHERE key = 'lot_upstream_broker_id'");
        lot = upstreamLot();
        rewrite = withoutOfflineLots;
      });

      await until("the lot is adopted", () => replicaHasLot(lot));
      card = await upstreamCard("locked before any binding");
      await until("the card arrives", () => replicaHasCard(card));
      lockAnswer = () => Response.json({ scope: "global" });
      sql(
        replica,
        `UPDATE roadmap_items SET locked = 1, locked_by = 'deck', locked_at = datetime('now'), lock_scope = 'local',
           lock_parked_at = datetime('now'), lock_parked_by = 'deck' WHERE id = ?`,
        card
      );
      await until("an answer naming none is taken", () =>
        rows(replica, "SELECT 1 FROM roadmap_items WHERE id = ? AND lock_scope = 'global'", card).length === 1
      );
      expect(lockBodies(card)).toContain(claimBody(replicaId, card));
    } finally {
      sql(
        replica,
        "UPDATE roadmap_items SET locked = 0, locked_by = NULL, locked_at = NULL, lock_scope = NULL, lock_parked_at = NULL, lock_parked_by = NULL WHERE id = ?",
        card
      );
      lockAnswer = null;
      rewrite = null;
    }
    await until("an upstream is bound again", () => meta(replica, "lot_upstream_broker_id") === upstreamBrokerId);
  },
  SLOW
);

test(
  "a reading is refused once its pages pass the entry bound",
  async () => {
    const states = Array.from({ length: LOT_STATE_PAGE }, () => ({
      project_key: PK,
      lot_id: randomUUID(),
      upstream_rev: 0,
    }));
    const facts = Array.from({ length: LOT_FACT_PAGE }, () => startFact(heldLot));
    const tombstones = Array.from({ length: LOT_TOMBSTONE_PAGE }, () => ({
      project_key: PK,
      lot_id: randomUUID(),
      closed_at: CLOSED_AT,
      final_queue_rev: 0,
    }));
    rewrite = (answer) => {
      Object.assign(answer, { lot_states: states, facts, tombstones, snapshot_complete: false });
    };
    const log = join(replica.env.CLAUDE_PEERS_LOG_DIR!, "broker.log");

    await until("a reading reaches its bound", () =>
      readFileSync(log, "utf8").includes(`more than ${LOT_READING_ITEMS_MAX} entries`)
    );
    rewrite = null;
  },
  SLOW
);

const lastSync = async (broker: TestBroker): Promise<string | null> =>
  ((await post(broker, "/roadmap/sync/status", {})).last_sync_at as string | undefined) ?? null;

/** Waits for the replica to end this many passes: its `last_sync_at` moves once at the end of each. */
async function replicaPasses(count: number): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  let seen = 0;
  let last = await lastSync(replica);
  while (seen < count) {
    if (Date.now() > deadline) throw new Error(`${count} passes: ${seen} reached within ${WAIT_MS} ms`);
    await Bun.sleep(25);
    const now = await lastSync(replica);
    if (now !== last) {
      seen += 1;
      last = now;
    }
  }
}

/** Rewrites the answers into the pages of a reading that never completes: no card, the states cursor on by one a page. */
function endlessReading(): (answer: Answer) => void {
  let raised = -1;
  let next = 0;
  return (answer) => {
    // The first page of a reading names the mark, the later ones echo it.
    if (answer.lot_states_high_water !== raised) {
      raised = answer.lot_states_high_water + 1000;
      answer.lot_states_high_water = raised;
      next = 0;
    }
    next += 1;
    Object.assign(answer, {
      items: [],
      next_rev: 0,
      snapshot_complete: false,
      lot_states_next: next,
      lot_states_latest: raised,
    });
  };
}

/** Waits for a pass of the replica to end, so that the next pull is the first page of a pass. */
async function atPassStart(): Promise<void> {
  const last = await lastSync(replica);
  const deadline = Date.now() + WAIT_MS;
  while ((await lastSync(replica)) === last) {
    if (Date.now() > deadline) throw new Error(`a pass to end: not reached within ${WAIT_MS} ms`);
    await Bun.sleep(10);
  }
}

const CURSOR_KEYS = [
  "upstream_cursor",
  "upstream_lot_cursor",
  "lot_places_cursor",
  "lot_facts_cursor",
  "lot_conflicts_cursor",
  "lot_tombstones_cursor",
];

/** One cursor of a reading goes on by one over three pages that bring nothing, then the reading completes. */
const MOVING_CURSORS: [string, (answer: Answer, step: number, from: Record<string, number>) => void][] = [
  ["card cursor", (answer, step, from) => void (step <= 3 && (answer.next_rev = from.upstream_cursor! + step))],
  ["facts cursor", (answer, step, from) => void (step <= 3 && (answer.facts_next = from.lot_facts_cursor! + step))],
  ["conflicts cursor", (answer, step, from) => void (step <= 3 && (answer.conflicts_next = from.lot_conflicts_cursor! + step))],
  ["tombstones cursor", (answer, step, from) => void (step <= 3 && (answer.tombstones_next = from.lot_tombstones_cursor! + step))],
  [
    "lot states cursor",
    (answer, step) => {
      if (step === 1) {
        answer.lot_states_high_water += 3;
        answer.lot_states_next = answer.lot_states_high_water - 2;
      }
      if (step === 2) answer.lot_states_next = answer.lot_states_high_water - 1;
      answer.lot_states_latest = answer.lot_states_high_water;
    },
  ],
];

for (const [cursor, advance] of MOVING_CURSORS) {
  test(
    `a reading whose ${cursor} alone still moves runs on within its pass, though no card or fact comes`,
    async () => {
      const saved = Object.fromEntries(CURSOR_KEYS.map((key) => [key, meta(replica, key)]));
      const from = Object.fromEntries(CURSOR_KEYS.map((key) => [key, Number(saved[key] ?? 0)]));
      const passOfPull: (string | null)[] = [];
      let step = 0;
      try {
        await atPassStart();
        beforePull = async () => {
          passOfPull.push(await lastSync(replica));
        };
        rewrite = (answer) => {
          step += 1;
          advance(answer, step, from);
          if (step <= 3) answer.snapshot_complete = false;
        };
        await until("four pages are read", () => step >= 4);
        rewrite = null;
        await replicaPasses(1);
      } finally {
        rewrite = null;
        beforePull = null;
        const db = openBrokerDb(replica.dbPath);
        try {
          db.transaction(() => {
            for (const [key, value] of Object.entries(saved)) {
              if (value !== null) db.run("UPDATE roadmap_sync_meta SET value = ? WHERE key = ?", [value, key]);
            }
          })();
        } finally {
          db.close();
        }
      }

      expect(new Set(passOfPull.slice(0, 4)).size, "the four pages belong to one pass").toBe(1);
    },
    SLOW
  );
}

/** An unreadable fact under the upstream, which stops every reading of the facts before it. */
function stickReading(): string {
  const fact = randomUUID();
  sql(
    upstream,
    `INSERT INTO roadmap_lot_facts
       (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload)
     VALUES (?, ?, 'broker-origin-1', ?, ?, 'run-stuck', 'send', '[]', '{"x":1}')`,
    fact,
    "0".repeat(64),
    PK,
    randomUUID()
  );
  return fact;
}
const mendReading = (fact: string) =>
  sql(upstream, `UPDATE roadmap_lot_facts SET payload = '{"operator_id":"o","operation_id":"p","card_id":"c"}' WHERE fact_id = ?`, fact);
/** The last page the replica was given brought no fact and left the reading incomplete. */
const readingStuck = (): boolean => {
  const answer = exchanges.at(-1)?.answer;
  return answer?.snapshot_complete === false && answer.facts.length === 0;
};

test(
  "a pass over a reading stuck before an unreadable fact ends on the first page that moves nothing",
  async () => {
    const plainPassesBefore = plainPulls.length;
    const fact = stickReading();
    const log = join(replica.env.CLAUDE_PEERS_LOG_DIR!, "broker.log");
    const logged = readFileSync(log, "utf8").length;
    try {
      await until("the reading stops before the row", readingStuck);
      await replicaPasses(2);
      const settled = exchanges.length;

      await replicaPasses(4);

      // The lot states are read again from the start each pass, a few pages of them when many lots are held.
      expect(exchanges.length - settled, "a few pages a pass, never the hundred of the page cap").toBeLessThanOrEqual(40);
      expect(exchanges.at(-1)!.answer.snapshot_complete, "a reading short of a fact is no snapshot").toBe(false);
      expect(readFileSync(log, "utf8").slice(logged)).not.toContain("page cap");
      expect((await post(upstream, "/roadmap/sync/status", {})).lot_unreadable_facts).toBe(1);
      expect(plainPulls.length, "a replica without the flag goes on pulling as before").toBeGreaterThan(plainPassesBefore);
      expect(Object.keys(await post(plain, "/roadmap/sync/status", {}))).not.toContain("lot_unreadable_facts");
    } finally {
      mendReading(fact);
    }
    await until("the reading completes once the row reads", () => exchanges.at(-1)?.answer.snapshot_complete === true);
    await until("the replica holds the fact", () => replicaHasFact(fact));
    expect((await post(upstream, "/roadmap/sync/status", {})).lot_unreadable_facts).toBeUndefined();
  },
  SLOW
);

test(
  "default queue entries wait while the pull cannot finish its reading, though the upstream queue moved on",
  async () => {
    forgetGestures();
    const [one, two, three] = (await pulledCards("held one", "held two", "held three")) as [string, string, string];
    for (const [index, id] of [one, two, three].entries()) {
      await call("/roadmap/upsert", { project_key: PK, id, queue: index + 1, by: "offline-seeder" });
    }
    await until("the cards arrive queued", () => [one, two, three].every((id) => placed(id)?.queue != null));
    await until("their revision is adopted", () => adoptedDefaultRev() === upstreamDefaultRev());
    const queueDeltasSent = () =>
      relayed.filter((request) => request.path === "/roadmap/sync/queue-delta" && request.body.includes(replicaId)).length;
    const fact = stickReading();
    try {
      await until("the reading stops before the row", readingStuck);
      const adopted = adoptedDefaultRev();
      await call("/roadmap/upsert", { project_key: PK, id: three, queue: 9, by: "offline-seeder" });
      expect(upstreamDefaultRev(), "the upstream queue moved on").toBeGreaterThan(adopted);
      const before = queueDeltasSent();
      await post(replica, "/roadmap/upsert", { project_key: PK, id: one, queue: 7, by: "offline-seeder" });
      await post(replica, "/roadmap/upsert", { project_key: PK, id: two, queue: 8, by: "offline-seeder" });

      await replicaPasses(3);

      expect(queueDeltasSent() - before, "nothing leaves on a revision that may be stale").toBe(0);
      // The second gesture joins the first, which has not left.
      const entries = journal();
      expect(entries.map((entry) => entry.version), "the entry is kept").toEqual([1]);
      expect([one, two].map((id) => JSON.stringify(entries[0]!.ops).includes(id)), "with both gestures").toEqual([true, true]);
      expect([one, two].map((id) => placed(id)?.queue), "the local order stands").toEqual([7, 8]);
      expect(adoptedDefaultRev()).toBe(adopted);
      const failure = (((await post(replica, "/roadmap/sync/status", {})).queue_outbox as Answer).last_failure as string | null) ?? "";
      expect(failure.startsWith("held: ")).toBe(true);
    } finally {
      mendReading(fact);
    }
    await until("the reading completes", () => exchanges.at(-1)?.answer.snapshot_complete === true);
    await drained();
    const [first, second] = [one, two].map(
      (id) => rows<{ queue: number | null }>(upstream, "SELECT queue FROM roadmap_items WHERE id = ?", id)[0]!.queue
    );
    expect(first, "the entry left once the reading completed, in the order it was made").toBeLessThan(second!);
  },
  SLOW
);

test(
  "a complete reading stores the base of a clean lot from the upstream places, under one name for its creator",
  async () => {
    const relayed = (creator: string): string => {
      const id = randomUUID();
      const db = openBrokerDb(upstream.dbPath);
      try {
        db.transaction(() => {
          db.run(INSERT_LOT, [PK, id, null]);
          db.run("UPDATE roadmap_lot_sync_state SET relayed_created_by = ? WHERE lot_id = ?", [creator, id]);
        })();
      } finally {
        db.close();
      }
      return id;
    };
    const mine = relayed(`via:${replicaId.slice(0, 8)}:deck`);
    const theirs = relayed("via:otherone:deck");
    const second = await upstreamMember("ranked second", mine, 2);
    const first = await upstreamMember("ranked first", mine, 1);
    const unranked = await upstreamMember("unranked", mine, null);
    const closed = await upstreamMember("closed", mine, 3);
    sql(upstream, "UPDATE roadmap_items SET status = 'done' WHERE id = ?", closed);
    const fact = startFact(mine);
    await upstreamFact(fact);
    await caughtUp(mine, theirs);

    expect([stateOf(mine)!.base, stateOf(mine)!.remote]).toEqual([
      {
        kind: "known",
        upstream_rev: upstreamRev(mine),
        snapshot: {
          name: "lot",
          color: null,
          closed_at: null,
          created_by: "deck",
          created_at: "2026-01-01T00:00:00.000Z",
          members: [first, second, unranked, closed].sort(),
          waves: [[first], [second]],
          execution_refs: [fact.execution_ref],
        },
      },
      null,
    ]);
    const creator = (id: string) => [
      rows<{ created_by: string }>(replica, "SELECT created_by FROM roadmap_lots WHERE id = ?", id)[0]!.created_by,
      stateOf(id)!.base!.snapshot.created_by,
    ];
    expect([creator(mine), creator(theirs)]).toEqual([
      ["deck", "deck"],
      ["via:otherone:deck", "via:otherone:deck"],
    ]);
  },
  SLOW
);

test(
  "a base does not move before the snapshot is complete",
  async () => {
    const lot = upstreamLot();
    await caughtUp(lot);
    const base = stateOf(lot)!.base;
    rewrite = (answer) => {
      answer.snapshot_complete = false;
    };
    await furtherPulls(1);
    sql(upstream, "UPDATE roadmap_lots SET name = 'renamed' WHERE id = ?", lot);
    const card = await upstreamMember("beside an unfinished reading", lot, 1);
    await until("the card arrives", () => placed(card)?.lot_id === lot);
    await furtherPulls(2);

    expect(stateOf(lot)!.base).toEqual(base);

    rewrite = null;
    await caughtUp(lot);
    expect(stateOf(lot)!.base!.snapshot).toMatchObject({ name: "renamed", members: [card] });
  },
  SLOW
);

const lotRow = (broker: TestBroker, id: string) =>
  rows(broker, "SELECT name, color, closed_at FROM roadmap_lots WHERE id = ?", id)[0];

test.each<[string, "local_state" | "conflict_id"]>([
  ["a pending proposal", "local_state"],
  ["a conflict", "conflict_id"],
])(
  "a lot held by %s keeps its name, colour, closure and card places, while a clean neighbour follows the upstream",
  async (_, column) => {
    const held = upstreamLot();
    const clean = upstreamLot();
    const stays = await upstreamMember("stays", held, 1);
    const leaves = await upstreamMember("leaves upstream", held, 2);
    const enters = await upstreamMember("enters upstream", clean, 1);
    const queued = await upstreamCard("queued, then entering");
    move(upstream, queued, "default", 5);
    await caughtUp(held, clean);
    await until("the cards are placed", () => placed(queued)?.queue === 5 && placed(enters)?.lot_id === clean);
    const base = stateOf(held)!.base!;
    try {
      sql(
        replica,
        `UPDATE roadmap_lot_sync_state SET ${column} = ? WHERE lot_id = ?`,
        column === "local_state" ? JSON.stringify({ ...base.snapshot, name: "proposed" }) : "conflict-1",
        held
      );
      sql(replica, "UPDATE roadmap_lots SET name = 'proposed' WHERE id = ?", held);
      move(replica, stays, held, 2);
      move(replica, leaves, held, 1);
      // The sequence also counts an entry that was written and has already left.
      const journalWrites = () =>
        rows(replica, "SELECT seq FROM sqlite_sequence WHERE name = 'roadmap_queue_outbox'");
      const journal = journalWrites();

      sql(upstream, "UPDATE roadmap_lots SET name = 'theirs', color = 3, closed_at = ? WHERE id = ?", CLOSED_AT, held);
      sql(upstream, "UPDATE roadmap_lots SET name = 'neighbour renamed' WHERE id = ?", clean);
      move(upstream, stays, held, 7);
      move(upstream, leaves, clean, 2);
      move(upstream, enters, held, 1);
      move(upstream, queued, held, 4);
      const born = await upstreamMember("born in the held lot", held, 3);
      const joins = await upstreamMember("joins the neighbour", clean, 3);
      await caughtUp(held, clean);

      expect(lotRow(replica, held)).toEqual({ name: "proposed", color: null, closed_at: null });
      expect(places(stays, leaves, enters, queued, born, joins)).toEqual([
        [held, 2],
        [held, 1],
        [null, null],
        [null, null],
        [null, null],
        [clean, 3],
      ]);
      expect(stateOf(held)).toEqual({
        upstream_rev: upstreamRev(held),
        base,
        remote: {
          upstream_rev: upstreamRev(held),
          snapshot: {
            ...base.snapshot,
            name: "theirs",
            color: 3,
            closed_at: CLOSED_AT,
            members: [stays, enters, queued, born].sort(),
            waves: [[enters], [born], [queued], [stays]],
          },
        },
      });
      expect(lotRow(replica, clean)).toMatchObject({ name: "neighbour renamed" });
      expect([stateOf(clean)!.base!.snapshot.members, stateOf(clean)!.remote]).toEqual([[leaves, joins].sort(), null]);
      expect(journalWrites()).toEqual(journal);

      sql(replica, `UPDATE roadmap_lot_sync_state SET ${column} = NULL WHERE lot_id = ?`, held);
      moveUpstreamCursor();
      await until("a pull starting over places the released cards", () => placed(enters)?.lot_id === held);
      expect(places(stays, leaves, queued, born)).toEqual([
        [held, 7],
        [clean, 2],
        [held, 4],
        [held, 3],
      ]);
    } finally {
      sql(replica, `UPDATE roadmap_lot_sync_state SET ${column} = NULL WHERE lot_id = ?`, held);
    }
  },
  SLOW
);

test(
  "a pending card keeps its named lot, and takes its upstream one once pushed or resolved 'remote'",
  async () => {
    const from = upstreamLot();
    const to = upstreamLot();
    const edited = await upstreamMember("edited here", from, 1);
    const diverged = await upstreamMember("edited on both sides", from, 2);
    await until("both cards are placed", () => placed(diverged)?.lot_id === from && placed(edited)?.lot_id === from);
    refusedPushes.add(edited).add(diverged);
    const edit = "UPDATE roadmap_items SET title = ? WHERE id = ?";
    sql(replica, edit, "mine", edited);
    sql(replica, edit, "mine too", diverged);
    move(upstream, edited, to, 1);
    sql(upstream, "UPDATE roadmap_items SET title = 'theirs', lot_id = ?, queue = 2 WHERE id = ?", to, diverged);
    const after = await upstreamCard("pulled after both moves");
    await until("the moves are pulled", () => replicaHasCard(after));
    await furtherPulls(1);

    expect(places(edited, diverged)).toEqual([
      [from, 1],
      [from, 2],
    ]);

    // The page on its way was asked from the cursor the resolution starts over.
    await whileAPullTravels(() => post(replica, "/roadmap/sync/resolve", deckAuthored({ id: diverged, choice: "remote" }, "/roadmap/sync/resolve")));
    await until("the resolved card takes its upstream lot", () => placed(diverged)?.lot_id === to);
    expect(places(edited, diverged)).toEqual([
      [from, 1],
      [to, 2],
    ]);

    refusedPushes.clear();
    sql(replica, edit, "mine, pushed", edited);
    await until("the pushed card takes its upstream lot", () => placed(edited)?.lot_id === to);
  },
  SLOW
);

test(
  "no directive is put into a named lot, and one leaves a held lot the upstream took it out of",
  async () => {
    const held = upstreamLot();
    const clean = upstreamLot();
    const turned = await upstreamMember("turned into a directive", held, 1);
    const converted = await upstreamCard("converted in place");
    await until("the cards arrive", () => placed(turned)?.lot_id === held && replicaHasCard(converted));
    await caughtUp(held);
    sql(replica, "UPDATE roadmap_lot_sync_state SET conflict_id = 'conflict-2' WHERE lot_id = ?", held);

    const turn = "UPDATE roadmap_items SET kind = 'directive', directive = 'clear', lot_id = ?, queue = ? WHERE id = ?";
    sql(upstream, turn, null, null, turned);
    sql(upstream, turn, clean, 1, converted);
    const born = upstreamPlacedCard("directive", clean, 2);
    const plainCard = upstreamPlacedCard("feature", clean, 3);
    await until(
      "the directives arrive",
      () => replicaHasCard(born) && replicaHasCard(plainCard) && placed(converted)?.title === "converted in place"
    );
    await caughtUp(held, clean);

    expect(places(turned, converted, born, plainCard)).toEqual([
      [null, null],
      [null, null],
      [null, null],
      [clean, 3],
    ]);
    expect(rows(replica, "SELECT DISTINCT kind FROM roadmap_items WHERE id IN (?, ?, ?)", turned, converted, born)).toEqual([
      { kind: "directive" },
    ]);

    // A directive this database already has in a lot stays only while the upstream has it there too.
    move(replica, turned, held, 1);
    move(replica, born, clean, 2);
    sql(upstream, "UPDATE roadmap_items SET title = 'touched' WHERE id IN (?, ?)", turned, born);
    await until("both are pulled again", () => placed(turned)?.title === "touched" && placed(born)?.title === "touched");
    expect(places(turned, born)).toEqual([
      [null, null],
      [clean, 2],
    ]);
  },
  SLOW
);

/** What the upstream does to a closed lot past its retention, the cards left where `release` leaves them. */
function purge(lotId: string, release: boolean): void {
  if (release) sql(upstream, "UPDATE roadmap_items SET lot_id = NULL, queue = NULL WHERE lot_id = ?", lotId);
  sql(upstream, "UPDATE roadmap_lots SET closed_at = ? WHERE id = ?", CLOSED_AT, lotId);
  sql(
    upstream,
    `INSERT INTO roadmap_queue_state (project_key, lot_id, rev) VALUES (?, ?, 77)
     ON CONFLICT(project_key, lot_id) DO UPDATE SET rev = 77`,
    PK,
    lotId
  );
  sql(upstream, "DELETE FROM roadmap_lots WHERE id = ?", lotId);
}

const tombstoneOf = (broker: TestBroker, lotId: string) =>
  rows(broker, "SELECT closed_at, final_queue_rev FROM roadmap_lot_tombstones WHERE lot_id = ?", lotId)[0];

test(
  "an upstream purge drops a clean lot and releases its cards, never a held one, a listed one, one never read there or one running here until its execution closes",
  async () => {
    const gone = upstreamLot();
    const held = upstreamLot();
    const listed = upstreamLot();
    const running = upstreamLot();
    const card = await upstreamMember("in the purged lot", gone, 1);
    const worked = await upstreamMember("in the lot running here", running, 1);
    await caughtUp(gone, held, listed, running);
    await until("the cards are placed", () => placed(card)?.lot_id === gone && placed(worked)?.lot_id === running);
    sql(replica, "UPDATE roadmap_lot_sync_state SET local_state = '{}' WHERE lot_id = ?", held);
    sql(
      replica,
      `INSERT INTO roadmap_lot_executions (project_key, lot_id, epoch, state, operator_id, group_id, run_ref,
         controller_ref, controller_peer_id, started_at)
       VALUES (?, ?, 1, 'running', 'operator', 'group', 'run', 'controller', 'lead', datetime('now'))`,
      PK,
      running
    );
    const local = randomUUID();
    sql(replica, INSERT_LOT, PK, local, CLOSED_AT);
    // The row a broker seeds at start for every lot it holds.
    sql(replica, "INSERT INTO roadmap_lot_sync_state (project_key, lot_id) VALUES (?, ?)", PK, local);
    sql(
      replica,
      `INSERT INTO roadmap_lot_tombstones (project_key, lot_id, closed_at, final_queue_rev, deleted_at)
       VALUES (?, ?, ?, 0, ?)`,
      PK,
      local,
      CLOSED_AT,
      CLOSED_AT
    );
    // A lot closed long enough to be purged has reached the replica closed.
    sql(upstream, "UPDATE roadmap_lots SET closed_at = ? WHERE id = ?", CLOSED_AT, gone);
    await caughtUp(gone);
    const listedState = stateOf(listed);
    rewrite = (answer) => {
      answer.lot_states = (answer.lot_states as { lot_id: string }[]).filter((state) => state.lot_id !== listed);
      answer.tombstones = [
        ...(answer.tombstones as { lot_id: string }[]).filter((tombstone) => tombstone.lot_id !== listed),
        { project_key: PK, lot_id: listed, closed_at: CLOSED_AT, final_queue_rev: 0 },
      ];
    };
    await furtherPulls(1);
    purge(held, true);
    // Left in its lot upstream, so that no pulled row releases the card here.
    purge(gone, false);
    purge(running, false);
    await until("the clean lot is dropped", () => !replicaHasLot(gone));
    await furtherPulls(2);

    expect(places(card)).toEqual([[null, null]]);
    expect([replicaHasLot(held), replicaHasLot(listed), replicaHasLot(local)]).toEqual([true, true, true]);
    expect([replicaHasLot(running), places(worked)], "a running execution keeps its lot").toEqual([true, [[running, 1]]]);
    sql(replica, "UPDATE roadmap_lot_executions SET state = 'interrupted' WHERE lot_id = ?", running);
    await furtherPulls(2);
    expect([replicaHasLot(running), places(worked)], "an interrupted one too").toEqual([true, [[running, 1]]]);
    sql(replica, "UPDATE roadmap_lot_executions SET state = 'closed' WHERE lot_id = ?", running);
    await until("the lot is dropped once its execution is closed", () => !replicaHasLot(running));
    expect(places(worked)).toEqual([[null, null]]);
    // A lot dropped and adopted again would be listed here with its state lost.
    expect(stateOf(listed)).toEqual(listedState);
    expect([stateOf(gone), replicaHasTombstone(held)]).toEqual([undefined, true]);
    expect(tombstoneOf(replica, gone)).toEqual(tombstoneOf(upstream, gone));
    expect(tombstoneOf(replica, gone)).toMatchObject({ final_queue_rev: 77 });
    rewrite = null;
  },
  SLOW
);

test(
  "a replica reads the lots of its upstream in pages and judges its purges on the whole list, not on the page it has",
  async () => {
    const keep = `0000-keep-${randomUUID()}`;
    upstreamLot(keep);
    await caughtUp(keep);
    const before = stateOf(keep);
    const sizes: number[] = [];
    rewrite = (answer) => {
      if (Array.isArray(answer.lots)) sizes.push(answer.lots.length);
      // A tombstone of an earlier closing, still served beside the lot that is listed: only the whole list tells it from a purge.
      if (Array.isArray(answer.tombstones) && !answer.tombstones.some((entry) => entry.lot_id === keep)) {
        answer.tombstones.push({ project_key: PK, lot_id: keep, closed_at: CLOSED_AT, final_queue_rev: 0 });
      }
    };
    const bulk = (broker: TestBroker) =>
      rows<{ n: number }>(broker, "SELECT COUNT(*) AS n FROM roadmap_lots WHERE id LIKE 'zzzz-%'")[0]!.n;
    try {
      sql(
        upstream,
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at)
         SELECT ?, printf('zzzz-%04d', i), 'bulk', 'deck', '2026-01-01T00:00:00.000Z' FROM n`,
        LOT_LIST_PAGE + 1,
        PK
      );
      await until("the replica lists every lot", () => bulk(replica) === LOT_LIST_PAGE + 1);
      await until("a replica without the capability lists them from the whole list", () => bulk(plain) === LOT_LIST_PAGE + 1);
      await replicaPasses(2);

      expect([Math.max(...sizes), sizes.length > 1], "the lots came in pages").toEqual([LOT_LIST_PAGE, true]);
      expect([replicaHasLot(keep), stateOf(keep)], "a listed lot is no purged one").toEqual([true, before]);
    } finally {
      rewrite = null;
      for (const broker of [upstream, replica, plain]) {
        for (const table of ["roadmap_lot_tombstones", "roadmap_lot_sync_state"]) {
          sql(broker, `DELETE FROM ${table} WHERE lot_id LIKE 'zzzz-%' OR lot_id = ?`, keep);
        }
        sql(broker, "DELETE FROM roadmap_lots WHERE id LIKE 'zzzz-%' OR id = ?", keep);
      }
    }
    await replicaPasses(2);
  },
  SLOW
);

test(
  "a replica reads an upstream that does not page the lots: the whole list beside no cursor, whatever it asks",
  async () => {
    const readLots = () =>
      rows(
        upstream,
        "SELECT project_key, id, name, created_by, created_at, closed_at, color FROM roadmap_lots ORDER BY project_key, created_at, id"
      );
    const bulk = () => rows<{ n: number }>(replica, "SELECT COUNT(*) AS n FROM roadmap_lots WHERE id LIKE 'zzzy-%'")[0]!.n;
    const answers: unknown[] = [];
    // What an upstream of the first version writes: every lot on the page that completes, no cursor beside them.
    rewrite = (answer) => {
      if (!Array.isArray(answer.lots)) return;
      answers.push(answer);
      answer.lots = readLots();
      delete answer.lots_next;
      answer.snapshot_complete = true;
      answer.lot_states_latest = answer.lot_states_high_water;
    };
    try {
      sql(
        upstream,
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at)
         SELECT ?, printf('zzzy-%04d', i), 'bulk', 'deck', '2026-01-01T00:00:00.000Z' FROM n`,
        LOT_LIST_PAGE + 1,
        PK
      );
      await until("the replica lists the whole list", () => bulk() === LOT_LIST_PAGE + 1);
      await replicaPasses(2);

      expect(answers.length, "non-vacuity: the rewritten pages were read").toBeGreaterThan(1);
      const requests = exchanges.slice(-answers.length).map((exchange) => exchange.request);
      expect([requests.every((request) => request.lot_pages === 1), requests.some((request) => "lots_after" in request)]).toEqual([
        true,
        false,
      ]);
    } finally {
      rewrite = null;
      for (const table of ["roadmap_lot_tombstones", "roadmap_lot_sync_state"]) {
        for (const broker of [upstream, replica]) sql(broker, `DELETE FROM ${table} WHERE lot_id LIKE 'zzzy-%'`);
      }
      for (const broker of [upstream, replica]) sql(broker, "DELETE FROM roadmap_lots WHERE id LIKE 'zzzy-%'");
    }
    await replicaPasses(2);
  },
  SLOW
);

type RevRow = { project_key: string; lot_id: string; rev: number };
const upstreamRevs = () =>
  rows<RevRow>(upstream, "SELECT project_key, lot_id, rev FROM roadmap_queue_state ORDER BY project_key, lot_id");
const heldRevs = () =>
  rows<RevRow>(replica, "SELECT project_key, lot_id, rev FROM roadmap_queue_upstream ORDER BY project_key, lot_id");
const seedUpstreamRevs = (prefix: string) =>
  sql(
    upstream,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO roadmap_queue_state (project_key, lot_id, rev)
     SELECT ?, printf('${prefix}-%04d', i), i FROM n`,
    LOT_REVS_PAGE + 1,
    PK
  );
const dropUpstreamRevs = (prefix: string) =>
  sql(upstream, "DELETE FROM roadmap_queue_state WHERE lot_id LIKE ?", `${prefix}-%`);
const replicaHoldsUpstreamRevs = () => JSON.stringify(heldRevs()) === JSON.stringify(upstreamRevs());

test(
  "a replica reads the queue revisions of its upstream in slices and adopts them once, with the snapshot that completes",
  async () => {
    await until("the replica holds the revisions of its upstream", replicaHoldsUpstreamRevs);
    const before = heldRevs().length;
    const first = exchanges.length;
    const sizes: number[] = [];
    const heldAtSlice: number[] = [];
    let read = false;
    rewrite = (answer) => {
      if (read || answer.lot_queue_revs_next === undefined) return;
      sizes.push(Object.values(answer.lot_queue_revs as Record<string, object>).reduce((n, lots) => n + Object.keys(lots).length, 0));
      heldAtSlice.push(heldRevs().length);
      read = answer.snapshot_complete === true;
    };
    try {
      seedUpstreamRevs("zzzx");
      await until("the replica holds every revision", () => read && replicaHoldsUpstreamRevs());

      expect(sizes.length, "non-vacuity: the revisions came in more than one slice").toBeGreaterThan(1);
      expect(Math.max(...sizes), "a slice holds 500 entries at most").toBeLessThanOrEqual(LOT_REVS_PAGE);
      expect(heldAtSlice, "nothing was adopted before the slice that completes the snapshot").toEqual(sizes.map(() => before));
      expect(heldRevs().length).toBe(before + LOT_REVS_PAGE + 1);
      const requests = exchanges.slice(first).map((exchange) => exchange.request);
      expect(requests.every((request) => request.lot_revs_pages === 1)).toBe(true);
    } finally {
      rewrite = null;
      dropUpstreamRevs("zzzx");
    }
    await replicaPasses(2);
  },
  SLOW
);

test(
  "a reading that took the revisions in slices refuses a page carrying a whole list, and adopts nothing",
  async () => {
    await until("the replica holds the revisions of its upstream", replicaHoldsUpstreamRevs);
    const before = JSON.stringify(heldRevs());
    let switched = 0;
    // The last slice of the reading is replaced by a whole list beside queue_revs, which would empty the table.
    rewrite = (answer) => {
      if (answer.lot_queue_revs_next === undefined || answer.snapshot_complete !== true) return;
      answer.lot_queue_revs = { [PK]: { default: 1 } };
      answer.queue_revs = { [PK]: 1 };
      delete answer.lot_queue_revs_next;
      switched += 1;
    };
    try {
      seedUpstreamRevs("zzzv");
      await until("a whole list followed slices", () => switched > 0);
      await furtherPulls(2);

      expect(JSON.stringify(heldRevs()), "the table is as it was: nothing of the reading was adopted").toBe(before);
    } finally {
      rewrite = null;
      dropUpstreamRevs("zzzv");
    }
    await replicaPasses(2);
  },
  SLOW
);

test(
  "a replica reads an upstream that does not page the revisions: a list beside queue_revs is the whole of it, whatever it asks",
  async () => {
    await until("the replica holds the revisions of its upstream", replicaHoldsUpstreamRevs);
    let answered = 0;
    // An upstream that does not implement revision paging: the whole list beside queue_revs on every page, no
    // cursor, and a reading of two pages, the second of which completes the snapshot.
    rewrite = (answer) => {
      if (answer.lot_queue_revs === undefined) return;
      const whole: Record<string, Record<string, number>> = {};
      const byProject: Record<string, number> = {};
      for (const { project_key, lot_id, rev } of upstreamRevs()) {
        (whole[project_key] ??= {})[lot_id] = rev;
        if (lot_id === "default") byProject[project_key] = rev;
      }
      answer.lot_queue_revs = whole;
      answer.queue_revs = byProject;
      delete answer.lot_queue_revs_next;
      delete answer.lot_queue_revs_high_water;
      answered += 1;
      answer.snapshot_complete = answered % 2 === 0;
      if (answer.snapshot_complete) answer.lot_states_latest = answer.lot_states_high_water;
      else delete answer.lot_states_latest;
    };
    try {
      seedUpstreamRevs("zzzw");
      await until("the replica holds every revision", () => answered > 1 && replicaHoldsUpstreamRevs());
      expect(answered, "non-vacuity: more than one page carried the whole list").toBeGreaterThan(1);
    } finally {
      rewrite = null;
      dropUpstreamRevs("zzzw");
    }
    await replicaPasses(2);
  },
  SLOW
);

test(
  "a reading that lists more lots than its budget stops with a trace naming the count, not by looping",
  async () => {
    const log = join(replica.env.CLAUDE_PEERS_LOG_DIR!, "broker.log");
    const said = () => readFileSync(log, "utf8").split("\n").filter((line) => line.includes(`lots, ${LOT_READING_LOTS_MAX} at most`));
    const before = said().length;
    let listed = 0;
    // Pages of lots that never end: no card, 500 lots after the last one served, the snapshot never complete.
    rewrite = (answer) => {
      const lots = Array.from({ length: LOT_LIST_PAGE }, () => {
        listed += 1;
        return {
          project_key: PK,
          id: `syn-${String(listed).padStart(8, "0")}`,
          name: "synthetic",
          created_by: "deck",
          created_at: "2026-01-01T00:00:00.000Z",
          closed_at: null,
          color: null,
        };
      });
      Object.assign(answer, { items: [], next_rev: 0, snapshot_complete: false, lots, lots_next: [PK, lots.at(-1)!.id] });
      delete answer.lot_states_latest;
    };
    try {
      await until("the reading is refused for its lots", () => said().length > before);
      expect(said().at(-1), "the line names the count").toMatch(/would list \d+ lots/);
      expect(Number(/would list (\d+) lots/.exec(said().at(-1)!)![1]), "one page past the budget").toBe(
        LOT_READING_LOTS_MAX + LOT_LIST_PAGE
      );
    } finally {
      rewrite = null;
    }
    expect(rows(replica, "SELECT 1 FROM roadmap_lots WHERE id LIKE 'syn-%'"), "no lot of the refused reading is adopted").toEqual([]);
    await replicaPasses(2);
  },
  SLOW
);

test(
  "a pass reads the pages of the pass cap at most, though its reading never completes",
  async () => {
    const pulls = new Map<string | null, number>();
    await atPassStart();
    beforePull = async () => {
      const pass = await lastSync(replica);
      pulls.set(pass, (pulls.get(pass) ?? 0) + 1);
    };
    rewrite = endlessReading();
    try {
      await until("two passes are read whole", () => pulls.size >= 3);
    } finally {
      rewrite = null;
      beforePull = null;
    }
    expect([...pulls.values()].slice(0, 2)).toEqual([LOT_READING_PAGES_MAX, LOT_READING_PAGES_MAX]);
    await replicaPasses(2);
  },
  SLOW
);

test(
  "a cursor moved without the upstream card places starts the pull over, which keeps one place per card",
  async () => {
    const lot = upstreamLot();
    const card = await upstreamMember("remembered", lot, 4);
    await until("its place is recorded", () => upstreamPlaces(card).length === 1);
    sql(replica, "DELETE FROM roadmap_lot_upstream_places WHERE card_id = ?", card);
    sql(
      replica,
      "INSERT INTO roadmap_lot_upstream_places (card_id, project_key, lot_id) VALUES (?, 'github.com/vocsap/former', ?)",
      card,
      lot
    );
    moveUpstreamCursor();

    await until("the pull starts over", () => upstreamPlaces(card).some((place) => place.wave_rank === 4));
    expect(upstreamPlaces(card)).toEqual([{ project_key: PK, lot_id: lot, wave_rank: 4 }]);
  },
  SLOW
);

test(
  "a pulled row naming another project than the card held here leaves its upstream place as it was",
  async () => {
    const lot = upstreamLot();
    const card = await upstreamMember("place kept", lot, 4);
    await until("its place is recorded", () => upstreamPlaces(card).length === 1);
    const before = upstreamPlaces(card);
    let served = 0;
    rewrite = (answer) => {
      for (const item of answer.items) {
        if (item.id !== card) continue;
        Object.assign(item, { project_key: "github.com/vocsap/another-project", lot_rank: 9 });
        served += 1;
      }
    };
    try {
      await call("/roadmap/upsert", { project_key: PK, id: card, description: "changed upstream", by: "offline-seeder" });
      await until("the row is served", () => served >= 1);
      await furtherPulls(2);
      expect(upstreamPlaces(card)).toEqual(before);
    } finally {
      rewrite = null;
    }
  },
  SLOW
);

test(
  "taking in a moved lot reads the upstream places and start facts of that lot alone, each through its index",
  async () => {
    const moved = upstreamLot();
    await upstreamMember("first of two", moved, 1);
    await upstreamMember("second of two", moved, 2);
    await upstreamFact(startFact(moved));
    // Listed by the same readings and left unchanged.
    const bystander = upstreamLot();
    await upstreamMember("in a lot that does not move", bystander, 1);
    await upstreamFact(startFact(bystander));
    await caughtUp(moved, bystander);
    for (let i = 0; i < 20; i++) {
      const elsewhere = randomUUID();
      sql(
        replica,
        "INSERT INTO roadmap_lot_upstream_places (card_id, project_key, lot_id) VALUES (?, ?, ?)",
        randomUUID(),
        PK,
        elsewhere
      );
      sql(
        replica,
        `INSERT INTO roadmap_lot_facts
           (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload)
         VALUES (?, 'f', 'broker-origin-1', ?, ?, ?, 'start', '[]', '{}')`,
        randomUUID(),
        PK,
        elsewhere,
        randomUUID()
      );
    }
    writeFileSync(rowLog, "");
    sql(upstream, "UPDATE roadmap_lots SET name = 'moved' WHERE id = ?", moved);
    await caughtUp(moved);

    const reads = readFileSync(rowLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { sql: string; rows: number })
      .filter((read) => !read.sql.includes("written_here = 1"));
    expect(reads.map((read) => read.rows).sort()).toEqual([1, 2]);
    for (const read of reads) {
      const plan = rows<{ detail: string }>(replica, `EXPLAIN QUERY PLAN ${read.sql}`, "[]").map((row) => row.detail);
      expect(plan).toContainEqual(expect.stringMatching(/^SEARCH [pf] USING (COVERING )?INDEX idx_roadmap_lot_/));
    }
  },
  SLOW
);

// --- Lot gestures made on the replica ---

const lotRoute = (route: string) => (route === "import-lots" ? "/roadmap/import-lots" : `/roadmap/lot/${route}`);

/** The signed body of a lot route; an import is signed for no door. */
const signedGesture = async (broker: TestBroker, route: string, body: Record<string, unknown>) => {
  const payload = { project_key: PK, ...body };
  return route === "import-lots" ? deckAuthored(payload) : lotAuthored(broker, lotRoute(route), payload);
};

const gesture = async (route: string, body: Record<string, unknown>): Promise<Answer> =>
  post(replica, lotRoute(route), await signedGesture(replica, route, body));

async function refusedGesture(broker: TestBroker, route: string, body: Record<string, unknown>) {
  const res = await fetch(`${broker.url}${lotRoute(route)}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
    body: JSON.stringify(await signedGesture(broker, route, body)),
  });
  return [res.status, ((await res.json()) as Answer).code];
}

const createLot = async (name: string): Promise<string> => (await gesture("create", { name })).lot.id as string;

const order = (lotId: string, waves: string[][]) =>
  gesture("order", {
    lot_id: lotId,
    waves,
    expected_queue_rev:
      rows<{ rev: number }>(replica, "SELECT rev FROM roadmap_queue_state WHERE project_key = ? AND lot_id = ?", PK, lotId)[0]
        ?.rev ?? 0,
  });

/** The replica's journal, oldest first, its JSON columns read. */
function journal() {
  return rows<Record<string, string | number | null>>(replica, "SELECT * FROM roadmap_queue_outbox ORDER BY seq").map(
    (row) => ({
      version: row.version,
      mutation_id: row.mutation_id as string,
      sent_at: row.sent_at,
      lots: JSON.parse((row.lots as string | null) ?? '["default"]') as string[],
      bases: JSON.parse((row.bases as string | null) ?? "[]") as { lot_id: string; base: Answer | null }[],
      meta: JSON.parse((row.meta as string | null) ?? "[]") as Answer[],
      ops: JSON.parse(row.ops as string) as Answer[],
      rev: row.expected_queue_rev as number | null,
    })
  );
}

/** Keeps every lot entry unsent, as a producer leaves it, until `sendLots`. */
const holdLots = () =>
  sql(
    replica,
    `CREATE TRIGGER IF NOT EXISTS hold_lot_sends BEFORE UPDATE OF sent_at ON roadmap_queue_outbox
       WHEN new.version = 3 BEGIN SELECT RAISE(ABORT, 'lot sends held by the test'); END`
  );
const sendLots = () => sql(replica, "DROP TRIGGER IF EXISTS hold_lot_sends");

const forgetGestures = () => {
  holdLots();
  sql(replica, "DELETE FROM roadmap_queue_outbox");
};

/** Sends a journaled entry to the principal as it stands, which judges the producer's output. */
function sendToPrincipal(entry: ReturnType<typeof journal>[number]): Promise<Answer> {
  const queue = entry.rev === null ? {} : { expected_queue_rev: entry.rev };
  return call("/roadmap/sync/queue-delta", {
    replica_id: replicaId,
    project_key: PK,
    mutation_id: entry.mutation_id,
    version: 3,
    lots: wireDeltaLots({
      lots: entry.bases as never,
      default_queue: entry.lots.includes("default") ? queue : null,
    }),
    meta: entry.meta,
    ops: entry.ops,
  });
}

const proposalOf = (lotId: string) => {
  const row = rows<{ local_state: string | null }>(
    replica,
    "SELECT local_state FROM roadmap_lot_sync_state WHERE lot_id = ?",
    lotId
  )[0];
  return row?.local_state ? (JSON.parse(row.local_state) as Answer) : null;
};

/** Upstream cards the replica has pulled. */
async function pulledCards(...titles: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const title of titles) ids.push(await upstreamCard(title));
  await until("the cards arrive", () => ids.every(replicaHasCard));
  return ids;
}

test(
  "the gestures on a lot made on the replica are one version 3 entry, held back, that the principal applies",
  async () => {
    forgetGestures();
    const [first, second] = (await pulledCards("offline first", "offline second")) as [string, string];
    const lot = await createLot("offline lot");
    await gesture("move", { ids: [first, second], from: null, to: lot });
    await order(lot, [[second], [first]]);
    await gesture("rename", { lot_id: lot, name: "renamed offline" });

    const [entry, ...others] = journal();
    expect([others, entry!.version, entry!.sent_at, entry!.lots, entry!.rev]).toEqual([[], 3, null, [lot], null]);
    expect(entry!.bases).toEqual([{ lot_id: lot, base: { kind: "new" }, execution_refs: [] } as never]);
    expect(entry!.meta.map((change) => change.op)).toEqual(["create", "rename"]);
    expect(proposalOf(lot)).toMatchObject({
      name: "renamed offline",
      created_by: "deck",
      members: [first, second].sort(),
      waves: [[second], [first]],
    });
    expect(stateOf(lot)!.base).toEqual({ kind: "new" });

    const sent = queueDeltas;
    await furtherPulls(3);
    expect([journal(), queueDeltas, places(first, second)]).toEqual([
      [entry!],
      sent,
      [
        [lot, 2],
        [lot, 1],
      ],
    ]);

    expect((await sendToPrincipal(entry!)).outcome).toBe("applied");
    expect(rows(upstream, "SELECT name, created_by FROM roadmap_lots WHERE id = ?", lot)).toEqual([
      { name: "renamed offline", created_by: "deck" },
    ]);
    expect(rows(upstream, "SELECT lot_id, queue FROM roadmap_items WHERE id = ?", second)).toEqual([
      { lot_id: lot, queue: 1 },
    ]);
  },
  SLOW
);

test(
  "the base of an entry is the one adopted at the first gesture, which neither a pull nor a later gesture moves",
  async () => {
    forgetGestures();
    const lot = upstreamLot();
    const card = await upstreamMember("in an adopted lot", lot, 1);
    await caughtUp(lot);
    await until("the card is placed", () => placed(card)?.lot_id === lot);
    const base = stateOf(lot)!.base;

    await gesture("rename", { lot_id: lot, name: "mine" });
    sql(upstream, "UPDATE roadmap_lots SET name = 'theirs' WHERE id = ?", lot);
    await caughtUp(lot);
    await order(lot, [[card]]);
    await gesture("rename", { lot_id: lot, name: "mine again" });

    const entries = journal();
    expect(entries.map((entry) => [entry.bases, entry.meta.map((change) => change.name)])).toEqual([
      [[{ lot_id: lot, base, execution_refs: [] } as never], ["mine", "mine again"]],
    ]);
    expect([stateOf(lot)!.base, proposalOf(lot)!.name]).toEqual([base, "mine again"]);
  },
  SLOW
);

test(
  "entries merge along the chains of linked lots and leave an independent lot apart",
  async () => {
    forgetGestures();
    const [source, target, apart] = [upstreamLot(), upstreamLot(), upstreamLot()];
    const card = await upstreamMember("transferred", source, 1);
    await caughtUp(source, target, apart);
    await until("the card is placed", () => placed(card)?.lot_id === source);
    await gesture("rename", { lot_id: source, name: "source" });
    await gesture("rename", { lot_id: target, name: "target" });
    await gesture("rename", { lot_id: apart, name: "apart" });
    expect(journal().map((entry) => entry.lots)).toEqual([[source], [target], [apart]]);

    await gesture("move", { ids: [card], from: source, to: target });

    const merged = journal();
    expect(merged.map((entry) => [...entry.lots].sort())).toEqual([[apart], [source, target].sort()]);
    expect([merged[1]!.meta.map((change) => change.name).sort(), merged[1]!.ops]).toEqual([
      ["source", "target"],
      [{ op: "move_members", ids: [card], from: source, to: target }],
    ]);
    expect((await sendToPrincipal(merged[1]!)).outcome).toBe("applied");
  },
  SLOW
);

test(
  "a sent entry is never joined, and past 500 changes a new entry follows, which later gestures join",
  async () => {
    forgetGestures();
    const lot = upstreamLot();
    await caughtUp(lot);
    await gesture("rename", { lot_id: lot, name: "first" });
    // Once marked sent the entry travels: an outage keeps it in the journal.
    try {
      queueDeltaAnswer = () => Response.json({ error: "later" }, { status: 503 });
      sendLots();
      await until("the first entry is sent", () => journal()[0]!.sent_at !== null);
      holdLots();
      await gesture("rename", { lot_id: lot, name: "after the send" });
      const [sent, next] = journal();
      expect([sent!.meta.map((change) => change.name), next!.meta.map((change) => change.name)]).toEqual([
        ["first"],
        ["after the send"],
      ]);
      expect(next!.bases[0]!.base).toMatchObject({ kind: "known", snapshot: { name: "first" } });

      const full = Array.from({ length: 500 }, () => ({ op: "rename", lot_id: lot, name: "after the send" }));
      sql(replica, "UPDATE roadmap_queue_outbox SET meta = ? WHERE mutation_id = ?", JSON.stringify(full), next!.mutation_id);
      await gesture("rename", { lot_id: lot, name: "past the bound" });
      await gesture("rename", { lot_id: lot, name: "joins the newest" });

      expect(journal().map((entry) => entry.meta.length)).toEqual([1, 500, 2]);
      expect(journal()[2]!.bases[0]!.base).toMatchObject({ kind: "known", snapshot: { name: "after the send" } });
    } finally {
      queueDeltaAnswer = null;
      forgetGestures();
    }
  },
  SLOW
);

const offlineAsked = async (body: Answer = { project_key: PK }): Promise<Answer> =>
  (await post(replica, "/roadmap/sync/status", body)).lot_offline as Answer;
const unsharedHere = async (project_key = PK): Promise<Answer[]> => (await offlineAsked({ project_key })).unshared as Answer[];
const unsharedKeys = async (body: Answer): Promise<string[]> =>
  Object.keys(await offlineAsked(body)).filter((key) => key.startsWith("unshared"));
const toShare = (lot_id: string, waiting: number, blocked = 0, project_key = PK) => ({ project_key, lot_id, waiting, blocked });
const byLot = (lines: ReturnType<typeof toShare>[]) => lines.sort((a, b) => (a.lot_id < b.lot_id ? -1 : 1));
const journalRow = (project: string, version: number, lots: string | null) =>
  sql(
    replica,
    `INSERT INTO roadmap_queue_outbox (project_key, mutation_id, version, lots, bases, meta, ops, withheld)
     VALUES (?, ?, ?, ?, '[]', '[]', '[]', '{}')`,
    project,
    randomUUID(),
    version,
    lots
  );

test(
  "the sync status counts for each lot the journal entries it has yet to share, those never sent again apart",
  async () => {
    forgetGestures();
    const { lot: a } = await adoptedLot();
    const { lot: b } = await adoptedLot();
    const [card] = (await pulledCards("counted by lot")) as [string];
    const twin = "github.com/vocsap/a-twin-project";
    try {
      expect(await unsharedHere()).toEqual([]);

      await gesture("rename", { lot_id: a, name: "one" });
      await gesture("rename", { lot_id: a, name: "two" });
      await gesture("move", { ids: [card], from: null, to: a });
      await gesture("rename", { lot_id: b, name: "one" });
      expect(await unsharedHere(), "gestures merged into one entry per lot").toEqual(byLot([toShare(a, 1), toShare(b, 1)]));

      queueDeltaAnswer = () => Response.json({ error: "later" }, { status: 503 });
      sendLots();
      await until("both entries are sent", () => journal().every((entry) => entry.sent_at !== null));
      holdLots();
      await gesture("move", { ids: [card], from: a, to: b });
      expect(await unsharedHere(), "sent entries wait too, a move counting in both lots").toEqual(
        byLot([toShare(a, 2), toShare(b, 2)])
      );

      sql(replica, "UPDATE roadmap_queue_outbox SET blocked = 'replay_failed' WHERE seq = (SELECT MIN(seq) FROM roadmap_queue_outbox)");
      journalRow(PK, 1, null);
      journalRow(twin, 3, JSON.stringify([a]));
      const [first] = journal()[0]!.lots as string[];
      const other = first === a ? b : a;
      expect(await unsharedHere()).toEqual(byLot([toShare(first!, 1, 1), toShare(other, 2), toShare("default", 1)]));
      expect(await unsharedHere(twin), "each project its own lots").toEqual([toShare(a, 1, 0, twin)]);
    } finally {
      queueDeltaAnswer = null;
      forgetGestures();
    }
  },
  SLOW
);

test(
  "the sync status counts unshared lots for a valid requested project alone",
  async () => {
    forgetGestures();
    try {
      journalRow(PK, 3, '["lot-b","lot-a"]');
      for (const body of [{}, { project_key: "" }, { project_key: 7 }, { project_key: PK.toUpperCase() }, { project_key: ` ${PK}` }]) {
        expect([body, await unsharedKeys(body)]).toEqual([body, []]);
      }
      expect(await unsharedKeys({ project_key: PK })).toEqual(["unshared", "unshared_total"]);
      expect(await unsharedHere()).toEqual([toShare("lot-a", 1), toShare("lot-b", 1)]);
    } finally {
      forgetGestures();
    }
  },
  SLOW
);

test(
  "past the bound the unshared lots of a project are cut, their total and the cut told",
  async () => {
    forgetGestures();
    const cut = async () => {
      const told = await offlineAsked();
      return [(told.unshared as Answer[]).length, told.unshared_total, told.unshared_truncated ?? false];
    };
    try {
      journalRow(PK, 3, JSON.stringify(Array.from({ length: LOT_UNSHARED_MAX }, (_, n) => `lot-${n}`)));
      expect(await cut()).toEqual([LOT_UNSHARED_MAX, LOT_UNSHARED_MAX, false]);
      journalRow(PK, 3, '["lot-one-more"]');
      expect(await cut()).toEqual([LOT_UNSHARED_MAX, LOT_UNSHARED_MAX + 1, true]);
    } finally {
      forgetGestures();
    }
  },
  SLOW
);

test(
  "journal entries whose lots cannot be read leave the sync status standing, counted apart and told once",
  async () => {
    forgetGestures();
    try {
      journalRow(PK, 3, '["lot-readable"]');
      for (const lots of ["not json", "{}", "[7]", "not json"]) journalRow(PK, 3, lots);
      sql(replica, "UPDATE roadmap_queue_outbox SET blocked = 'replay_failed' WHERE seq = (SELECT MAX(seq) FROM roadmap_queue_outbox)");
      const ids = rows<{ mutation_id: string }>(replica, "SELECT mutation_id FROM roadmap_queue_outbox ORDER BY seq")
        .slice(1)
        .map((row) => row.mutation_id);

      const told = await offlineAsked();
      await offlineAsked();

      expect([told.unshared, told.unshared_total, told.unshared_unreadable]).toEqual([[toShare("lot-readable", 1)], 1, 4]);
      expect((told.blocked as Answer[]).map((entry) => [entry.mutation_id, entry.lot_ids])).toEqual([[ids[3], []]]);
      const traced = replicaLog().split("\n").filter((line) => line.includes("cannot be read"));
      expect(ids.map((id) => traced.filter((line) => line.includes(id)).length)).toEqual([1, 1, 1, 1]);
    } finally {
      forgetGestures();
    }
  },
  SLOW
);

test(
  "an entry the upstream takes into a conflict leaves the count of its lot",
  async () => {
    forgetGestures();
    const { lot } = await adoptedLot();
    try {
      await gesture("rename", { lot_id: lot, name: "ours" });
      sql(upstream, "UPDATE roadmap_lots SET name = 'theirs' WHERE id = ?", lot);
      expect((await unsharedHere()).filter((line) => line.lot_id === lot)).toEqual([toShare(lot, 1)]);

      sendLots();
      await until("the lot is held in a conflict", () => conflictOf(lot) !== null);

      expect((await unsharedHere()).filter((line) => line.lot_id === lot)).toEqual([]);
    } finally {
      forgetGestures();
    }
  },
  SLOW
);

test(
  "a closure is one entry, its change beside the move of the released cards, that the principal applies",
  async () => {
    forgetGestures();
    const lot = upstreamLot();
    const live = await upstreamMember("released by the closure", lot, 1);
    const done = await upstreamMember("kept by the closure", lot, null);
    sql(upstream, "UPDATE roadmap_items SET status = 'done' WHERE id = ?", done);
    await caughtUp(lot);
    await until("the cards are placed", () => placed(live)?.lot_id === lot && placed(done)?.lot_id === lot);

    await gesture("close", { lot_id: lot });

    const entries = journal();
    expect(entries.map((entry) => [entry.meta.map((change) => change.op), entry.ops])).toEqual([
      [["close"], [{ op: "move_members", ids: [live], from: lot, to: null }]],
    ]);
    expect(proposalOf(lot)).toMatchObject({ members: [done], waves: [] });
    expect((await sendToPrincipal(entries[0]!)).outcome).toBe("applied");
  },
  SLOW
);

test(
  "a gesture on a lot whose rows are ahead of its base replays over that base, bringing in the lot a card left for",
  async () => {
    forgetGestures();
    const [lot, other] = [upstreamLot(), upstreamLot()];
    const leaves = await upstreamMember("left upstream", lot, 1);
    await caughtUp(lot, other);
    await until("the card is placed", () => placed(leaves)?.lot_id === lot);
    rewrite = (answer) => {
      answer.snapshot_complete = false;
    };
    await furtherPulls(1);
    const enters = await upstreamMember("entered upstream", lot, 2);
    move(upstream, leaves, other, 1);
    await until("the rows run ahead", () => placed(enters)?.lot_id === lot && placed(leaves)?.lot_id === other);

    await gesture("rename", { lot_id: lot, name: "renamed while behind" });

    const [entry] = journal();
    expect([entry!.lots, proposalOf(lot)!.members, proposalOf(other)!.members]).toEqual([
      [lot, other].sort(),
      [enters],
      [leaves],
    ]);
    expect((await sendToPrincipal(entry!)).outcome).toBe("applied");
    rewrite = null;
  },
  SLOW
);

test(
  "a directive joins no named lot, a failed journal write undoes the gesture, and a conflicted lot keeps its base",
  async () => {
    forgetGestures();
    const lot = upstreamLot();
    const directive = randomUUID();
    sql(
      upstream,
      `INSERT INTO roadmap_items (id, project_key, kind, title, directive, created_at, updated_at)
       VALUES (?, ?, 'directive', 'a command', 'clear', datetime('now'), datetime('now'))`,
      directive,
      PK
    );
    await caughtUp(lot);
    await until("the directive arrives", () => replicaHasCard(directive));
    const base = stateOf(lot)!.base;

    expect(await refusedGesture(replica, "move", { ids: [directive], from: null, to: lot })).toEqual([400, "lot_directive"]);
    expect([journal(), proposalOf(lot)]).toEqual([[], null]);
    const forPrincipal = { lot_id: lot, name: "signed for the principal", broker_id: upstreamBrokerId };
    expect(await refusedGesture(replica, "rename", forPrincipal)).toEqual([409, "lot_broker_mismatch"]);
    expect([journal(), proposalOf(lot), lotRow(replica, lot)!.name]).toEqual([[], null, "lot"]);

    sql(
      replica,
      "CREATE TRIGGER refuse_entry BEFORE INSERT ON roadmap_queue_outbox BEGIN SELECT RAISE(ABORT, 'refused for a test'); END"
    );
    try {
      const failed = await refusedGesture(replica, "rename", { lot_id: lot, name: "undone" });
      sql(replica, "DROP TRIGGER refuse_entry");
      expect([failed[0] === 200, lotRow(replica, lot), proposalOf(lot)]).toEqual([
        false,
        { name: "lot", color: null, closed_at: null },
        null,
      ]);

      sql(replica, "UPDATE roadmap_lot_sync_state SET conflict_id = 'conflict-4' WHERE lot_id = ?", lot);
      await gesture("rename", { lot_id: lot, name: "joins the conflict" });
      expect([journal()[0]!.bases[0]!.base, stateOf(lot)!.base, proposalOf(lot)!.name]).toEqual([
        base,
        base,
        "joins the conflict",
      ]);
    } finally {
      sql(replica, "DROP TRIGGER IF EXISTS refuse_entry");
    }
  },
  SLOW
);

const adoptedDefaultRev = (): number =>
  rows<{ rev: number }>(replica, "SELECT rev FROM roadmap_queue_upstream WHERE project_key = ? AND lot_id = 'default'", PK)[0]
    ?.rev ?? 0;
const upstreamDefaultRev = (): number =>
  rows<{ rev: number }>(upstream, "SELECT rev FROM roadmap_queue_state WHERE project_key = ? AND lot_id = 'default'", PK)[0]
    ?.rev ?? 0;

test(
  "a default queue entry not sent yet joins the next gesture on that queue, at the revision adopted then",
  async () => {
    forgetGestures();
    const [entering] = (await pulledCards("enters the default queue")) as [string];
    // Its push refused, the card keeps the default entry naming it from leaving.
    const marker = `held-back-${randomUUID()}`;
    refusedPushes.add(marker);
    const card = (await post(replica, "/roadmap/upsert", { project_key: PK, title: marker, queue: 1, by: "offline-seeder" }))
      .item.id as string;
    expect(journal().map((entry) => [entry.version, entry.sent_at])).toEqual([[1, null]]);

    // This gesture moves no rank of the default queue: the revision is the pending entry's.
    await gesture("move", { ids: [entering], from: null, to: "default" });

    const [entry, ...others] = journal();
    expect([others, entry!.version, entry!.lots, entry!.rev]).toEqual([[], 3, ["default"], adoptedDefaultRev()]);
    expect(entry!.ops.map((op) => (op.op === "move_members" ? op.ids : [op.lot_id]))).toEqual([
      [card],
      ["default"],
      [entering],
    ]);

    refusedPushes.clear();
    sql(replica, "UPDATE roadmap_items SET title = ? WHERE id = ?", `${marker} pushed`, card);
    await until("the card reaches the principal", () => holds(upstream, "roadmap_items", "id", card));
    expect((await sendToPrincipal(entry!)).outcome).toBe("applied");
  },
  SLOW
);

test(
  "the refusal of a sent default entry drops neither the gesture entry written after it nor the places it gave",
  async () => {
    forgetGestures();
    const card = await upstreamCard("queued upstream, then moved out here");
    await call("/roadmap/upsert", { project_key: PK, id: card, queue: 7, by: "offline-seeder" });
    await until("the card arrives queued", () => placed(card)?.queue === 7);
    queueDeltaAnswer = () => Response.json({ error: "later" }, { status: 503 });
    await post(replica, "/roadmap/upsert", { project_key: PK, id: card, queue: 1, by: "offline-seeder" });
    await until("the default entry is sent", () => journal()[0]?.sent_at != null);

    await gesture("move", { ids: [card], from: "default", to: null });
    expect(journal().map((entry) => [entry.version, entry.rev === null])).toEqual([
      [1, false],
      [3, false],
    ]);
    expect(journal()[1]!.rev).toBe(adoptedDefaultRev());
    queueDeltaAnswer = () =>
      Response.json({ error: "conflict", reason: "queue_rev", broker_id: upstreamBrokerId }, { status: 409 });
    await until("the refused entry leaves", () => journal()[0]?.version === 3);
    await furtherPulls(2);

    expect([journal().map((entry) => entry.version), places(card)]).toEqual([[3], [[null, null]]]);
    queueDeltaAnswer = null;
  },
  SLOW
);

const movesOf = (entry: ReturnType<typeof journal>[number], card: string) =>
  entry.ops.filter((op) => op.op === "move_members" && (op.ids as string[]).includes(card));

test(
  "a card moved from a lot into the default queue and then ranked is moved once by the entry the next gesture joins",
  async () => {
    forgetGestures();
    const { lot, cards } = await adoptedLot("moved then ranked", "kept in the lot");
    const [moved] = cards as [string, string];
    const queue = [await queuedUpstream(1001), await queuedUpstream(1002), await queuedUpstream(1003)];
    const last = queue[2]!;

    await whileCutOff(async () => {
      await gesture("move", { ids: [moved], from: lot, to: "default" });
      await post(replica, "/roadmap/upsert", { project_key: PK, id: last, queue: 1000, by: "offline-seeder" });
      await post(replica, "/roadmap/upsert", { project_key: PK, id: moved, queue: 1001, by: "offline-seeder" });
      await gesture("rename", { lot_id: lot, name: "ours" });
    });

    const [entry, ...others] = journal();
    expect(others).toEqual([]);
    expect(movesOf(entry!, moved), "the ranked card enters the default queue once").toEqual([
      { op: "move_members", ids: [moved], from: lot, to: "default" },
    ]);
    expect(entry!.ops.some((op) => op.op === "join" && (op.ids as string[]).includes(moved))).toBe(true);
    expect((await sendToPrincipal(entry!)).outcome).toBe("applied");
  },
  SLOW
);

test(
  "a card with no lot moved into the default queue and then ranked is moved once by the entry a later move joins",
  async () => {
    forgetGestures();
    const [ranked, later] = (await pulledCards("no lot, moved then ranked", "no lot, moved after")) as [string, string];
    await queuedUpstream(1001);
    await queuedUpstream(1002);

    await whileCutOff(async () => {
      await gesture("move", { ids: [ranked], from: null, to: "default" });
      await post(replica, "/roadmap/upsert", { project_key: PK, id: ranked, queue: 1000, by: "offline-seeder" });
      await gesture("move", { ids: [later], from: null, to: "default" });
    });

    const [entry, ...others] = journal();
    expect(others).toEqual([]);
    expect([movesOf(entry!, ranked).length, movesOf(entry!, later).length], "one move to the default queue per card").toEqual([
      1, 1,
    ]);
    expect((await sendToPrincipal(entry!)).outcome).toBe("applied");
  },
  SLOW
);

test(
  "a card taken out of its lot and then ranked still enters the default queue by the entry after the one that took it out",
  async () => {
    forgetGestures();
    const { lot, cards } = await adoptedLot("taken out of its lot, then ranked");
    const [taken] = cards as [string];
    const [later] = (await pulledCards("no lot, moved after")) as [string];
    await queuedUpstream(1001);

    await whileCutOff(async () => {
      await gesture("move", { ids: [taken], from: lot, to: null });
      await post(replica, "/roadmap/upsert", { project_key: PK, id: taken, queue: 1000, by: "offline-seeder" });
      await gesture("move", { ids: [later], from: null, to: "default" });
    });

    const entries = journal();
    expect(
      entries.map((entry) => movesOf(entry, taken).map((op) => op.to)),
      "a move out of a lot does not count as an entry into the default queue"
    ).toEqual([[null], ["default"]]);
    for (const entry of entries) expect((await sendToPrincipal(entry)).outcome).toBe("applied");
  },
  SLOW
);

test(
  "a gesture whose merge leaves an older entry out still counts what that entry moves into the default queue",
  async () => {
    forgetGestures();
    const [ranked, later] = (await pulledCards("bounded earlier", "bounded later")) as [string, string];
    const rev = upstreamDefaultRev();
    const padded = [
      { op: "move_members", ids: [ranked], from: null, to: "default" },
      ...Array.from({ length: 499 }, () => ({ op: "remove", lot_id: "default", ids: [randomUUID()] })),
    ];

    await whileCutOff(async () => {
      sql(replica, "UPDATE roadmap_items SET lot_id = ?, queue = 1000 WHERE id = ?", "default", ranked);
      sql(
        replica,
        `INSERT INTO roadmap_queue_outbox (project_key, mutation_id, version, lots, bases, meta, ops, expected_queue_rev, withheld)
         VALUES (?, ?, 3, ?, ?, ?, ?, ?, ?)`,
        PK,
        randomUUID(),
        JSON.stringify(["default"]),
        "[]",
        "[]",
        JSON.stringify(padded),
        rev,
        "{}"
      );
      sql(
        replica,
        `INSERT INTO roadmap_queue_outbox (project_key, mutation_id, version, lots, ops, expected_queue_rev, withheld)
         VALUES (?, ?, 1, NULL, ?, ?, ?)`,
        PK,
        randomUUID(),
        JSON.stringify([{ op: "place", ids: [ranked], at: "end" }]),
        rev,
        JSON.stringify({ [ranked]: null })
      );
      await gesture("move", { ids: [later], from: null, to: "default" });
    });

    const entries = journal();
    expect(entries.length, "the 500 operations of the older entry keep it out of the merge").toBe(2);
    expect(movesOf(entries[1]!, ranked), "the entry after it does not move the card into the default queue again").toEqual([]);
    expect(
      entries[1]!.ops.some((op) => op.op === "place" && (op.ids as string[]).includes(ranked)),
      "the entry after it still ranks the card"
    ).toBe(true);
  },
  SLOW
);

let heldQueued = "";

test(
  "a card ranked on the replica alone keeps its rank until the test ends, next to a card the upstream holds queued",
  async () => {
    forgetGestures();
    heldQueued = await queuedUpstream(1001);
    const [stray] = (await pulledCards("rank left on the replica alone")) as [string];
    await whileCutOff(async () => {
      await post(replica, "/roadmap/upsert", { project_key: PK, id: stray, queue: 1000, by: "offline-seeder" });
    });
    expect(rows(replica, "SELECT queue FROM roadmap_items WHERE id = ?", stray)).toEqual([{ queue: 1000 }]);
  },
  SLOW
);

test(
  "a card ranked below what the previous test left on the replica alone is accepted by the principal, and a queued card keeps its rank",
  async () => {
    expect(heldQueued, "the test before this one ranks a card the upstream holds queued").not.toBe("");
    expect(
      rows<{ queue: number | null }>(replica, "SELECT queue FROM roadmap_items WHERE id = ?", heldQueued)[0]?.queue ?? null,
      "a card the upstream holds queued keeps its rank after the test that ranked it"
    ).not.toBeNull();
    forgetGestures();
    const [later] = (await pulledCards("no lot, moved after")) as [string];
    const queue = [await queuedUpstream(1001), await queuedUpstream(1002)];
    const taken = queue[1]!;

    try {
      await whileCutOff(async () => {
        await gesture("move", { ids: [taken], from: "default", to: null });
        await post(replica, "/roadmap/upsert", { project_key: PK, id: taken, queue: 999, by: "offline-seeder" });
        await gesture("move", { ids: [later], from: null, to: "default" });
      });

      const [entry, ...others] = journal();
      expect(others).toEqual([]);
      expect(
        (await sendToPrincipal(entry!)).outcome,
        "no rank left on the replica alone by an earlier test becomes the anchor of this one"
      ).toBe("applied");
    } finally {
      unranked(taken);
    }
  },
  SLOW
);

// Ranked past every card ranked here, so no card another test left ranked becomes the anchor; put back unranked after.
const rankLast = (id: string) => {
  const [{ top }] = rows<{ top: number | null }>(
    replica,
    "SELECT MAX(queue) AS top FROM roadmap_items WHERE project_key = ? AND lot_id = 'default'",
    PK
  ) as [{ top: number | null }];
  return post(replica, "/roadmap/upsert", { project_key: PK, id, queue: (top ?? 0) + 1, by: "offline-seeder" });
};
const unranked = (...ids: string[]) =>
  ids.forEach((id) => sql(replica, "UPDATE roadmap_items SET queue = NULL WHERE id = ?", id));

const expectRankedAfterEntering = (entry: ReturnType<typeof journal>[number], card: string) => {
  const names = (op: Answer) => (op.ids as string[]).includes(card);
  const entered = entry.ops.findLastIndex((op) => op.op === "move_members" && op.to === "default" && names(op));
  const ranked = entry.ops.findLastIndex(
    (op) => (op.op === "place" || op.op === "join") && op.lot_id === "default" && names(op)
  );
  expect([entered >= 0, ranked > entered], "the card is ranked after it enters the default queue again").toEqual([
    true,
    true,
  ]);
};

test(
  "a card taken out of the default queue and then ranked is moved back into it by the entry the next gesture joins",
  async () => {
    forgetGestures();
    const [later] = (await pulledCards("no lot, moved after")) as [string];
    const queue = [await queuedUpstream(1001), await queuedUpstream(1002)];
    const taken = queue[1]!;

    try {
      await whileCutOff(async () => {
        await gesture("move", { ids: [taken], from: "default", to: null });
        await rankLast(taken);
        await gesture("move", { ids: [later], from: null, to: "default" });
      });

      const [entry, ...others] = journal();
      expect(others).toEqual([]);
      expect(
        movesOf(entry!, taken).map((op) => [op.from, op.to]),
        "the card leaves the default queue and enters it again before it is ranked"
      ).toEqual([
        ["default", null],
        [null, "default"],
      ]);
      expectRankedAfterEntering(entry!, taken);
      expect((await sendToPrincipal(entry!)).outcome).toBe("applied");
    } finally {
      unranked(taken);
    }
  },
  SLOW
);

test(
  "a card taken out of the default queue is moved back into it when it is ranked after another card",
  async () => {
    forgetGestures();
    const [later] = (await pulledCards("no lot, moved after")) as [string];
    const queue = [await queuedUpstream(1001), await queuedUpstream(1002), await queuedUpstream(1003)];
    const [, taken, other] = queue as [string, string, string];

    try {
      await whileCutOff(async () => {
        await gesture("move", { ids: [taken], from: "default", to: null });
        await rankLast(other);
        await rankLast(taken);
        await gesture("move", { ids: [later], from: null, to: "default" });
      });

      const [entry, ...others] = journal();
      expect(others).toEqual([]);
      expect(
        movesOf(entry!, taken).map((op) => [op.from, op.to]),
        "the card enters the default queue again once, whichever ranking came first"
      ).toEqual([
        ["default", null],
        [null, "default"],
      ]);
      expectRankedAfterEntering(entry!, taken);
      expect((await sendToPrincipal(entry!)).outcome).toBe("applied");
    } finally {
      unranked(taken, other);
    }
  },
  SLOW
);

test(
  "a card that went through a lot and came back to the default queue is not moved into it again when ranked",
  async () => {
    forgetGestures();
    const { lot } = await adoptedLot("lot for a round trip");
    const [later] = (await pulledCards("no lot, moved after")) as [string];
    const queue = [await queuedUpstream(1001), await queuedUpstream(1002)];
    const back = queue[1]!;

    try {
      await whileCutOff(async () => {
        await gesture("move", { ids: [back], from: "default", to: lot });
        await gesture("move", { ids: [back], from: lot, to: "default" });
        await rankLast(back);
        await gesture("move", { ids: [later], from: null, to: "default" });
      });

      const [entry, ...others] = journal();
      expect(others).toEqual([]);
      expect(
        movesOf(entry!, back).map((op) => [op.from, op.to]),
        "a card back in the default queue by an earlier move enters it once"
      ).toEqual([
        ["default", lot],
        [lot, "default"],
      ]);
      expectRankedAfterEntering(entry!, back);
      expect((await sendToPrincipal(entry!)).outcome).toBe("applied");
    } finally {
      unranked(back);
    }
  },
  SLOW
);

test(
  "a card taken out of the default queue again after it came back is moved into it once more when ranked",
  async () => {
    forgetGestures();
    const [later] = (await pulledCards("no lot, moved after")) as [string];
    const queue = [await queuedUpstream(1001), await queuedUpstream(1002)];
    const wandering = queue[1]!;

    try {
      await whileCutOff(async () => {
        await gesture("move", { ids: [wandering], from: "default", to: null });
        await gesture("move", { ids: [wandering], from: null, to: "default" });
        await gesture("move", { ids: [wandering], from: "default", to: null });
        await rankLast(wandering);
        await gesture("move", { ids: [later], from: null, to: "default" });
      });

      const [entry, ...others] = journal();
      expect(others).toEqual([]);
      expect(
        movesOf(entry!, wandering).map((op) => [op.from, op.to]),
        "the last move out of the default queue decides: the card enters it once more before it is ranked"
      ).toEqual([
        ["default", null],
        [null, "default"],
        ["default", null],
        [null, "default"],
      ]);
      expectRankedAfterEntering(entry!, wandering);
      expect((await sendToPrincipal(entry!)).outcome).toBe("applied");
    } finally {
      unranked(wandering);
    }
  },
  SLOW
);

// --- Requests bound to the upstream the lots were read from ---

const OTHER_BROKER = "broker-somebody-else";

const relayedOf = (path: string, replica_id: string | null, card = ""): Answer[] =>
  relayed
    .filter((sent) => sent.path === path && sent.body.includes(card))
    .map((sent) => JSON.parse(sent.body) as Answer)
    .filter((request) => request.replica_id === replica_id);

/**
 * Waits for two further requests, the second sent once the answer to the first is dealt with, or for `consumed`,
 * after which no request may follow.
 */
async function answeredAgain(path: string, card: string, consumed: () => boolean = () => false, from = replicaId) {
  const target = relayedOf(path, from, card).length + 2;
  await until(`two further requests to ${path}`, () => consumed() || relayedOf(path, from, card).length >= target);
}

test(
  "a bound replica names its upstream in a queue mutation, and an answer naming another broker or none consumes nothing",
  async () => {
    forgetGestures();
    const [card] = (await pulledCards("bound queue move")) as [string];
    const receipt = (request: Answer, named: Answer) =>
      Response.json({ mutation_id: request.mutation_id, payload_hash: "h", queue_rev: 1, replayed: false, items: [], ...named });
    const refusal = (status: number, named: Answer) =>
      Response.json({ error: "conflict", reason: "queue_rev", item_id: card, ...named }, { status });
    const answers: [string, (request: Answer) => Response][] = [
      ["an acknowledgement of another broker", (request) => receipt(request, { broker_id: OTHER_BROKER })],
      ["an acknowledgement naming none", (request) => receipt(request, {})],
      ["a refusal of another broker", () => refusal(409, { broker_id: OTHER_BROKER })],
      ["a refusal naming none", () => refusal(409, {})],
      ["a card refusal naming none", () => refusal(400, {})],
    ];
    // An outage keeps the entry whatever the code under test, so the state to compare with is taken under it.
    queueDeltaAnswer = () => Response.json({ error: "later" }, { status: 503 });
    await post(replica, "/roadmap/upsert", { project_key: PK, id: card, queue: 1, by: "offline-seeder" });
    await until("the move is sent", () => journal()[0]?.sent_at != null);
    const held = [journal(), places(card)];

    for (const [name, answer] of answers) {
      queueDeltaAnswer = answer;
      await answeredAgain("/roadmap/sync/queue-delta", card, () => journal().length === 0);
      expect([name, journal(), places(card)]).toEqual([name, ...held]);
    }
    expect(
      new Set(relayedOf("/roadmap/sync/queue-delta", replicaId, card).map((request) => request.expected_broker_id))
    ).toEqual(new Set([upstreamBrokerId]));

    queueDeltaAnswer = null;
    await until("the bound upstream takes the move", () => journal().length === 0);
  },
  SLOW
);

const localLock = (broker: TestBroker, id: string) =>
  sql(
    broker,
    `UPDATE roadmap_items SET locked = 1, locked_by = 'deck', locked_at = datetime('now'), lock_scope = 'local',
       lock_parked_at = datetime('now'), lock_parked_by = 'deck' WHERE id = ?`,
    id
  );
const awaitRelease = (broker: TestBroker, id: string) =>
  sql(
    broker,
    `UPDATE roadmap_items SET locked = 0, locked_by = NULL, locked_at = NULL, lock_scope = 'release_pending',
       lock_parked_at = NULL, lock_parked_by = NULL, lock_release_owner = 'deck' WHERE id = ?`,
    id
  );
const scopeOf = (broker: TestBroker, id: string) =>
  rows<{ lock_scope: string | null }>(broker, "SELECT lock_scope FROM roadmap_items WHERE id = ?", id)[0]!.lock_scope;
const claimBody = (replica_id: string | null, id: string) =>
  JSON.stringify({ replica_id, id, action: "claim", owner: { peer_id: "deck", group_id: null } });
const lockBodies = (card: string) =>
  relayed.filter((sent) => sent.path === "/roadmap/sync/lock" && sent.body.includes(card)).map((sent) => sent.body);

test(
  "a lock answer naming another broker or none writes no lock scope and leaves a release pending",
  async () => {
    const [card] = (await pulledCards("bound lock")) as [string];
    const answer = (status: number, body: Answer) => () => Response.json(body, { status });
    const claims: [string, () => Response][] = [
      ["a claim taken by another broker", answer(200, { scope: "global", broker_id: OTHER_BROKER })],
      ["a claim taken by a broker naming none", answer(200, { scope: "global" })],
      ["a contest of another broker", answer(409, { scope: "contested", broker_id: OTHER_BROKER })],
      ["a contest naming none", answer(409, { scope: "contested" })],
    ];
    lockAnswer = claims[0]![1];
    localLock(replica, card);
    for (const [name, fake] of claims) {
      lockAnswer = fake;
      await answeredAgain("/roadmap/sync/lock", card);
      expect([name, scopeOf(replica, card)]).toEqual([name, "local"]);
    }
    lockAnswer = answer(503, { error: "restarting" });
    await answeredAgain("/roadmap/sync/lock", card);
    // A 5xx fails the pass as an outage does: it is not noted as a lock held back.
    expect(readFileSync(join(replica.env.CLAUDE_PEERS_LOG_DIR!, "broker.log"), "utf8")).not.toContain("held, the answer (503)");
    lockAnswer = null;
    await until("the bound upstream grants the claim", () => scopeOf(replica, card) === "global");

    const releases: [string, () => Response][] = [
      ["a release answered by another broker", answer(200, { released: true, item: null, broker_id: OTHER_BROKER })],
      ["a release answered by a broker naming none", answer(200, { released: true, item: null })],
      ["an unknown card of another broker", answer(404, { error: "unknown", broker_id: OTHER_BROKER })],
      ["an unknown card of a broker naming none", answer(404, { error: "unknown" })],
    ];
    lockAnswer = releases[0]![1];
    awaitRelease(replica, card);
    for (const [name, fake] of releases) {
      lockAnswer = fake;
      await answeredAgain("/roadmap/sync/lock", card, () => scopeOf(replica, card) !== "release_pending");
      expect([name, scopeOf(replica, card)]).toEqual([name, "release_pending"]);
    }
    expect(new Set(relayedOf("/roadmap/sync/lock", replicaId, card).map((request) => request.expected_broker_id))).toEqual(
      new Set([upstreamBrokerId])
    );

    lockAnswer = null;
    await until("the bound upstream takes the release", () => scopeOf(replica, card) === null);
    expect(rows(upstream, "SELECT locked FROM roadmap_items WHERE id = ?", card)).toEqual([{ locked: 0 }]);
  },
  SLOW
);

test(
  "with the flag off a replica names no upstream, and takes answers that name none",
  async () => {
    const card = await upstreamCard("unbound witness");
    await until("the card reaches the unflagged replica", () => holds(plain, "roadmap_items", "id", card));
    const plainId = meta(plain, "replica_id");
    // As on a replica whose flag was on once: the stored binding alone names nobody.
    sql(plain, "INSERT INTO roadmap_sync_meta (key, value) VALUES ('lot_upstream_broker_id', ?)", OTHER_BROKER);

    try {
      await post(plain, "/roadmap/upsert", { project_key: PK, id: card, queue: 1, by: "offline-seeder" });
      await until("the move is taken", () => rows(plain, "SELECT 1 FROM roadmap_queue_outbox").length === 0);
      localLock(plain, card);
      await until("the claim is taken", () => scopeOf(plain, card) === "global");
      await answeredAgain("/roadmap/sync/lock", card, undefined, plainId!);
      awaitRelease(plain, card);
      await until("the release is taken", () => scopeOf(plain, card) === null);

      expect(Object.keys(relayedOf("/roadmap/sync/queue-delta", plainId, card)[0]!)).toEqual([
        "replica_id",
        "project_key",
        "mutation_id",
        "expected_queue_rev",
        "ops",
      ]);
      expect(lockBodies(card)).toContain(claimBody(plainId, card));
    } finally {
      sql(plain, "DELETE FROM roadmap_sync_meta WHERE key = 'lot_upstream_broker_id'");
    }
  },
  SLOW
);

/** A release the upstream seems to take but names another broker for: it stays pending, the pass goes on. */
const heldRelease = () => Response.json({ released: true, item: null, broker_id: OTHER_BROKER });

test(
  "a release made while a pull of the claimed row travels stays pending, and the upstream takes it",
  async () => {
    const [card] = (await pulledCards("release under a travelling pull")) as [string];
    localLock(replica, card);
    await until("the claim is granted", () => scopeOf(replica, card) === "global");
    lockAnswer = heldRelease;

    // A rank move serves the claimed row again, to this very pull.
    await whileAPullTravels(async () => {
      awaitRelease(replica, card);
      move(upstream, card, "default", 9);
    });
    await atPassStart();

    expect(scopeOf(replica, card), "the claimed row it brings does not take the release back").toBe("release_pending");
    lockAnswer = null;
    await until("the bound upstream takes the release", () => scopeOf(replica, card) === null);
    expect(rows(upstream, "SELECT locked FROM roadmap_items WHERE id = ?", card)).toEqual([{ locked: 0 }]);
    move(upstream, card, null, null);
  },
  SLOW
);

test.each<[string, () => Response]>([
  ["granted", () => Response.json({ scope: "global", broker_id: upstreamBrokerId })],
  ["contested", () => Response.json({ scope: "contested", broker_id: upstreamBrokerId }, { status: 409 })],
])(
  "a release made while the answer to a claim, %s, is on its way stays pending, and the upstream takes it",
  async (_, answer) => {
    const [card] = (await pulledCards("release under a travelling claim")) as [string];
    let letGo!: (response: Response) => void;
    const travelling = new Promise<Response>((resolve) => (letGo = resolve));
    let claimed = false;
    lockAnswer = (request) => {
      if (request.action !== "claim") return heldRelease();
      claimed = true;
      return travelling;
    };
    localLock(replica, card);
    await until("the claim is sent", () => claimed);
    awaitRelease(replica, card);
    letGo(answer());
    await atPassStart();

    expect(scopeOf(replica, card), "the answer to the claim does not overwrite the release").toBe("release_pending");
    expect(rows(replica, "SELECT lock_release_owner FROM roadmap_items WHERE id = ?", card)).toEqual([{ lock_release_owner: "deck" }]);
    lockAnswer = null;
    await until("the bound upstream takes the release", () => scopeOf(replica, card) === null);
    expect(rows(upstream, "SELECT locked FROM roadmap_items WHERE id = ?", card)).toEqual([{ locked: 0 }]);
  },
  SLOW
);

test(
  "the answer to a claim is not taken for a lock that another group holds since",
  async () => {
    const [card] = (await pulledCards("claim under a changed lock")) as [string];
    let letGo!: (response: Response) => void;
    const travelling = new Promise<Response>((resolve) => (letGo = resolve));
    let claimed = false;
    lockAnswer = (request) => {
      if (request.action !== "claim" || claimed) return heldRelease();
      claimed = true;
      return travelling;
    };
    localLock(replica, card);
    await until("the claim is sent", () => claimed);
    sql(replica, "UPDATE roadmap_items SET locked_group = 'another-group' WHERE id = ?", card);
    letGo(Response.json({ scope: "global", broker_id: upstreamBrokerId }));
    await atPassStart();

    expect(scopeOf(replica, card), "the lock is no longer the one the answer is about").toBe("local");
    awaitRelease(replica, card);
    lockAnswer = null;
    await until("the bound upstream takes the release", () => scopeOf(replica, card) === null);
  },
  SLOW
);

test(
  "the answer to a claim is not taken for a lock that another peer of the group holds since",
  async () => {
    const [card] = (await pulledCards("claim under another holder")) as [string];
    let letGo!: (response: Response) => void;
    const travelling = new Promise<Response>((resolve) => (letGo = resolve));
    let claimed = false;
    lockAnswer = (request) => {
      if (request.action !== "claim" || claimed) return heldRelease();
      claimed = true;
      return travelling;
    };
    localLock(replica, card);
    await until("the claim is sent", () => claimed);
    sql(replica, "UPDATE roadmap_items SET locked_by = 'another-holder' WHERE id = ?", card);
    letGo(Response.json({ scope: "global", broker_id: upstreamBrokerId }));
    await atPassStart();

    expect(scopeOf(replica, card), "the lock is no longer the one the answer is about").toBe("local");
    awaitRelease(replica, card);
    lockAnswer = null;
    await until("the bound upstream takes the release", () => scopeOf(replica, card) === null);
  },
  SLOW
);

test(
  "the answer to a release is not taken for a release of another owner made since",
  async () => {
    const [card] = (await pulledCards("release under a changed owner")) as [string];
    let letGo!: (response: Response) => void;
    const travelling = new Promise<Response>((resolve) => (letGo = resolve));
    let asked = false;
    lockAnswer = (request) => {
      if (request.action !== "release" || asked) return heldRelease();
      asked = true;
      return travelling;
    };
    awaitRelease(replica, card);
    await until("the release is sent", () => asked);
    sql(replica, "UPDATE roadmap_items SET lock_release_owner = 'another-holder' WHERE id = ?", card);
    letGo(Response.json({ released: true, item: null, broker_id: upstreamBrokerId }));
    await atPassStart();

    expect(
      rows(replica, "SELECT lock_scope, lock_release_owner FROM roadmap_items WHERE id = ?", card),
      "the release of the other owner still waits"
    ).toEqual([{ lock_scope: "release_pending", lock_release_owner: "another-holder" }]);
    lockAnswer = null;
    await until("the bound upstream takes that release", () => scopeOf(replica, card) === null);
  },
  SLOW
);

// --- A named lot processed on the replica ---

interface SendWorld {
  lot: string;
  cards: string[];
  group: { id: string; hash: string };
  run: RunCredential;
  lead: { peer_id: string; instance_token: string };
}

let sendWorlds = 0;

/** The helpers' request, under the Bearer both replicas of this file demand. */
const withBearer: PostFn = async (url, body) => {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as never };
};

/** Ranked cards of an upstream lot, an operator run on `at` and its attested lead; `at` holds the lot first. */
async function sendWorld(at: TestBroker, ...titles: string[]): Promise<SendWorld> {
  const lot = upstreamLot();
  const cards: string[] = [];
  for (const [rank, title] of titles.entries()) {
    const { item } = await call("/roadmap/upsert", { project_key: PK, title, status: "planned", by: "offline-seeder" });
    move(upstream, item.id as string, lot, rank + 1);
    cards.push(item.id as string);
  }
  await rankedOn(at, lot, cards);
  if (at === replica) await adoptedBase(lot, cards);
  return { lot, cards, ...(await leadOn(at)) };
}

/** Waits for the replica to adopt the base of the lot with these members: a send writes its entry over that base. */
const adoptedBase = (lot: string, cards: string[]): Promise<void> =>
  until("the replica adopts the base of the lot", () => {
    const base = stateOf(lot)?.base;
    return base?.kind === "known" && [...base.snapshot.members].sort().join() === [...cards].sort().join();
  });

/** Waits for `at` to hold the cards in the lot, one rank each in the order given. */
const rankedOn = (at: TestBroker, lot: string, cards: string[]): Promise<void> =>
  until("the cards are ranked in the lot", () =>
    cards.every((id, rank) => {
      const row = rows<{ lot_id: string | null; queue: number | null }>(
        at,
        "SELECT lot_id, queue FROM roadmap_items WHERE id = ?",
        id
      )[0];
      return row?.lot_id === lot && row.queue === rank + 1;
    })
  );

/** An operator run on `at` and the lead it attests. */
async function leadOn(at: TestBroker): Promise<Pick<SendWorld, "group" | "run" | "lead">> {
  const secret = `offline-send-${randomUUID()}`;
  const group = { id: await groupId(secret), hash: await sha256Hex(secret) };
  const run = await mintRunCredential(at, group, PK, withBearer);
  const lead = await registerAttestedInstance(
    at,
    run,
    "offline-host",
    `/offline/lead-${++sendWorlds}`,
    { project_key: PK },
    withBearer
  );
  expect(lead.status, JSON.stringify(lead.body)).toBe(200);
  return { group, run, lead: lead.body };
}

/** The operator's signed send of the given cards of a lot to its lead; `epoch` null starts the lot. */
async function sendCards(at: TestBroker, world: SendWorld, ids: string[], epoch: number | null) {
  const listed = await fetch(`${at.url}/roadmap/list`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ project_key: PK }),
  });
  const items = ((await listed.json()) as { items: Answer[] }).items;
  const intent = {
    broker_id: meta(at, "broker_id"),
    operation_id: `${Date.now() + 60_000}:${randomUUID()}`,
    project_key: PK,
    group_id: world.group.id,
    mode: "wave",
    target_kind: "lead",
    to_peer_id: world.lead.peer_id,
    members: ids.map((id) => {
      const item = items.find((candidate) => candidate.id === id)!;
      return {
        id,
        expected_content_rev: item.content_rev,
        expected_dispatch_state_tag: item.dispatch_state_tag,
      };
    }),
    lot: epoch === null ? { lot_id: world.lot, epoch, closed_epoch: 0 } : { lot_id: world.lot, epoch },
  };
  const res = await fetch(`${at.url}/roadmap/dispatch-atomic`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
    body: JSON.stringify(deckAuthored({ action: "execute", intent, group_secret_hash: world.group.hash, run_ref: world.run.run }, "/roadmap/dispatch-atomic")),
  });
  return { status: res.status, body: (await res.json()) as Answer };
}

const executionsOf = (at: TestBroker, lot: string) =>
  rows(at, "SELECT epoch, state FROM roadmap_lot_executions WHERE lot_id = ?", lot);
const sendsOf = (at: TestBroker, lot: string) => rows(at, "SELECT card_id FROM roadmap_lot_dispatched WHERE lot_id = ?", lot);

/** The pull serves rows in revision order: a card born now upstream arrives after every change made before. */
async function pulledPastNow(): Promise<void> {
  const marker = await upstreamCard(`pulled past ${randomUUID()}`);
  await until("the replica pulls past the upstream changes made so far", () => replicaHasCard(marker));
}

/** The operator's close of a lot's epoch 1 on the replica, confirming the cards whose sends are open. */
const closeOnReplica = async (lot: string, open: string[]) =>
  post(
    replica,
    "/roadmap/lot/execution/close",
    await lotAuthored(replica, "/roadmap/lot/execution/close", {
      project_key: PK,
      lot_id: lot,
      expected_epoch: 1,
      confirm_card_ids: open,
    })
  );

test(
  "a flagged replica starts a named lot, and the rank the sent card leaves is a version 3 entry written with the send",
  async () => {
    forgetGestures();
    const world = await sendWorld(replica, "sent first", "sent second");
    const [first, second] = world.cards as [string, string];

    const sent = await sendCards(replica, world, [first], null);

    expect([sent.status, sent.body.delivery], JSON.stringify(sent.body)).toEqual([200, "sent"]);
    expect(executionsOf(replica, world.lot)).toEqual([{ epoch: 1, state: "running" }]);
    expect(sendsOf(replica, world.lot)).toEqual([{ card_id: first }]);
    expect(
      journal().map((entry) => [entry.version, entry.lots, entry.sent_at]),
      "the send leaves one entry the principal has not seen"
    ).toEqual([[3, [world.lot], null]]);
    expect(journal()[0]!.ops, "the entry takes the card out of its wave").toContainEqual(
      expect.objectContaining({ ids: [first] })
    );
    expect([placed(first)?.queue, placed(second)?.queue]).toEqual([null, 2]);
  },
  SLOW
);

test(
  "after a send the pull leaves the rank out, and the next wave still goes",
  async () => {
    forgetGestures();
    const world = await sendWorld(replica, "wave one", "wave two");
    const [first, second] = world.cards as [string, string];
    expect((await sendCards(replica, world, [first], null)).body.delivery).toBe("sent");

    // The principal knows nothing of the send and serves the card with its rank once more.
    await call("/roadmap/upsert", { project_key: PK, id: first, description: "edited upstream", by: "offline-seeder" });
    await pulledPastNow();
    await replicaPasses(2);

    expect(placed(first)?.queue, "the pull does not give the sent card its rank back").toBeNull();
    const next = await sendCards(replica, world, [second], 1);
    expect([next.status, next.body.delivery], JSON.stringify(next.body)).toEqual([200, "sent"]);
  },
  SLOW
);

test(
  "a replica cut off from the principal starts a lot and sends its next wave: no network alone holds a lot back",
  async () => {
    forgetGestures();
    const world = await sendWorld(replica, "started cut off", "sent cut off");
    const [first, second] = world.cards as [string, string];

    await whileCutOff(async () => {
      const started = await sendCards(replica, world, [first], null);
      expect(started.body.delivery, JSON.stringify(started.body)).toBe("sent");
      const next = await sendCards(replica, world, [second], 1);
      expect(next.body.delivery, JSON.stringify(next.body)).toBe("sent");
    });
    expect((await closeOnReplica(world.lot, [first, second])).error).toBeUndefined();
  },
  SLOW
);

test(
  "a send whose journal entry cannot be written is refused whole",
  async () => {
    forgetGestures();
    const world = await sendWorld(replica, "not journaled");
    sql(
      replica,
      "CREATE TRIGGER refuse_journal BEFORE INSERT ON roadmap_queue_outbox BEGIN SELECT RAISE(ABORT, 'journal refused by the test'); END"
    );
    try {
      const sent = await sendCards(replica, world, world.cards, null);
      expect(sent.body.delivery, JSON.stringify(sent.body)).not.toBe("sent");
    } finally {
      sql(replica, "DROP TRIGGER refuse_journal");
    }

    expect([executionsOf(replica, world.lot), sendsOf(replica, world.lot), journal()]).toEqual([[], [], []]);
    expect(placed(world.cards[0]!)?.queue).toBe(1);

    const retried = await sendCards(replica, world, world.cards, null);
    expect(retried.body.delivery, JSON.stringify(retried.body)).toBe("sent");
    expect(journal()).toHaveLength(1);
  },
  SLOW
);

test(
  "without the flag a replica refuses to start a named lot and journals nothing",
  async () => {
    const world = await sendWorld(plain, "plain start");
    const sent = await sendCards(plain, world, world.cards, null);

    expect([sent.status, sent.body.delivery, sent.body.reason], JSON.stringify(sent.body)).toEqual([
      409,
      "not-sent",
      "lot_execution_replica",
    ]);
    expect([executionsOf(plain, world.lot), sendsOf(plain, world.lot)]).toEqual([[], []]);
    expect(rows(plain, "SELECT 1 FROM roadmap_queue_outbox WHERE version = 3")).toEqual([]);

    // An execution row left by a flagged broker on the same database holds nothing once the flag is off.
    sql(
      plain,
      `INSERT INTO roadmap_lot_executions (project_key, lot_id, epoch, state, operator_id, group_id, run_ref,
         controller_ref, controller_peer_id, started_at)
       VALUES (?, ?, 1, 'running', 'operator', 'group', 'run', 'controller', 'lead', datetime('now'))`,
      PK,
      world.lot
    );
    await call("/roadmap/upsert", { project_key: PK, id: world.cards[0]!, description: "edited for plain", by: "offline-seeder" });
    await until("the flag-off replica applies the edit", () =>
      rows<{ description: string }>(plain, "SELECT description FROM roadmap_items WHERE id = ?", world.cards[0]!)[0]
        ?.description === "edited for plain"
    );
  },
  SLOW
);

test(
  "a lot with an execution of its own is left as it is by the pull until the execution closes",
  async () => {
    forgetGestures();
    const world = await sendWorld(replica, "held one", "held two");
    const [first, second] = world.cards as [string, string];
    const sent = await sendCards(replica, world, [first], null);
    expect(sent.body.delivery, JSON.stringify(sent.body)).toBe("sent");
    // Only the execution holds the lot once the principal has taken the entry the send wrote.
    sendLots();
    await until("the principal takes the entry of the send", () => journal().length === 0 && proposalOf(world.lot) === null);

    const elsewhere = upstreamLot();
    sql(upstream, "UPDATE roadmap_lots SET name = 'renamed upstream' WHERE id = ?", world.lot);
    move(upstream, second, elsewhere, 1);
    const description = () =>
      rows<{ description: string }>(replica, "SELECT description FROM roadmap_items WHERE id = ?", second)[0]?.description;
    const untouched = description();
    await call("/roadmap/upsert", { project_key: PK, id: second, description: "touched upstream", by: "offline-seeder" });
    await pulledPastNow();
    await replicaPasses(2);

    expect(rows(replica, "SELECT name FROM roadmap_lots WHERE id = ?", world.lot)).toEqual([{ name: "lot" }]);
    expect([placed(second)?.lot_id, placed(second)?.queue, description()]).toEqual([world.lot, 1, untouched]);

    sql(replica, "UPDATE roadmap_lot_executions SET state = 'interrupted' WHERE lot_id = ?", world.lot);
    sql(upstream, "UPDATE roadmap_lots SET name = 'renamed again' WHERE id = ?", world.lot);
    await call("/roadmap/upsert", { project_key: PK, id: second, description: "touched again", by: "offline-seeder" });
    await pulledPastNow();
    await replicaPasses(2);
    expect(
      [rows(replica, "SELECT name FROM roadmap_lots WHERE id = ?", world.lot), placed(second)?.lot_id, description()],
      "an interrupted execution holds its lot as a running one does"
    ).toEqual([[{ name: "lot" }], world.lot, untouched]);

    const closed = await post(
      replica,
      "/roadmap/lot/execution/close",
      await lotAuthored(replica, "/roadmap/lot/execution/close", {
        project_key: PK,
        lot_id: world.lot,
        expected_epoch: 1,
        confirm_card_ids: [first],
      })
    );
    expect(closed.error).toBeUndefined();
    await until("the lot is taken as the upstream holds it", () =>
      placed(second)?.lot_id === elsewhere &&
      description() === "touched again" &&
      rows<{ name: string }>(replica, "SELECT name FROM roadmap_lots WHERE id = ?", world.lot)[0]?.name === "renamed again"
    );
  },
  SLOW
);

test(
  "a close signed for the principal is refused by a replica holding the same lot and epoch, and changes nothing there",
  async () => {
    forgetGestures();
    const principal = await sendWorld(upstream, "replayed one", "replayed two");
    const [first] = principal.cards as [string, string];
    await rankedOn(replica, principal.lot, principal.cards);
    const here = { ...principal, ...(await leadOn(replica)) };
    expect((await sendCards(upstream, principal, [first], null)).body.delivery).toBe("sent");
    expect((await sendCards(replica, here, [first], null)).body.delivery).toBe("sent");

    const envelope = JSON.stringify(
      deckAuthored({
        project_key: PK,
        lot_id: principal.lot,
        expected_epoch: 1,
        confirm_card_ids: [first],
        route: "/roadmap/lot/execution/close",
        broker_id: upstreamBrokerId,
      })
    );
    const closeAt = async (at: TestBroker) => {
      const res = await fetch(`${at.url}/roadmap/lot/execution/close`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
        body: envelope,
      });
      return [res.status, ((await res.json()) as Answer).code ?? null];
    };

    expect(await closeAt(upstream)).toEqual([200, null]);
    expect(await closeAt(replica), "the same bytes, on the replica").toEqual([409, "lot_broker_mismatch"]);
    expect(executionsOf(replica, principal.lot)).toEqual([{ epoch: 1, state: "running" }]);
    expect(rows(replica, "SELECT settled_as FROM roadmap_lot_dispatched WHERE lot_id = ?", principal.lot)).toEqual([
      { settled_as: null },
    ]);
    forgetGestures();
  },
  SLOW
);

const cardOn = (at: TestBroker, id: string) =>
  rows(at, "SELECT status, description, title, locked, locked_by, lock_scope FROM roadmap_items WHERE id = ?", id)[0];

test(
  "the pull writes no status, content or lock on the cards of a lot running here, and a card closed upstream keeps its send open until the local close",
  async () => {
    forgetGestures();
    const world = await sendWorld(replica, "closed elsewhere", "edited elsewhere");
    const [first, second] = world.cards as [string, string];
    const sent = await sendCards(replica, world, [first], null);
    expect(sent.body.delivery, JSON.stringify(sent.body)).toBe("sent");
    sendLots();
    await until("the principal takes the entry of the send", () => journal().length === 0 && proposalOf(world.lot) === null);
    const before = [cardOn(replica, first), cardOn(replica, second)];

    await call("/roadmap/upsert", { project_key: PK, id: first, status: "done", by: "offline-seeder" });
    await call("/roadmap/upsert", { project_key: PK, id: second, description: "edited upstream", by: "offline-seeder" });
    sql(
      upstream,
      `UPDATE roadmap_items SET locked = 1, locked_by = 'principal-worker', locked_group = 'principal-group',
         locked_at = datetime('now'), lock_parked_at = datetime('now'), lock_parked_by = 'principal-worker',
         title = 'locked upstream' WHERE id = ?`,
      second
    );
    await pulledPastNow();
    await replicaPasses(2);

    expect(
      rows(replica, "SELECT card_id, settled_at FROM roadmap_lot_dispatched WHERE lot_id = ?", world.lot),
      "a done received settles no send of the lot"
    ).toEqual([{ card_id: first, settled_at: null }]);
    expect([cardOn(replica, first), cardOn(replica, second)], "status, content and lock stay as the execution left them").toEqual(
      before
    );

    expect((await closeOnReplica(world.lot, [first])).error).toBeUndefined();
    expect(rows(replica, "SELECT settled_as FROM roadmap_lot_dispatched WHERE lot_id = ?", world.lot)).toEqual([
      { settled_as: "closed" },
    ]);
    await until("the closed execution lets the pull apply what it held", () => {
      const [one, two] = [cardOn(replica, first), cardOn(replica, second)];
      return (
        one?.status === "done" &&
        two?.description === "edited upstream" &&
        two.title === "locked upstream" &&
        two.lock_scope === "remote"
      );
    });
  },
  SLOW
);

const executionState = (at: TestBroker, lot: string): Promise<Answer> =>
  post(at, "/roadmap/lot/execution/state", deckAuthored({ project_key: PK, lot_id: lot }));

const closedElsewhere = (...cards: [id: string, status: string][]) =>
  cards.map(([card_id, status]) => ({ card_id, status })).sort((a, b) => a.card_id.localeCompare(b.card_id));

test(
  "the execution state names the cards of a running lot that the bound upstream holds closed, until a pull applies them here",
  async () => {
    forgetGestures();
    const world = await sendWorld(replica, "closed upstream", "archived upstream", "edited only", "closed on both sides");
    const [sent, archived, edited, both] = world.cards as [string, string, string, string];
    expect((await sendCards(replica, world, [sent], null)).body.delivery).toBe("sent");
    sendLots();
    await until("the principal takes the entry of the send", () => journal().length === 0 && proposalOf(world.lot) === null);
    const named = async () => (await executionState(replica, world.lot)).done_elsewhere;
    const upstreamSets = async (id: string, change: Answer) => {
      await call("/roadmap/upsert", { project_key: PK, id, ...change, by: "offline-seeder" });
      await pulledPastNow();
      await replicaPasses(1);
    };
    expect(Object.keys(await executionState(replica, world.lot))).not.toContain("done_elsewhere");

    const mergeState = () =>
      rows<{ id: string; sync_base_rev: number; sync_base: string; sync_dirty: number }>(
        replica,
        "SELECT id, sync_base_rev, sync_base, sync_dirty FROM roadmap_items WHERE id IN (?, ?, ?) ORDER BY id",
        sent,
        archived,
        edited
      );

    try {
      // Edited here and refused at the push, a card stays dirty while the pull holds its row.
      refusedPushes.add(edited);
      sql(replica, "UPDATE roadmap_items SET title = 'edited here' WHERE id = ?", edited);
      await replicaPasses(1);
      const untouched = mergeState();
      expect(untouched.find((card) => card.id === edited)?.sync_dirty, "edited here, still dirty after a pass").toBe(1);

      rewrite = (answer) => {
        answer.broker_id = OTHER_BROKER;
      };
      await furtherPulls(1);
      await upstreamSets(sent, { status: "done" });
      expect(await named(), "a row of another broker is not kept").toBeUndefined();
      rewrite = null;
      await until("the row of the bound upstream is kept", () =>
        rows<{ sync_remote: string | null }>(replica, "SELECT sync_remote FROM roadmap_items WHERE id = ?", sent)[0]!.sync_remote !== null
      );
      expect(await named()).toEqual(closedElsewhere([sent, "done"]));

      await upstreamSets(archived, { status: "archived" });
      await upstreamSets(edited, { description: "edited upstream" });
      await upstreamSets(both, { status: "done" });
      expect(await named()).toEqual(closedElsewhere([sent, "done"], [archived, "archived"], [both, "done"]));
      expect(mergeState(), "a held row is stored apart: merge base and dirty mark stay").toEqual(untouched);
      expect(
        rows(replica, "SELECT status, sync_state FROM roadmap_items WHERE id IN (?, ?)", sent, archived),
        "the card here is neither closed nor parked as a conflict"
      ).toEqual([
        { status: "planned", sync_state: "clean" },
        { status: "planned", sync_state: "clean" },
      ]);

      await upstreamSets(sent, { status: "planned" });
      expect(await named(), "reopened upstream").toEqual(closedElsewhere([archived, "archived"], [both, "done"]));
      await upstreamSets(sent, { status: "done" });
      const waited = closedElsewhere([sent, "done"]);

      // Cut off, a card closed here stays clean: no push is refused into a conflict.
      await whileCutOff(async () => {
        sql(replica, "UPDATE roadmap_items SET status = 'done' WHERE id = ?", both);
        sql(replica, "UPDATE roadmap_items SET status = 'archived' WHERE id = ?", archived);
        expect(await named(), "closed here too").toEqual(waited);
        expect((await closeOnReplica(world.lot, [sent])).error).toBeUndefined();
        expect(await named(), "closed while cut off: nothing applied the rows yet").toEqual(waited);
      });
      await until("the pull after the close applies the row", () => cardOn(replica, sent)?.status === "done");
      expect(await named(), "nothing is left to name").toBeUndefined();
    } finally {
      rewrite = null;
      for (const id of [both, archived, edited]) {
        sql(replica, "UPDATE roadmap_items SET sync_state = 'clean', sync_remote = NULL, sync_dirty = 0 WHERE id = ?", id);
      }
      refusedPushes.delete(edited);
    }
  },
  SLOW
);

test(
  "a stored upstream row names a card only past the merge base, in the project and lot asked about, on a flagged replica, and an unreadable one is traced once",
  async () => {
    forgetGestures();
    const titles = ["parked past the base", "parked at the base", "parked unreadable", "parked in conflict", "parked below the base"];
    const world = await sendWorld(replica, ...titles);
    const other = await sendWorld(replica, "parked in another lot", "parked in another project");
    const unflagged = await sendWorld(plain, "parked with the flag off");
    const [past, atBase, unreadable, inConflict, belowBase] = world.cards as [string, string, string, string, string];
    const [otherLot, otherProject] = other.cards as [string, string];
    await replicaPasses(2);
    const moveTo = (projectKey: string, lot: string) =>
      sql(replica, "UPDATE roadmap_items SET project_key = ?, lot_id = ? WHERE id = ?", projectKey, lot, otherProject);
    const park = (at: TestBroker, id: string, revisionsPast: number) =>
      sql(
        at,
        `UPDATE roadmap_items SET sync_remote = json_set(sync_base, '$.id', id, '$.status', 'done',
           '$.content_rev', sync_base_rev + ?) WHERE id = ?`,
        revisionsPast,
        id
      );
    try {
      park(replica, past, 1);
      sql(replica, "UPDATE roadmap_items SET sync_remote = json_set(sync_remote, '$.id', 'another-card') WHERE id = ?", past);
      park(replica, belowBase, -1);
      park(replica, atBase, 0);
      park(replica, otherLot, 1);
      park(replica, otherProject, 1);
      moveTo("github.com/vocsap/replica-offline-other", world.lot);
      park(plain, unflagged.cards[0]!, 1);
      sql(replica, "UPDATE roadmap_items SET sync_remote = '{}' WHERE id = ?", unreadable);
      park(replica, inConflict, 1);
      sql(replica, "UPDATE roadmap_items SET sync_state = 'conflict' WHERE id = ?", inConflict);

      expect(
        ((await executionState(replica, world.lot)).done_elsewhere as Answer[]).map((card) => card.card_id),
        "a card in conflict is left to the conflicts"
      ).not.toContain(inConflict);
      const counted = closedElsewhere([past, "done"], [belowBase, "done"]);
      expect(
        (await executionState(replica, world.lot)).done_elsewhere,
        "a revision on either side of the base counts, under the id of the card here"
      ).toEqual(counted);
      expect((await executionState(replica, world.lot)).done_elsewhere).toEqual(counted);
      expect(Object.keys(await executionState(plain, unflagged.lot))).not.toContain("done_elsewhere");
      expect(
        replicaLog().split("\n").filter((line) => line.includes(unreadable) && line.includes("stored upstream row")).length,
        "two reads, one trace"
      ).toBe(1);
    } finally {
      moveTo(PK, other.lot);
      for (const id of [past, atBase, unreadable, inConflict, belowBase, otherLot, otherProject]) {
        sql(replica, "UPDATE roadmap_items SET sync_state = 'clean', sync_remote = NULL WHERE id = ?", id);
      }
      sql(plain, "UPDATE roadmap_items SET sync_remote = NULL WHERE id = ?", unflagged.cards[0]!);
    }
  },
  SLOW
);

const closureOn = (id: string) =>
  rows<{ sync_state: string; sync_dirty: number; sync_remote: string | null; sync_base_rev: number }>(
    replica,
    "SELECT sync_state, sync_dirty, sync_remote, sync_base_rev FROM roadmap_items WHERE id = ?",
    id
  )[0]!;

/** Closes each card on both brokers while the replica is cut off, so that neither side hears the other first. */
const closeOnBothSides = (...cards: string[]) =>
  whileCutOff(async () => {
    for (const id of cards) {
      sql(replica, "UPDATE roadmap_items SET status = 'done' WHERE id = ?", id);
      await call("/roadmap/upsert", { project_key: PK, id, status: "done", by: "offline-seeder" });
    }
  });

const closuresJudgedHere = (...cards: string[]) =>
  until("the replica judges every closure", () =>
    cards.every((id) => closureOn(id).sync_state === "conflict" || closureOn(id).sync_dirty === 0)
  );

test(
  "a card of a lot running here, closed here as the principal closed it, is adopted from its refused push",
  async () => {
    forgetGestures();
    const world = await sendWorld(replica, "closed on both while running");
    const [card] = world.cards as [string];
    expect((await sendCards(replica, world, [card], null)).body.delivery).toBe("sent");
    sendLots();
    await until("the principal takes the entry of the send", () => journal().length === 0 && proposalOf(world.lot) === null);

    await closeOnBothSides(card);
    await closuresJudgedHere(card);

    const [{ content_rev }] = rows<{ content_rev: number }>(upstream, "SELECT content_rev FROM roadmap_items WHERE id = ?", card) as [
      { content_rev: number },
    ];
    expect(closureOn(card)).toEqual({ sync_state: "clean", sync_dirty: 0, sync_remote: null, sync_base_rev: content_rev });
    expect(rows(replica, "SELECT 1 FROM roadmap_card_lot_bases WHERE card_id = ?", card), "no frozen lot base stays").toEqual([]);
    expect((await closeOnReplica(world.lot, [])).error).toBeUndefined();
  },
  SLOW
);

test(
  "closures on both sides stay conflicts while the rows come from another broker than the bound one, pulled or pushed",
  async () => {
    forgetGestures();
    const [plainCard] = (await pulledCards("closed twice under another broker")) as [string];
    const world = await sendWorld(replica, "running under another broker");
    const [running] = world.cards as [string];
    expect((await sendCards(replica, world, [running], null)).body.delivery).toBe("sent");
    sendLots();
    await until("the principal takes the entry of the send", () => journal().length === 0 && proposalOf(world.lot) === null);

    try {
      rewrite = (answer) => {
        answer.broker_id = OTHER_BROKER;
      };
      await furtherPulls(1);
      await closeOnBothSides(plainCard, running);
      await closuresJudgedHere(plainCard, running);

      expect(closureOn(plainCard).sync_state, "pulled from a broker that places nothing").toBe("conflict");
      expect(closureOn(running).sync_state, "refused to a push while the rows here may be another broker's").toBe("conflict");
    } finally {
      rewrite = null;
      await furtherPulls(2);
      for (const id of [plainCard, running]) {
        sql(replica, "UPDATE roadmap_items SET sync_state = 'clean', sync_remote = NULL, sync_dirty = 0 WHERE id = ?", id);
      }
      expect((await closeOnReplica(world.lot, [])).error).toBeUndefined();
    }
  },
  SLOW
);

const closureStamp = (broker: TestBroker, id: string) =>
  rows<{ deleted_at: string | null }>(broker, "SELECT deleted_at FROM roadmap_items WHERE id = ?", id)[0]!.deleted_at;

/**
 * Runs `judge` on a card archived on the principal then here while no pull carries it, so that the refusal of
 * its push alone judges.
 */
async function archivedOnBothUnpulled(title: string, judge: (card: string) => Promise<void>, tamper?: (card: string) => void) {
  const [card] = (await pulledCards(title)) as [string];
  try {
    rewrite = (answer) => {
      answer.items = answer.items.filter((item: Answer) => item.id !== card);
    };
    await furtherPulls(1);
    expect((await call("/roadmap/archive", { id: card, by: "offline-seeder" })).error).toBeUndefined();
    sql(upstream, "UPDATE roadmap_items SET deleted_at = '2001-01-01 00:00:00' WHERE id = ?", card);
    tamper?.(card);
    sql(replica, "UPDATE roadmap_items SET status = 'archived', deleted_at = datetime('now') WHERE id = ?", card);
    await judge(card);
  } finally {
    contentPush = null;
    rewrite = null;
    sql(replica, "UPDATE roadmap_items SET sync_state = 'clean', sync_remote = NULL, sync_dirty = 0 WHERE id = ?", card);
    sql(
      upstream,
      `UPDATE roadmap_items SET locked = 0, locked_by = NULL, locked_group = NULL, locked_at = NULL,
         lock_parked_at = NULL, lock_parked_by = NULL WHERE id = ?`,
      card
    );
  }
}

/** Passes the principal's answer to each content push of `card` through `change` before the replica reads it. */
function onPushAnswer(card: string, change: (answer: Answer) => void, status?: number): void {
  contentPush = async (request, forward) => {
    const res = await forward(request);
    if (request.item.id !== card) return res;
    const answer = (await res.json()) as Answer;
    change(answer);
    return Response.json(answer, { status: status ?? res.status });
  };
}

test(
  "a refused push of a closure the bound principal holds is adopted with its deletion stamp",
  () =>
    archivedOnBothUnpulled("pushed closure: archived on both", async (card) => {
      await closuresJudgedHere(card);
      expect([closureOn(card).sync_state, closureStamp(replica, card)]).toEqual(["clean", "2001-01-01 00:00:00"]);
    }),
  SLOW
);

test(
  "a refused push of a closure stating no reason is parked as a conflict, the contents being equal",
  () =>
    archivedOnBothUnpulled(
      "pushed closure: stating no reason",
      async (card) => {
        await closuresJudgedHere(card);
        expect(closureOn(card).sync_state).toBe("conflict");
      },
      (card) => onPushAnswer(card, (answer) => void delete answer.reason)
    ),
  SLOW
);

/** Refusals that say nothing of the card pushed: not the bound principal's, or carrying no row of that card. */
const UNATTESTED_REFUSALS: [string, (answer: Answer) => void][] = [
  ["from another broker", (answer) => void (answer.broker_id = OTHER_BROKER)],
  ["naming no broker", (answer) => void delete answer.broker_id],
  ["from another broker that says the card is gone", (answer) => void Object.assign(answer, { broker_id: OTHER_BROKER, item: null })],
  ["carrying no row at all", (answer) => void delete answer.item],
  ["carrying another card", (answer) => void (answer.item.id = randomUUID())],
  ["carrying a card of another project", (answer) => void (answer.item.project_key = "github.com/vocsap/somewhere-else")],
  ["carrying a deletion stamp that is no date", (answer) => void (answer.item.deleted_at = 5)],
];

test.each(UNATTESTED_REFUSALS)(
  "a refused push answered %s records nothing on the card, which stays pending over its base",
  async (name, change) => {
    let read = 0;
    let base = 0;
    await archivedOnBothUnpulled(
      `refused push: ${name}`,
      async (card) => {
        await until("the replica reads the refusal", () => read > 0);
        await furtherPulls(2);
        expect(closureOn(card)).toEqual({ sync_state: "clean", sync_dirty: 1, sync_remote: null, sync_base_rev: base });
        expect(replicaLog()).toContain(`push refused (409) for card ${card}`);
        expect(replicaLog(), "a refused answer parks no row").not.toContain(`card ${card} is flagged conflict`);
      },
      (card) => {
        base = closureOn(card).sync_base_rev;
        onPushAnswer(card, (answer) => {
          change(answer);
          read += 1;
        });
      }
    );
  },
  SLOW
);

test.each<[string, (answer: Answer) => void]>([
  ["stating it is missing", (answer) => void (answer.reason = "missing")],
  ["stating no reason", (answer) => void delete answer.reason],
  ["stating a content refusal", (answer) => void (answer.reason = "content")],
])(
  "a refused push the bound principal answers with a null row, %s, drops the merge base of the card",
  (name, state) =>
    archivedOnBothUnpulled(
      `refused push of a card gone: ${name}`,
      async (card) => {
        await until("the replica drops the base", () => closureOn(card).sync_base_rev === null);
        expect(closureOn(card)).toMatchObject({ sync_state: "clean", sync_dirty: 1, sync_remote: null });
      },
      (card) =>
        onPushAnswer(card, (answer) => {
          state(answer);
          answer.item = null;
        })
    ),
  SLOW
);

test.each<[string, (answer: Answer) => void]>([
  ["with the card row", () => {}],
  ["with a null row", (answer) => void (answer.item = null)],
])(
  "a 400 of the bound principal %s is a refused push, never a divergence",
  async (name, change) => {
    let read = 0;
    let base = 0;
    await archivedOnBothUnpulled(
      `push answered 400: ${name}`,
      async (card) => {
        await until("the replica reads the refusal", () => read > 0);
        await furtherPulls(2);
        expect(closureOn(card)).toEqual({ sync_state: "clean", sync_dirty: 1, sync_remote: null, sync_base_rev: base });
        expect(replicaLog()).toContain(`push refused (400) for card ${card}`);
      },
      (card) => {
        base = closureOn(card).sync_base_rev;
        onPushAnswer(
          card,
          (answer) => {
            change(answer);
            read += 1;
          },
          400
        );
      }
    );
  },
  SLOW
);

test.each<[string, (answer: Answer) => void]>([
  ["naming no broker", (answer) => void delete answer.broker_id],
  ["from another broker", (answer) => void (answer.broker_id = OTHER_BROKER)],
])(
  "an accepted push answered %s is not applied: the card stays pending over its base",
  async (name, change) => {
    const [card] = (await pulledCards(`accepted push: ${name}`)) as [string];
    let read = 0;
    try {
      rewrite = (answer) => {
        answer.items = answer.items.filter((item: Answer) => item.id !== card);
      };
      await furtherPulls(1);
      const base = closureOn(card).sync_base_rev;
      onPushAnswer(card, (answer) => {
        change(answer);
        read += 1;
      });
      sql(replica, "UPDATE roadmap_items SET title = 'edited here' WHERE id = ?", card);
      await until("the replica reads the answer", () => read > 0);
      await furtherPulls(2);
      expect(closureOn(card)).toEqual({ sync_state: "clean", sync_dirty: 1, sync_remote: null, sync_base_rev: base });
      expect(replicaLog()).toContain(`push of card ${card} answered 200 without naming the bound broker`);
    } finally {
      contentPush = null;
      rewrite = null;
      sql(replica, "UPDATE roadmap_items SET sync_state = 'clean', sync_remote = NULL, sync_dirty = 0 WHERE id = ?", card);
    }
  },
  SLOW
);

test(
  "a refused push of a closure is not adopted over a card edited in flight, nor over one locked on the principal",
  async () => {
    await archivedOnBothUnpulled(
      "pushed closure: edited in flight",
      async (card) => {
        await closuresJudgedHere(card);
        expect(closureOn(card).sync_state, "the edit made in flight is not lost").toBe("conflict");
      },
      (card) =>
        onPushAnswer(card, () => sql(replica, "UPDATE roadmap_items SET description = 'edited in flight' WHERE id = ?", card))
    );
    await archivedOnBothUnpulled(
      "pushed closure: locked on the principal",
      async (card) => {
        await closuresJudgedHere(card);
        expect(closureOn(card).sync_state, "a lock refusal is never taken for a closure").toBe("conflict");
      },
      (card) =>
        sql(
          upstream,
          `UPDATE roadmap_items SET locked = 1, locked_by = 'upstream-worker', locked_group = 'upstream-group',
             locked_at = datetime('now'), lock_parked_at = datetime('now'), lock_parked_by = 'upstream-worker' WHERE id = ?`,
          card
        )
    );
  },
  SLOW
);

test(
  "a content push meant for another broker is refused by the principal and leaves the card pending over its base",
  async () => {
    const refusals: Answer[] = [];
    const [card] = (await pulledCards("pushed to a principal it does not mean")) as [string];
    const base = closureOn(card).sync_base_rev;
    try {
      contentPush = async (request, forward) => {
        if (request.item.id !== card) return forward(request);
        const res = await forward({ ...request, expected_broker_id: OTHER_BROKER });
        refusals.push((await res.clone().json()) as Answer);
        return res;
      };
      sql(replica, "UPDATE roadmap_items SET status = 'done' WHERE id = ?", card);
      await until("the replica pushes the card", () => refusals.length > 0);
      await furtherPulls(2);

      expect(refusals[0]).toMatchObject({ code: "lot_broker_mismatch", broker_id: upstreamBrokerId });
      expect(closureOn(card)).toEqual({ sync_state: "clean", sync_dirty: 1, sync_remote: null, sync_base_rev: base });
      expect(rows(upstream, "SELECT status FROM roadmap_items WHERE id = ?", card)).not.toEqual([{ status: "done" }]);
    } finally {
      contentPush = null;
      sql(replica, "UPDATE roadmap_items SET sync_dirty = 0 WHERE id = ?", card);
    }
  },
  SLOW
);

test(
  "a lock taken on the principal does not stop a signed start on the flagged replica, which relays no release of it",
  async () => {
    forgetGestures();
    const world = await sendWorld(replica, "locked on the principal");
    const [remote] = world.cards as [string];
    sql(
      upstream,
      `UPDATE roadmap_items SET locked = 1, locked_by = 'principal-worker', locked_group = 'principal-group',
         locked_at = datetime('now'), lock_parked_at = datetime('now'), lock_parked_by = 'principal-worker',
         title = 'locked on the principal' WHERE id = ?`,
      remote
    );
    await until("the lock reaches the replica", () => lockOf(remote)?.lock_scope === "remote");
    const relayedBefore = relayed.length;

    const sent = await sendCards(replica, world, [remote], null);
    expect([sent.status, sent.body.delivery], JSON.stringify(sent.body)).toEqual([200, "sent"]);
    await replicaPasses(2);

    expect(
      relayed.slice(relayedBefore).filter((entry) => entry.path === "/roadmap/sync/lock" && entry.body.includes(remote)),
      "no release of the principal's lock leaves the replica"
    ).toEqual([]);
    expect(rows(upstream, "SELECT locked, locked_by FROM roadmap_items WHERE id = ?", remote)).toEqual([
      { locked: 1, locked_by: "principal-worker" },
    ]);
    expect((await closeOnReplica(world.lot, [remote])).error).toBeUndefined();
  },
  SLOW
);

test(
  "a card another worker locked on the flagged replica refuses the start of its lot as card-locked, and opens no execution",
  async () => {
    forgetGestures();
    const world = await sendWorld(replica, "locked here");
    const [card] = world.cards as [string];
    sql(
      replica,
      `UPDATE roadmap_items SET locked = 1, locked_by = 'local-worker', locked_group = 'local-group',
         locked_at = datetime('now'), lock_scope = 'local', lock_parked_at = datetime('now'),
         lock_parked_by = 'local-worker' WHERE id = ?`,
      card
    );
    try {
      const refused = await sendCards(replica, world, [card], null);
      expect([refused.body.delivery, refused.body.reason], JSON.stringify(refused.body)).toEqual(["not-sent", "card-locked"]);
      expect([executionsOf(replica, world.lot), sendsOf(replica, world.lot)]).toEqual([[], []]);
    } finally {
      sql(
        replica,
        `UPDATE roadmap_items SET locked = 0, locked_by = NULL, locked_group = NULL, locked_at = NULL, lock_scope = NULL,
           lock_parked_at = NULL, lock_parked_by = NULL WHERE id = ?`,
        card
      );
    }
  },
  SLOW
);

test(
  "a card already in conflict in a lot running here keeps its content, while its stored upstream row follows the upstream",
  async () => {
    forgetGestures();
    const world = await sendWorld(replica, "sent in conflict", "in conflict");
    const [first, second] = world.cards as [string, string];
    expect((await sendCards(replica, world, [first], null)).body.delivery).toBe("sent");
    const local = cardOn(replica, second)!.description;
    // An unreadable stored row, which no stale-conflict pass can resolve before the pull replaces it.
    sql(replica, "UPDATE roadmap_items SET sync_state = 'conflict', sync_remote = '{}' WHERE id = ?", second);
    const stored = () =>
      (JSON.parse(rows<{ sync_remote: string }>(replica, "SELECT sync_remote FROM roadmap_items WHERE id = ?", second)[0]!.sync_remote) as Answer)
        .description;
    try {
      await call("/roadmap/upsert", { project_key: PK, id: second, description: "first upstream", by: "offline-seeder" });
      await call("/roadmap/upsert", { project_key: PK, id: second, description: "second upstream", by: "offline-seeder" });
      await pulledPastNow();

      expect([cardOn(replica, second)!.description, stored()]).toEqual([local, "second upstream"]);
    } finally {
      sql(replica, "UPDATE roadmap_items SET sync_state = 'clean', sync_remote = NULL WHERE id = ?", second);
      expect((await closeOnReplica(world.lot, [first])).error).toBeUndefined();
    }
  },
  SLOW
);

test(
  "a lot running here holds its own project's cards alone, not those of another project's lot with the same id",
  async () => {
    const otherProject = "github.com/vocsap/replica-offline-other";
    const lot = randomUUID();
    sql(upstream, INSERT_LOT, otherProject, lot, null);
    const { item } = await call("/roadmap/upsert", { project_key: otherProject, title: "elsewhere", by: "offline-seeder" });
    const card = item.id as string;
    move(upstream, card, lot, 1);
    await until("the other project's card is placed", () => placed(card)?.lot_id === lot);
    sql(
      replica,
      `INSERT INTO roadmap_lot_executions (project_key, lot_id, epoch, state, operator_id, group_id, run_ref,
         controller_ref, controller_peer_id, started_at)
       VALUES (?, ?, 1, 'running', 'operator', 'group', 'run', 'controller', 'lead', datetime('now'))`,
      PK,
      lot
    );
    try {
      await call("/roadmap/upsert", { project_key: otherProject, id: card, description: "applied", by: "offline-seeder" });
      await pulledPastNow();
      expect(cardOn(replica, card)!.description).toBe("applied");
    } finally {
      sql(replica, "DELETE FROM roadmap_lot_executions WHERE project_key = ? AND lot_id = ?", PK, lot);
    }
  },
  SLOW
);

test(
  "a card conflict stays while the stored upstream row comes from another broker, until a whole reading of the bound one",
  async () => {
    forgetGestures();
    const [card] = (await pulledCards("contested content")) as [string];
    const upstreamLock = (locked: number) =>
      sql(
        upstream,
        `UPDATE roadmap_items SET locked = ?1, locked_by = CASE ?1 WHEN 1 THEN 'deck' END,
           locked_at = CASE ?1 WHEN 1 THEN datetime('now') END,
           lock_parked_at = CASE ?1 WHEN 1 THEN datetime('now') END,
           lock_parked_by = CASE ?1 WHEN 1 THEN 'deck' END WHERE id = ?2`,
        locked,
        card
      );
    const stored = () =>
      rows<{ sync_state: string; sync_base_rev: number; sync_remote: string | null }>(
        replica,
        "SELECT sync_state, sync_base_rev, sync_remote FROM roadmap_items WHERE id = ?",
        card
      )[0]!;
    const storedLock = () => (JSON.parse(stored().sync_remote ?? "null") as Answer | null)?.locked;
    try {
      upstreamLock(1);
      await until("the replica mirrors the lock", () => scopeOf(replica, card) === "remote");
      sql(replica, "UPDATE roadmap_items SET title = 'edited behind the upstream lock' WHERE id = ?", card);
      await until("the push is refused", () => stored().sync_state === "conflict");
      const base = stored().sync_base_rev;
      // A push the real upstream would refuse again must not hide a conflict resolved in the meantime.
      refusedPushes.add(card);

      rewrite = (answer) => {
        answer.broker_id = OTHER_BROKER;
        for (const item of answer.items as Answer[]) {
          if (item.id === card) Object.assign(item, { locked: false, locked_by: null, content_rev: base });
        }
      };
      await furtherPulls(1);
      // A rank move serves the card again without touching its content.
      move(upstream, card, "default", 9);
      await until("the foreign row is parked", () => storedLock() === false || stored().sync_state === "clean");
      await furtherPulls(2);
      expect(stored().sync_state).toBe("conflict");

      // The bound upstream is back, its reading from the first card not past its first page yet.
      const cappedPasses = () =>
        readFileSync(join(replica.env.CLAUDE_PEERS_LOG_DIR!, "broker.log"), "utf8").split("pull stopped at the page cap").length;
      const capped = cappedPasses();
      rewrite = endlessReading();
      // A second capped pull: the whole pass of the first one has run behind it.
      await until("two passes stop at the page cap", () => cappedPasses() >= capped + 2);
      expect([stored().sync_state, storedLock()]).toEqual(["conflict", false]);

      rewrite = null;
      await until("the bound row is stored again", () => storedLock() === true);
      expect(stored().sync_state).toBe("conflict");
      refusedPushes.clear();
      upstreamLock(0);
      await until("the bound upstream frees the card", () => stored().sync_state === "clean");
    } finally {
      rewrite = null;
      refusedPushes.clear();
      upstreamLock(0);
    }
  },
  SLOW
);

test(
  "the principal takes a version 3 mutation naming it, and refuses one naming another broker",
  async () => {
    const lot = randomUUID();
    const send = async (expected_broker_id: string) => {
      const res = await fetch(`${upstream.url}/roadmap/sync/queue-delta`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
        body: JSON.stringify({
          replica_id: "replica-seed-0001",
          project_key: PK,
          mutation_id: "named-mutation-0001",
          version: 3,
          lots: [{ lot_id: lot, base: { kind: "new" }, execution_refs: [] }],
          meta: [{ op: "create", lot_id: lot, name: "named", color: null, created_by: "deck", created_at: CLOSED_AT }],
          ops: [],
          expected_broker_id,
        }),
      });
      const answer = (await res.json()) as Answer;
      return [res.status, answer.code ?? answer.outcome, answer.broker_id];
    };

    expect(await send(OTHER_BROKER)).toEqual([409, "lot_broker_mismatch", upstreamBrokerId]);
    expect(holds(upstream, "roadmap_lots", "id", lot)).toBe(false);
    expect(await send(upstreamBrokerId)).toEqual([200, "applied", upstreamBrokerId]);
  },
  SLOW
);

// --- Sending lot entries and settling the answers ---

const QUEUE_DELTA = "/roadmap/sync/queue-delta";

const sentBodies = (mutationId: string): string[] =>
  relayed.filter((sent) => sent.path === QUEUE_DELTA && sent.body.includes(mutationId)).map((sent) => sent.body);
const blockedEntries = () =>
  rows<{ mutation_id: string; blocked: string | null }>(
    replica,
    "SELECT * FROM roadmap_queue_outbox ORDER BY seq"
  ).map((row) => [row.mutation_id, row.blocked ?? null]);
const left = (mutationId: string): boolean => !journal().some((entry) => entry.mutation_id === mutationId);
const drained = () => until("the journal empties", () => journal().length === 0);
const conflictOf = (lotId: string): string | null =>
  rows<{ conflict_id: string | null }>(replica, "SELECT conflict_id FROM roadmap_lot_sync_state WHERE lot_id = ?", lotId)[0]!
    .conflict_id;
const syncStatus = (broker: TestBroker = replica): Promise<Answer> => post(broker, "/roadmap/sync/status", {});
const upstreamMembers = (lotId: string) =>
  rows<{ id: string; queue: number | null }>(upstream, "SELECT id, queue FROM roadmap_items WHERE lot_id = ? ORDER BY id", lotId);
const sortedIds = (...ids: string[]) => [...ids].sort();

/** A lot of the upstream the replica holds a base of, with these cards in it. */
async function adoptedLot(...titles: string[]): Promise<{ lot: string; cards: string[] }> {
  const lot = upstreamLot();
  const cards: string[] = [];
  for (const title of titles) cards.push(await upstreamMember(title, lot, null));
  await caughtUp(lot);
  await until("the lot arrives whole", () => cards.every((id) => placed(id)?.lot_id === lot));
  await until("its base lists its cards", () => stateOf(lot)!.base!.snapshot.members.length === cards.length);
  return { lot, cards };
}

test(
  "a lot entry leaves once, and its acknowledgement leaves the lot clean at the upstream's revision",
  async () => {
    forgetGestures();
    const [first, second] = (await pulledCards("sent first", "sent second")) as [string, string];
    const lot = await createLot("sent lot");
    await gesture("move", { ids: [first, second], from: null, to: lot });
    await order(lot, [[second], [first]]);
    const [entry] = journal();

    sendLots();
    await drained();
    await caughtUp(lot);

    expect(upstreamMembers(lot)).toEqual(
      [{ id: first, queue: 2 }, { id: second, queue: 1 }].sort((a, b) => (a.id < b.id ? -1 : 1))
    );
    expect([proposalOf(lot), conflictOf(lot), stateOf(lot)!.base]).toEqual([
      null,
      null,
      {
        kind: "known",
        upstream_rev: upstreamRev(lot),
        snapshot: expect.objectContaining({
          name: "sent lot",
          created_by: "deck",
          members: sortedIds(first, second),
          waves: [[second], [first]],
        }),
      },
    ]);
    expect(places(first, second)).toEqual([
      [lot, 2],
      [lot, 1],
    ]);
    const bodies = sentBodies(entry!.mutation_id).map((body) => JSON.parse(body) as Answer);
    expect(bodies.map((body) => [body.version, body.expected_broker_id])).toEqual([[3, upstreamBrokerId]]);
  },
  SLOW
);

test(
  "a merged answer brings the upstream's change into the rows, and a gesture made while the entry travelled is rebased on it",
  async () => {
    forgetGestures();
    const { lot, cards } = await adoptedLot("carried", "removed upstream");
    const [carried, removed] = cards as [string, string];
    const [added] = (await pulledCards("added while travelling")) as [string];
    await gesture("rename", { lot_id: lot, name: "renamed here" });
    sql(upstream, "UPDATE roadmap_lots SET color = 3 WHERE id = ?", lot);
    const elsewhere = (await adoptedLot()).lot;
    move(upstream, removed, elsewhere, 2);
    move(upstream, carried, lot, 1);
    const first = journal()[0]!.mutation_id;
    beforeQueueDelta = async () => {
      beforeQueueDelta = null;
      await gesture("move", { ids: [added], from: null, to: lot });
      holdLots();
    };

    sendLots();
    await until("the first entry is acknowledged", () => left(first));

    const answered = { name: "renamed here", color: 3 };
    expect(journal().map((entry) => [entry.sent_at, entry.bases[0]!.base])).toEqual([
      [
        null,
        {
          kind: "known",
          upstream_rev: upstreamRev(lot),
          snapshot: expect.objectContaining({ ...answered, members: [carried] }),
        },
      ],
    ]);
    expect(proposalOf(lot)).toMatchObject({ ...answered, members: sortedIds(carried, added), waves: [[carried]] });
    expect(stateOf(lot)!.base!.snapshot).toMatchObject({ ...answered, members: [carried], waves: [[carried]] });
    // The lot is still held, so these rows come from the answer alone.
    expect([lotRow(replica, lot), places(carried, added)]).toEqual([
      { ...answered, closed_at: null },
      [
        [lot, 1],
        [lot, null],
      ],
    ]);
    expect(placed(removed)?.lot_id).not.toBe(lot);
    await until("the pull started over gives the departed card its upstream lot", () =>
      Bun.deepEquals(places(removed), [[elsewhere, 2]])
    );

    sendLots();
    await drained();
    expect(upstreamMembers(lot).map((card) => card.id)).toEqual(sortedIds(carried, added));
    await caughtUp(lot);
    expect([proposalOf(lot), stateOf(lot)!.base!.snapshot.members]).toEqual([null, sortedIds(carried, added)]);
  },
  SLOW
);

test(
  "an answer lost on the way back is asked again with the same bytes, and applied once",
  async () => {
    forgetGestures();
    const lot = await createLot("answer lost");
    const { mutation_id } = journal()[0]!;
    lostAnswers = 1;

    sendLots();
    await drained();

    const bodies = sentBodies(mutation_id);
    expect([bodies.length, bodies[1]]).toEqual([2, bodies[0]]);
    expect(rows(upstream, "SELECT COUNT(*) AS n FROM roadmap_queue_receipts WHERE mutation_id = ?", mutation_id)).toEqual([
      { n: 1 },
    ]);
    expect(proposalOf(lot)).toBeNull();
  },
  SLOW
);

test(
  "a conflict answer keeps the proposal and marks the lot, whose later gestures are sent into that conflict",
  async () => {
    forgetGestures();
    const { lot } = await adoptedLot();
    const [late] = (await pulledCards("moved into a conflicted lot")) as [string];
    const [leaving, ranked] = [await upstreamCard("leaves the queue"), await upstreamCard("ranked beside it")];
    await call("/roadmap/upsert", { project_key: PK, id: leaving, queue: 3, by: "offline-seeder" });
    await until("both cards arrive", () => placed(leaving)?.queue === 3 && replicaHasCard(ranked));
    await gesture("move", { ids: [leaving], from: "default", to: lot });
    sql(upstream, "UPDATE roadmap_lots SET name = 'theirs' WHERE id = ?", lot);
    await gesture("rename", { lot_id: lot, name: "ours" });
    // Ranked upstream while the default queue waits here: the pull sets the rank aside.
    await call("/roadmap/upsert", { project_key: PK, id: ranked, queue: 8, by: "offline-seeder" });
    await furtherPulls(2);
    expect(placed(ranked)?.queue).toBeNull();

    sendLots();
    await drained();
    await until("the rank set aside arrives", () => placed(ranked)?.queue === 8);

    const [conflict] = rows<{ conflict_id: string }>(
      upstream,
      "SELECT conflict_id FROM roadmap_sync_conflict_lots WHERE lot_id = ?",
      lot
    );
    expect([conflictOf(lot), proposalOf(lot)?.name, lotRow(replica, lot)?.name, lotRow(upstream, lot)?.name]).toEqual([
      conflict!.conflict_id,
      "ours",
      "ours",
      "theirs",
    ]);

    await gesture("move", { ids: [late], from: null, to: lot });
    await drained();

    const [branches] = rows<{ branches: string }>(
      upstream,
      "SELECT branches FROM roadmap_sync_conflicts WHERE conflict_id = ?",
      conflict!.conflict_id
    );
    expect((JSON.parse(branches!.branches) as unknown[]).length).toBe(2);
    expect([conflictOf(lot), proposalOf(lot)?.name, proposalOf(lot)?.members, places(late, leaving)]).toEqual([
      conflict!.conflict_id,
      "ours",
      sortedIds(late, leaving),
      [
        [lot, null],
        [lot, null],
      ],
    ]);
    expect((await syncStatus()).lot_offline.conflicts).toContainEqual({
      project_key: PK,
      lot_id: lot,
      conflict_id: conflict!.conflict_id,
    });
  },
  SLOW
);

test(
  "a refused directive blocks its chain without restoring anything, and no independent entry waits or is drawn behind it",
  async () => {
    forgetGestures();
    const [turned, kept, crossing] = (await pulledCards(
      "becomes a directive",
      "moved beside the directive",
      "crosses to the blocked lot"
    )) as [string, string, string];
    const stuck = (await adoptedLot()).lot;
    const free = (await adoptedLot()).lot;
    await gesture("move", { ids: [turned, kept], from: null, to: stuck });
    sql(upstream, "UPDATE roadmap_items SET kind = 'directive', directive = 'clear' WHERE id = ?", turned);
    const refused = journal()[0]!.mutation_id;

    sendLots();
    await until("the entry is blocked", () => blockedEntries()[0]?.[1] != null);
    await gesture("rename", { lot_id: free, name: "free goes on" });
    await until("the independent lot reaches the upstream", () => lotRow(upstream, free)?.name === "free goes on");
    await furtherPulls(3);

    expect(blockedEntries()).toEqual([[refused, "lot_directive"]]);
    expect(sentBodies(refused).length).toBe(1);
    // The pull takes the card turned directive out of the lot; the refusal restores no other.
    expect([proposalOf(stuck)?.members, places(turned, kept), upstreamMembers(stuck)]).toEqual([
      sortedIds(turned, kept),
      [
        [null, null],
        [stuck, null],
      ],
      [],
    ]);
    const status = await syncStatus();
    expect([status.lot_offline.sharing, status.lot_offline.blocked]).toEqual([
      "supported",
      [{ project_key: PK, mutation_id: refused, lot_ids: [stuck], code: "lot_directive" }],
    ]);
    expect(status.queue_outbox.last_failure).toContain("lot_directive");
    expect(JSON.stringify(status)).not.toContain("cannot join a named lot");

    holdLots();
    await gesture("move", { ids: [crossing], from: null, to: free });
    const waiting = journal()[1]!.mutation_id;
    await gesture("move", { ids: [crossing], from: free, to: stuck });
    expect(journal().map((entry) => entry.lots)).toEqual([[stuck], [free], sortedIds(free, stuck)]);

    sendLots();
    await until("the independent entry leaves", () => left(waiting));
    await furtherPulls(2);
    expect([journal().map((entry) => entry.lots), upstreamMembers(free).map((card) => card.id)]).toEqual([
      [[stuck], sortedIds(free, stuck)],
      [crossing],
    ]);

    // A card the blocked entry covers still gets its closure pushed.
    sql(replica, "UPDATE roadmap_items SET status = 'done' WHERE id = ?", kept);
    await until("the closure reaches the upstream", () =>
      holds(upstream, "roadmap_items", "status = 'done' AND id", kept)
    );
  },
  SLOW
);

const OTHER_TEXT = "text only the upstream knows";

// Every row gives all five values: a missing one would be filled with the runner's `done`.
test.each<[string, number, Answer, string | null, boolean]>([
  ["a conflict past its lots", 400, { code: "lot_conflict_too_wide" }, "lot_conflict_too_wide", true],
  ["a malformed delta", 400, { code: "lot_delta_invalid" }, "lot_delta_invalid", true],
  ["an unknown card", 404, { code: "lot_unknown_card" }, "lot_unknown_card", true],
  ["a mutation id used for another payload", 409, { reason: "mutation_reused" }, "mutation_reused", true],
  ["a body past its bound, refused unread", 413, { code: "lot_delta_too_large" }, "lot_delta_too_large", false],
  ["a full conflict", 409, { code: "lot_conflict_full" }, null, true],
  ["a refusal without a code", 400, {}, null, true],
  ["an outage", 503, {}, null, true],
  ["a receipt of an unknown outcome", 200, { outcome: "elsewhere" }, "receipt_unreadable", true],
  ["a receipt listing no lot", 200, { outcome: "applied", lots: [], items: [] }, "receipt_unreadable", true],
  ["a receipt of another mutation", 200, { outcome: "applied", mutation_id: "another" }, null, true],
  ["an unreadable receipt naming no broker", 200, { outcome: "elsewhere" }, null, false],
])(
  "%s keeps the gesture and its proposal, blocked or sent again unchanged",
  async (_, status, body, code, named) => {
    forgetGestures();
    const lot = await createLot("refused lot");
    const { mutation_id } = journal()[0]!;
    try {
      queueDeltaAnswer = () =>
        Response.json(
          { error: OTHER_TEXT, mutation_id, ...body, ...(named ? { broker_id: upstreamBrokerId } : {}) },
          { status }
        );

      sendLots();
      await until("the answer is dealt with", () => blockedEntries()[0]?.[1] != null || sentBodies(mutation_id).length >= 3);
      await furtherPulls(2);

      const bodies = sentBodies(mutation_id);
      expect([blockedEntries(), proposalOf(lot)?.name, lotRow(replica, lot)?.name, conflictOf(lot)]).toEqual([
        [[mutation_id, code]],
        "refused lot",
        "refused lot",
        null,
      ]);
      expect(code === null ? bodies.length > 1 : bodies.length === 1).toBe(true);
      expect(new Set(bodies).size).toBe(1);
      expect(JSON.stringify(await syncStatus())).not.toContain(OTHER_TEXT);
    } finally {
      queueDeltaAnswer = null;
      forgetGestures();
    }
  },
  SLOW
);

test(
  "an entry past a byte bound is blocked unsent, whichever version wrote it",
  async () => {
    forgetGestures();
    const long = "€".repeat(120);
    const cardId = (n: number) => `c${String(n).padStart(63, "0")}`;
    const bases = Array.from({ length: 500 }, (_, lot) => {
      const members = Array.from({ length: 10 }, (_, card) => cardId(lot * 10 + card));
      const snapshot = {
        name: long,
        color: null,
        closed_at: null,
        created_by: "deck",
        created_at: CLOSED_AT,
        members,
        waves: [members],
        execution_refs: [],
      };
      return { lot_id: `wide-${lot}`, base: { kind: "known", upstream_rev: 1, snapshot }, execution_refs: [] };
    });
    const meta = bases.map(({ lot_id }) => ({ op: "rename", lot_id, name: long }));
    const parsed = parseAutonomousDelta(bases, meta, []);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(Buffer.byteLength(canonicalAutonomousDelta(PK, parsed.delta), "utf8")).toBeGreaterThan(1_048_576);
    expect(Buffer.byteLength(JSON.stringify({ lots: bases, meta }), "utf8")).toBeLessThan(2_097_152);
    const [wide, huge] = [randomUUID(), randomUUID()];
    try {
      sql(
        replica,
        `INSERT INTO roadmap_queue_outbox (project_key, mutation_id, version, lots, bases, meta, ops)
       VALUES (?, ?, 3, ?, ?, ?, '[]')`,
        PK,
        wide,
        JSON.stringify(bases.map((lot) => lot.lot_id)),
        JSON.stringify(bases),
        JSON.stringify(meta)
      );
      sql(
        replica,
        "INSERT INTO roadmap_queue_outbox (project_key, mutation_id, ops) VALUES (?, ?, ?)",
        PK,
        huge,
        JSON.stringify([{ op: "remove", ids: Array.from({ length: 33_000 }, (_, n) => cardId(n)) }])
      );

      sendLots();
      await until("both entries are blocked", () => blockedEntries().every(([, code]) => code !== null));

      expect(blockedEntries()).toEqual([
        [wide, "lot_delta_too_large"],
        [huge, "lot_delta_too_large"],
      ]);
      expect([sentBodies(wide), sentBodies(huge)]).toEqual([[], []]);
      const [later] = (await pulledCards("ranked behind a blocked default entry")) as [string];
      await post(replica, "/roadmap/upsert", { project_key: PK, id: later, queue: 1, by: "offline-seeder" });
      expect(journal().map((entry) => [entry.version, entry.ops.length])).toEqual([
        [3, 0],
        [1, 1],
        [1, 1],
      ]);
    } finally {
      forgetGestures();
    }
  },
  SLOW
);

test(
  "a lot entry waits for an upstream that announces offline lots, bound or never bound, and says sharing is unsupported",
  async () => {
    try {
      for (const unbind of [false, true]) {
        forgetGestures();
        rewrite = withoutOfflineLots;
        await furtherPulls(1);
        if (unbind) sql(replica, "DELETE FROM roadmap_sync_meta WHERE key = 'lot_upstream_broker_id'");
        await furtherPulls(2);
        const lot = await createLot("waits for the capability");
        const { mutation_id } = journal()[0]!;

        sendLots();
        await furtherPulls(3);

        expect([unbind, sentBodies(mutation_id), journal()[0]!.sent_at, blockedEntries()]).toEqual([
          unbind,
          [],
          null,
          [[mutation_id, null]],
        ]);
        expect((await syncStatus()).lot_offline.sharing).toBe("unsupported");
        rewrite = null;
        await drained();
        expect([proposalOf(lot), (await syncStatus()).lot_offline.sharing]).toEqual([null, "supported"]);
      }
    } finally {
      rewrite = null;
    }
  },
  SLOW
);

test(
  "a lot entry leaves while the queue revisions are in doubt, and the default entry behind it follows a whole pull",
  async () => {
    forgetGestures();
    const leaving = await upstreamCard("leaves the default queue");
    await call("/roadmap/upsert", { project_key: PK, id: leaving, queue: 4, by: "offline-seeder" });
    const [ranked] = (await pulledCards("ranked behind a lot entry")) as [string];
    await until("the queued card arrives", () => placed(leaving)?.queue === 4);
    await gesture("move", { ids: [leaving], from: "default", to: null });
    await post(replica, "/roadmap/upsert", { project_key: PK, id: ranked, queue: 2, by: "offline-seeder" });
    const [lots, behind] = journal();
    expect([lots!.version, behind!.version]).toEqual([3, 1]);
    rewrite = endlessReading();
    await furtherPulls(1);

    sendLots();
    await until("the lot entry leaves", () => left(lots!.mutation_id));
    await furtherPulls(2);
    expect(journal().map((entry) => [entry.version, entry.sent_at])).toEqual([[1, null]]);

    rewrite = null;
    await drained();
    expect(rows(upstream, "SELECT queue IS NULL AS unranked FROM roadmap_items WHERE id = ?", ranked)).toEqual([
      { unranked: 0 },
    ]);
  },
  SLOW
);

test(
  "a later entry on the default queue is rewritten at the revision the answer gives",
  async () => {
    forgetGestures();
    const cards = [await upstreamCard("leaves first"), await upstreamCard("leaves second")] as const;
    for (const [index, id] of cards.entries()) {
      await call("/roadmap/upsert", { project_key: PK, id, queue: index + 1, by: "offline-seeder" });
    }
    await until("both cards arrive queued", () => cards.every((id) => placed(id)?.queue !== null && replicaHasCard(id)));
    await until("their revision is adopted", () => adoptedDefaultRev() === upstreamDefaultRev());
    await gesture("move", { ids: [cards[0]], from: "default", to: null });
    const first = journal()[0]!.mutation_id;
    beforeQueueDelta = async () => {
      beforeQueueDelta = null;
      await gesture("move", { ids: [cards[1]], from: "default", to: null });
      holdLots();
    };

    sendLots();
    await until("the first entry is acknowledged", () => left(first));

    const [receipt] = rows<{ response: string }>(
      upstream,
      "SELECT response FROM roadmap_queue_receipts WHERE mutation_id = ?",
      first
    );
    const answered = (JSON.parse(receipt!.response) as Answer).response.default_queue_rev as number;
    expect(journal().map((entry) => entry.rev)).toEqual([answered]);
    sendLots();
    await drained();
    expect(cards.map((id) => rows(upstream, "SELECT queue FROM roadmap_items WHERE id = ?", id))).toEqual([
      [{ queue: null }],
      [{ queue: null }],
    ]);
  },
  SLOW
);

test(
  "a blocked entry that never left takes no later gesture",
  async () => {
    forgetGestures();
    const { lot } = await adoptedLot();
    await gesture("rename", { lot_id: lot, name: "held back" });
    try {
      sql(replica, "UPDATE roadmap_queue_outbox SET blocked = 'lot_delta_too_large'");

      await gesture("rename", { lot_id: lot, name: "written behind it" });

      expect(journal().map((entry) => entry.meta.map((change) => change.name))).toEqual([
        ["held back"],
        ["written behind it"],
      ]);
    } finally {
      forgetGestures();
    }
  },
  SLOW
);

test(
  "a pending proposal written back to the rows lets no directive into its lot",
  async () => {
    forgetGestures();
    const { lot } = await adoptedLot();
    const [turned] = (await pulledCards("turns directive while proposed")) as [string];
    await gesture("rename", { lot_id: lot, name: "renamed before the directive" });
    const first = journal()[0]!.mutation_id;
    try {
      beforeQueueDelta = async () => {
        beforeQueueDelta = null;
        await gesture("move", { ids: [turned], from: null, to: lot });
        holdLots();
        // As the pull leaves a card the upstream turned into a directive.
        sql(
          replica,
          "UPDATE roadmap_items SET kind = 'directive', directive = 'clear', lot_id = NULL WHERE id = ?",
          turned
        );
      };

      sendLots();
      await until("the first entry is acknowledged", () => left(first));

      expect([proposalOf(lot)?.members, places(turned)]).toEqual([[turned], [[null, null]]]);
    } finally {
      forgetGestures();
      beforeQueueDelta = null;
    }
  },
  SLOW
);

test(
  "a replay the answer makes impossible blocks that entry, and keeps every gesture",
  async () => {
    forgetGestures();
    const { lot, cards } = await adoptedLot("taken away upstream", "stays");
    const [taken, stays] = cards as [string, string];
    await gesture("rename", { lot_id: lot, name: "renamed before the replay" });
    try {
      move(upstream, taken, null, null);
      const first = journal()[0]!.mutation_id;
      beforeQueueDelta = async () => {
        beforeQueueDelta = null;
        await order(lot, [[taken]]);
      };

      sendLots();
      await until("the later entry is blocked", () => left(first) && blockedEntries()[0]?.[1] != null);
      await furtherPulls(2);

      const [later] = journal();
      expect([blockedEntries(), later!.ops, sentBodies(later!.mutation_id)]).toEqual([
        [[later!.mutation_id, "replay_failed"]],
        [expect.objectContaining({ op: "place", ids: [taken], lot_id: lot })],
        [],
      ]);
      expect([proposalOf(lot)?.members, proposalOf(lot)?.waves, places(taken, stays)]).toEqual([
        sortedIds(taken, stays),
        [[taken]],
        [
          [lot, 1],
          [lot, null],
        ],
      ]);
      expect(stateOf(lot)!.base!.snapshot.members).toEqual([stays]);
    } finally {
      forgetGestures();
      beforeQueueDelta = null;
    }
  },
  SLOW
);

test(
  "a default or version 2 mutation moves no card of a held lot, acknowledged or refused",
  async () => {
    forgetGestures();
    const [acked, refused] = (await pulledCards("acked into a held lot", "refused out of a held lot")) as [string, string];
    const { lot } = await adoptedLot();
    const hold = (card: string) => {
      move(replica, card, lot, 1);
      sql(replica, "UPDATE roadmap_lot_sync_state SET conflict_id = 'conflict-held' WHERE lot_id = ?", lot);
    };
    queueDeltaAnswer = () => Response.json({ error: "later" }, { status: 503 });
    await post(replica, "/roadmap/upsert", { project_key: PK, id: acked, queue: 1, by: "offline-seeder" });
    await until("the default entry is sent", () => journal()[0]?.sent_at != null);
    hold(acked);
    queueDeltaAnswer = null;
    await drained();
    await furtherPulls(2);
    expect(places(acked)).toEqual([[lot, 1]]);

    queueDeltaAnswer = () =>
      Response.json({ error: "conflict", reason: "queue_rev", broker_id: upstreamBrokerId }, { status: 409 });
    hold(refused);
    sql(
      replica,
      `INSERT INTO roadmap_queue_outbox (project_key, mutation_id, version, lots, expected_lot_revs, ops, withheld, sent_at)
       VALUES (?, ?, 2, '["default"]', '{"default":0}', ?, ?, datetime('now'))`,
      PK,
      randomUUID(),
      JSON.stringify([{ op: "place", ids: [refused], at: "end", lot_id: "default" }]),
      JSON.stringify({ [refused]: { lot: "default", queue: 6 } })
    );
    await drained();
    expect(places(refused)).toEqual([[lot, 1]]);
    queueDeltaAnswer = null;
  },
  SLOW
);

// --- Closing cards while lot entries wait ---

/** A lot of the upstream the replica holds a base of, each card in a wave of its own. */
async function rankedLot(...titles: string[]): Promise<{ lot: string; cards: string[] }> {
  const lot = upstreamLot();
  const cards: string[] = [];
  for (const [index, title] of titles.entries()) cards.push(await upstreamMember(title, lot, index + 1));
  await caughtUp(lot);
  await until("the lot arrives ranked", () => cards.every((id, index) => placed(id)?.queue === index + 1));
  await until("its base lists its waves", () => stateOf(lot)!.base!.snapshot.waves.length === cards.length);
  return { lot, cards };
}

/** Runs `act` with the replica cut off, from the moment no pass of its own is still on its way. */
async function whileCutOff(act: () => Promise<unknown>): Promise<void> {
  const seen = requestsCutOff;
  cutOff = true;
  try {
    await until("two passes meet the outage", () => requestsCutOff >= seen + 2);
    await act();
  } finally {
    cutOff = false;
  }
}

const finish = (cardId: string) =>
  post(replica, "/roadmap/upsert", { project_key: PK, id: cardId, status: "done", by: "offline-seeder" });
const upstreamCards = (...cardIds: string[]) =>
  cardIds.map(
    (id) => rows(upstream, "SELECT status, lot_id, queue FROM roadmap_items WHERE id = ?", id)[0]
  );
const closedUpstream = (cardId: string) => holds(upstream, "roadmap_items", "status = 'done' AND id", cardId);

test(
  "a card finished and its lot reordered while cut off reach the upstream without a conflict",
  async () => {
    forgetGestures();
    sendLots();
    const { lot, cards } = await rankedLot("finished away", "kept second", "kept third");
    const [done, second, third] = cards as [string, string, string];

    await whileCutOff(async () => {
      await finish(done);
      await order(lot, [[third], [second]]);
    });
    await drained();
    await until("the closure reaches the upstream", () => closedUpstream(done));

    expect([conflictOf(lot), upstreamCards(done, third, second)]).toEqual([
      null,
      [
        { status: "done", lot_id: lot, queue: null },
        { status: "idea", lot_id: lot, queue: 1 },
        { status: "idea", lot_id: lot, queue: 2 },
      ],
    ]);
  },
  SLOW
);

const syncStateOf = (cardId: string) =>
  rows<{ sync_state: string }>(replica, "SELECT sync_state FROM roadmap_items WHERE id = ?", cardId)[0]?.sync_state;

test(
  "a card finished over a lot the principal reordered meanwhile comes back as a card conflict, and a local resolve sends it over the new order",
  async () => {
    forgetGestures();
    sendLots();
    const { lot, cards } = await rankedLot("finished over an old order", "moved up meanwhile");
    const [done, other] = cards as [string, string];
    try {
      refusedPushes.add(done);
      await finish(done);
      await until("the first push is held back", () => contentPushed.some(([id]) => id === done));
      move(upstream, other, lot, 1);
      await caughtUp(lot);
      refusedPushes.delete(done);
      await until("the card conflict comes back", () => syncStateOf(done) === "conflict");
      expect(closedUpstream(done), "the base adopted since the gesture is not the one sent").toBe(false);

      await post(replica, "/roadmap/sync/resolve", deckAuthored({ id: done, choice: "local" }, "/roadmap/sync/resolve"));
      await until("the closure leaves over the order it now knows", () => closedUpstream(done));
    } finally {
      refusedPushes.delete(done);
    }
  },
  SLOW
);

test(
  "a card the lock sweep last wrote upstream still comes back as a card conflict when its lot moved under its change",
  async () => {
    forgetGestures();
    sendLots();
    const { lot, cards } = await rankedLot("swept then finished", "moved up past it");
    const [done, other] = cards as [string, string];
    // What the sweep writes on a card whose holder went quiet, written without a lock for the sweep to find.
    sql(upstream, "UPDATE roadmap_items SET status = 'planned', updated_by = 'lock-sweep' WHERE id = ?", done);
    await until("the swept card is pulled clean", () =>
      rows<{ status: string; sync_dirty: number }>(replica, "SELECT status, sync_dirty FROM roadmap_items WHERE id = ?", done)[0]
        ?.status === "planned"
    );
    try {
      refusedPushes.add(done);
      await finish(done);
      await until("the first push is held back", () => contentPushed.some(([id]) => id === done));
      move(upstream, other, lot, 1);
      await caughtUp(lot);
      refusedPushes.delete(done);
      await until("the card conflict comes back", () => syncStateOf(done) === "conflict");
      expect(closedUpstream(done)).toBe(false);
    } finally {
      refusedPushes.delete(done);
      sql(replica, "UPDATE roadmap_items SET sync_state = 'clean', sync_remote = NULL, sync_dirty = 0 WHERE id = ?", done);
    }
  },
  SLOW
);

test(
  "a second change of work on a pending card keeps the base its first change froze, whatever the pull adopted since",
  async () => {
    forgetGestures();
    sendLots();
    const { lot, cards } = await rankedLot("finished, then changed again", "moved up meanwhile, again");
    const [done, other] = cards as [string, string];
    try {
      refusedPushes.add(done);
      await finish(done);
      await until("the first push is held back", () => contentPushed.some(([id]) => id === done));
      move(upstream, other, lot, 1);
      await caughtUp(lot);
      await post(replica, "/roadmap/upsert", { project_key: PK, id: done, kind: "bug", by: "offline-seeder" });
      refusedPushes.delete(done);
      await until("the card conflict comes back", () => syncStateOf(done) === "conflict");
      expect(closedUpstream(done)).toBe(false);
    } finally {
      refusedPushes.delete(done);
      sql(replica, "UPDATE roadmap_items SET sync_state = 'clean', sync_remote = NULL, sync_dirty = 0 WHERE id = ?", done);
    }
  },
  SLOW
);

test(
  "two cards of one lot finished away both reach the principal, the second over the order the first left",
  async () => {
    forgetGestures();
    sendLots();
    const { cards } = await rankedLot("finished first", "finished second", "left open");
    const [first, second] = cards as [string, string];

    await whileCutOff(async () => {
      await finish(first);
      await finish(second);
    });
    await until("both closures reach the principal", () => closedUpstream(first) && closedUpstream(second));
    expect([syncStateOf(first), syncStateOf(second)]).toEqual(["clean", "clean"]);
  },
  SLOW
);

test(
  "a card clean again keeps no base of an earlier change: its next one freezes the lot as it stands",
  async () => {
    forgetGestures();
    sendLots();
    const { lot, cards } = await rankedLot("finished over a fresh base", "beside it");
    const [done] = cards as [string, string];
    sql(
      replica,
      "INSERT INTO roadmap_card_lot_bases (card_id, project_key, lot_id, base) VALUES (?, ?, ?, ?)",
      done,
      PK,
      lot,
      JSON.stringify({ kind: "new" })
    );

    await finish(done);
    await until("the closure reaches the principal", () => closedUpstream(done));
    await until(
      "the clean card keeps no frozen lot base",
      () => rows(replica, "SELECT 1 FROM roadmap_card_lot_bases WHERE card_id = ?", done).length === 0
    );
  },
  SLOW
);

test(
  "while lot entries are unsent, the closures they depend on wait for them and every other one leaves",
  async () => {
    forgetGestures();
    sendLots();
    const ranked = await rankedLot("moved behind", "moved up", "left where it was");
    const [first, second, untouched] = ranked.cards as [string, string, string];
    const [newlyRanked, newlyKept, shut, apart] = (await pulledCards(
      "ranked in a new lot",
      "kept in it",
      "closed with its lot",
      "in no lot"
    )) as [string, string, string, string];

    let made = "";
    let closing = "";
    await whileCutOff(async () => {
      holdLots();
      await order(ranked.lot, [[second], [first], [untouched]]);
      await finish(untouched);
      made = await createLot("made while cut off");
      await gesture("move", { ids: [newlyRanked, newlyKept], from: null, to: made });
      await order(made, [[newlyRanked], [newlyKept]]);
      await finish(newlyRanked);
      closing = await createLot("made and closed while cut off");
      await gesture("move", { ids: [shut], from: null, to: closing });
      await finish(shut);
      await gesture("close", { lot_id: closing });
      await finish(apart);
    });
    await until("the free closures leave", () => closedUpstream(shut) && closedUpstream(apart));
    await furtherPulls(3);
    // No operation of the reorder refers to the card it left in place: its base alone ties it to the entry.
    expect(JSON.stringify(journal()[0]!.ops)).not.toContain(untouched);
    expect([closedUpstream(untouched), closedUpstream(newlyRanked), journal().length]).toEqual([false, false, 3]);

    sendLots();
    await drained();
    await until("the held closures leave", () => closedUpstream(untouched) && closedUpstream(newlyRanked));

    expect([ranked.lot, made, closing].map(conflictOf)).toEqual([null, null, null]);
    expect(upstreamCards(untouched, second, newlyRanked, newlyKept)).toEqual([
      { status: "done", lot_id: ranked.lot, queue: null },
      { status: "idea", lot_id: ranked.lot, queue: 1 },
      { status: "done", lot_id: made, queue: null },
      { status: "idea", lot_id: made, queue: 2 },
    ]);
    expect(rows(upstream, "SELECT closed_at IS NOT NULL AS closed FROM roadmap_lots WHERE id = ?", closing)).toEqual([
      { closed: 1 },
    ]);
  },
  SLOW
);

/** What the principal answers to a queue mutation, in its name. */
const answering = (status: number, body: Answer) => (request: Answer) =>
  Response.json({ mutation_id: request.mutation_id, broker_id: upstreamBrokerId, ...body }, { status });

test.each<[string, ((request: Answer) => Response) | null, number]>([
  ["acknowledged", null, 0],
  ["taken into a conflict", answering(200, { outcome: "conflict", conflict_id: "conflict-taken", lots: [], items: [] }), 0],
  ["refused by a full conflict, and kept", answering(409, { code: "lot_conflict_full" }), 1],
  ["blocked", answering(400, { code: "lot_delta_invalid" }), 1],
])(
  "a closure behind a sent lot entry waits until the entry is %s",
  async (_, answer, entriesLeft) => {
    forgetGestures();
    sendLots();
    const { lot, cards } = await rankedLot("closed behind", "ordered behind");
    const [done, other] = cards as [string, string];
    try {
      queueDeltaAnswer = answering(503, {});

      await whileCutOff(async () => {
        await finish(done);
        await order(lot, [[other]]);
        await gesture("rename", { lot_id: lot, name: "renamed behind" });
      });
      await until("the entry is sent", () => journal()[0]?.sent_at != null);
      await furtherPulls(3);
      expect([closedUpstream(done), journal().length]).toEqual([false, 1]);

      queueDeltaAnswer = answer;
      await until("the closure leaves", () => closedUpstream(done));

      expect(journal().length).toBe(entriesLeft);
    } finally {
      queueDeltaAnswer = null;
      forgetGestures();
    }
  },
  SLOW
);

test(
  "a lot entry waiting behind a blocked one holds no closure back",
  async () => {
    forgetGestures();
    sendLots();
    const { lot, cards } = await rankedLot("behind the block", "beside it");
    const [done, other] = cards as [string, string];

    try {
      await whileCutOff(async () => {
        holdLots();
        await gesture("rename", { lot_id: lot, name: "blocked rename" });
        sql(replica, "UPDATE roadmap_queue_outbox SET blocked = 'lot_delta_invalid'");
        await order(lot, [[other], [done]]);
        await finish(done);
      });
      await until("the closure leaves", () => closedUpstream(done));

      expect(blockedEntries().map(([, code]) => code)).toEqual(["lot_delta_invalid", null]);
    } finally {
      forgetGestures();
      sendLots();
    }
  },
  SLOW
);

// Every row gives all three values: a missing one would be filled with the runner's `done`.
test.each<[string, boolean, boolean]>([
  ["unsent leaves when the upstream stops announcing offline lots", false, false],
  ["unsent leaves when no upstream was ever bound", true, false],
  ["sent leaves when the upstream stops announcing offline lots", false, true],
  ["sent leaves when no upstream was ever bound", true, true],
])(
  "a closure named by a lot entry %s",
  async (_, unbound, sent) => {
    forgetGestures();
    sendLots();
    const { lot, cards } = await rankedLot("closed in the pause", "ordered in the pause");
    const [done, other] = cards as [string, string];
    try {
      if (sent) queueDeltaAnswer = answering(503, {});

      await whileCutOff(async () => {
        if (!sent) holdLots();
        await order(lot, [[other], [done]]);
        await finish(done);
      });
      await until("the entry is where the case wants it", () => !sent || journal()[0]?.sent_at != null);
      await furtherPulls(2);
      expect(closedUpstream(done)).toBe(false);
      // Both change between two passes: unbound, the replica must never have read the upstream as a foreign one.
      await whileCutOff(async () => {
        rewrite = withoutOfflineLots;
        if (unbound) sql(replica, "DELETE FROM roadmap_sync_meta WHERE key = 'lot_upstream_broker_id'");
      });
      await until("the closure leaves", () => closedUpstream(done));

      expect(journal().map((entry) => entry.sent_at !== null)).toEqual([sent]);
    } finally {
      queueDeltaAnswer = null;
      forgetGestures();
      sendLots();
      rewrite = null;
    }
    await furtherPulls(2);
  },
  SLOW
);

test(
  "a closure behind a sent default queue entry waits through the pause of the lots",
  async () => {
    forgetGestures();
    sendLots();
    const [card] = (await pulledCards("ranked, then closed in the pause")) as [string];
    queueDeltaAnswer = answering(503, {});
    await post(replica, "/roadmap/upsert", { project_key: PK, id: card, queue: 1, by: "offline-seeder" });
    await until("the entry is sent", () => journal()[0]?.sent_at != null);

    await whileCutOff(async () => {
      await finish(card);
      rewrite = withoutOfflineLots;
    });
    await furtherPulls(4);
    expect([journal().map((entry) => entry.version), closedUpstream(card)]).toEqual([[1], false]);

    rewrite = null;
    queueDeltaAnswer = null;
    await drained();
    await until("the closure leaves", () => closedUpstream(card));
  },
  SLOW
);

/** An upstream card of the default queue, which a move made on the replica quotes the revision of. */
async function queuedUpstream(rank: number): Promise<string> {
  const card = await upstreamCard(`queued upstream at ${rank}`);
  await call("/roadmap/upsert", { project_key: PK, id: card, queue: rank, by: "offline-seeder" });
  await until("the card arrives queued", () => placed(card)?.queue === rank);
  await until("its revision is adopted", () => adoptedDefaultRev() === upstreamDefaultRev());
  return card;
}

/** Closed cards of the replica still to be pushed, written straight to its database. */
const closedCrowd = (count: number) =>
  sql(
    replica,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO roadmap_items (id, project_key, kind, title, status, created_at, updated_at, sync_base_rev, sync_dirty)
     SELECT 'crowd-' || i, ?, 'chore', 'held in a crowd', 'done', datetime('now'), datetime('now'), 1, 1 FROM n`,
    count,
    PK
  );
const dropCrowd = () => sql(replica, "DELETE FROM roadmap_items WHERE id LIKE 'crowd-%'");

test(
  "cards behind more held closures than a pass reads leave with the passes that follow",
  async () => {
    forgetGestures();
    sendLots();
    const leaving = await queuedUpstream(31);
    const free = (await adoptedLot(...Array.from({ length: 51 }, (_, n) => `closed behind the crowd ${n}`))).cards;
    // Twenty pages of fifty candidates, and one more held card in the page the second pass starts with.
    const held = 20 * 50 + 1;
    let reconnected = 0;

    try {
      await whileCutOff(async () => {
        holdLots();
        await gesture("move", { ids: [leaving], from: "default", to: await createLot("quotes the default revision") });
        closedCrowd(held);
        for (const id of free) await finish(id);
        const pending =
          "SELECT COUNT(*) AS n FROM roadmap_items WHERE sync_state = 'clean' AND (sync_dirty = 1 OR sync_base_rev IS NULL)";
        expect(rows(replica, pending)).toEqual([{ n: held + free.length }]);
        reconnected = exchanges.length;
      });
      await until("the cards nothing holds leave", () => free.every(closedUpstream));

      // One whole reading per pass: the first stops at its ceiling, the second goes on from there and fills
      // its batch, the third goes on past it.
      const passOf = (card: string) =>
        exchanges
          .slice(reconnected, contentPushed.find(([id, status]) => id === card && status === "done")![2])
          .filter(({ answer }) => answer.snapshot_complete).length;
      expect([free[0]!, free.at(-1)!].map(passOf)).toEqual([2, 3]);
      expect(rows(upstream, "SELECT COUNT(*) AS n FROM roadmap_items WHERE id LIKE 'crowd-%'")).toEqual([{ n: 0 }]);
    } finally {
      dropCrowd();
      forgetGestures();
      sendLots();
    }
  },
  SLOW
);

test(
  "a refused card is retried wherever it stands in a reading of several passes, once its cause is gone",
  async () => {
    forgetGestures();
    sendLots();
    const leaving = await queuedUpstream(41);
    const [early, late] = (await adoptedLot("refused ahead of the crowd", "refused behind the crowd")).cards as [
      string,
      string,
    ];
    const [held] = (await pulledCards("refused, then held")) as [string];
    try {
      for (const id of [early, late, held]) refusedPushes.add(id);
      const tried = (card: string) => contentPushed.some(([id, status]) => id === card && status === "done");
      await finish(held);
      await until("the card to be held is refused", () => tried(held));

      await whileCutOff(async () => {
        holdLots();
        await gesture("move", { ids: [leaving], from: "default", to: await createLot("holds a crowd of closures") });
        await finish(early);
        // More than one pass reads: the two refused cards stand on either side of its ceiling.
        closedCrowd(20 * 50 + 100);
        await finish(late);
      });
      await until("both are refused", () => tried(early) && tried(late));
      const lifted = exchanges.length;
      refusedPushes.clear();
      await until("both are retried", () => closedUpstream(early) && closedUpstream(late));

      // A refused card is offered again every twentieth pass.
      const waited = (card: string) =>
        exchanges
          .slice(lifted, contentPushed.findLast(([id]) => id === card)![2])
          .filter(({ answer }) => answer.snapshot_complete).length;
      expect(Math.max(waited(early), waited(late))).toBeLessThanOrEqual(20);
      expect(closedUpstream(held)).toBe(false);
    } finally {
      dropCrowd();
      forgetGestures();
      sendLots();
      refusedPushes.clear();
    }
  },
  SLOW
);

test(
  "more refused cards than a batch holds take their turns at the retry",
  async () => {
    forgetGestures();
    sendLots();
    const cards: string[] = [];
    try {
      await whileCutOff(async () => {
        for (let n = 0; n < 51; n++) {
          const born = await post(replica, "/roadmap/upsert", { project_key: PK, title: `refused ${n}`, by: "offline-seeder" });
          cards.push(born.item.id as string);
          refusedPushes.add(born.item.id as string);
        }
      });
      await until("every card is refused", () => cards.every((card) => contentPushed.some(([id]) => id === card)));

      refusedPushes.delete(cards.at(-1)!);
      await until("the last of them is retried", () => holds(upstream, "roadmap_items", "id", cards.at(-1)!));
    } finally {
      sql(replica, "DELETE FROM roadmap_items WHERE title LIKE 'refused %' AND sync_base_rev IS NULL");
      refusedPushes.clear();
    }
  },
  SLOW
);

test(
  "a pass pushes at most one batch, however many pages it read",
  async () => {
    forgetGestures();
    sendLots();
    const cards = await pulledCards(...Array.from({ length: 52 }, (_, n) => `closed in a burst ${n}`));
    const [held, ...free] = cards as [string, ...string[]];

    try {
      await whileCutOff(async () => {
        holdLots();
        await gesture("move", { ids: [held], from: null, to: await createLot("holds the first of the burst") });
        for (const id of cards) await finish(id);
      });
      await until("the free closures leave", () => free.every(closedUpstream));

      const passes = contentPushed.filter(([id, status]) => status === "done" && free.includes(id)).map((push) => push[2]);
      expect(Math.max(...[...new Set(passes)].map((pass) => passes.filter((other) => other === pass).length))).toBe(50);
    } finally {
      forgetGestures();
      sendLots();
    }
  },
  SLOW
);

test(
  "a pass sends a bounded number of queue mutations, each project and chain taking its turn",
  async () => {
    forgetGestures();
    sendLots();
    const sends: [string, number][] = [];
    let other = "";

    try {
      await whileCutOff(async () => {
        for (let n = 0; n < 51; n++) await createLot(`chain ${n} of the burst`);
        await gesture("create", { project_key: "burst-of-another-project", name: "the chain of another project" });
        other = journal().at(-1)!.mutation_id;
        queueDeltaAnswer = (request) => {
          sends.push([request.mutation_id, exchanges.length]);
          return answering(503, {})(request);
        };
      });
      const passes = () =>
        [...new Set(sends.map(([, pass]) => pass))].map((pass) =>
          sends.filter(([, at]) => at === pass).map(([id]) => id)
        );
      await until("two passes have sent", () => passes().length >= 3);

      const [first, second] = passes() as [string[], string[]];
      expect([first.length, second.length]).toEqual([50, 50]);
      expect(first).toContain(other);
      expect(new Set([...first, ...second]).size).toBe(52);
    } finally {
      queueDeltaAnswer = null;
      forgetGestures();
      sendLots();
    }
  },
  SLOW
);

test(
  "an entry quoting the default revision holds the closure of every card outside a named lot, until the next pass",
  async () => {
    forgetGestures();
    sendLots();
    const leaving = await upstreamCard("leaves the default queue away");
    const bystander = await upstreamCard("closed in the default queue away");
    await call("/roadmap/upsert", { project_key: PK, id: leaving, queue: 21, by: "offline-seeder" });
    await call("/roadmap/upsert", { project_key: PK, id: bystander, queue: 22, by: "offline-seeder" });
    await until("both arrive queued", () => placed(leaving)?.queue === 21 && placed(bystander)?.queue === 22);
    await until("their revision is adopted", () => adoptedDefaultRev() === upstreamDefaultRev());
    const elsewhere = (await adoptedLot("closed in a lot of its own")).cards[0]!;

    let made = "";
    queueDeltaAnswer = answering(503, {});
    await whileCutOff(async () => {
      made = await createLot("takes a default card");
      await gesture("move", { ids: [leaving], from: "default", to: made });
      await finish(bystander);
      await finish(elsewhere);
    });
    expect(journal().map((entry) => entry.rev)).toEqual([upstreamDefaultRev()]);
    await until("the card of a named lot leaves", () => closedUpstream(elsewhere));
    await until("the entry is sent", () => journal()[0]?.sent_at != null);
    await furtherPulls(3);
    expect(closedUpstream(bystander)).toBe(false);

    let sentAt = -1;
    beforeQueueDelta = async () => void (sentAt = exchanges.length);
    queueDeltaAnswer = null;
    await drained();
    await until("the held closure leaves", () => closedUpstream(bystander));
    beforeQueueDelta = null;

    expect(conflictOf(made)).toBeNull();
    // One whole reading between the two: the closure leaves with the pass after the one that sent the entry.
    const between = exchanges.slice(sentAt, contentPushed.find(([id]) => id === bystander)![2]);
    expect(between.filter(({ answer }) => answer.snapshot_complete)).toHaveLength(1);
  },
  SLOW
);

test(
  "a card closed here takes no rank back from the acknowledgement of the entry that ranked it",
  async () => {
    forgetGestures();
    sendLots();
    const { lot, cards } = await rankedLot("ranked then closed", "ranked beside it");
    const [done, other] = cards as [string, string];
    sql(replica, "CREATE TABLE IF NOT EXISTS closed_ranks (id TEXT, entries INTEGER)");
    sql(
      replica,
      `CREATE TRIGGER IF NOT EXISTS closed_takes_rank AFTER UPDATE OF queue ON roadmap_items
         WHEN new.queue IS NOT NULL AND new.status = 'done'
         BEGIN INSERT INTO closed_ranks VALUES (new.id, (SELECT COUNT(*) FROM roadmap_queue_outbox)); END`
    );

    try {
      await whileCutOff(async () => {
        await order(lot, [[other], [done]]);
        await finish(done);
        refusedPushes.add(done);
      });
      await drained();

      expect([places(done), rows(replica, "SELECT * FROM closed_ranks WHERE id = ?", done)]).toEqual([[[lot, null]], []]);
    } finally {
      refusedPushes.clear();
      sql(replica, "DROP TRIGGER closed_takes_rank");
    }
  },
  SLOW
);

test(
  "a refusal of unknown meaning is sent again after a delay that doubles, which another answer starts over",
  async () => {
    forgetGestures();
    await createLot("refused for no known reason");
    const sends: number[] = [];
    let answer = answering(400, {});
    queueDeltaAnswer = (request) => {
      sends.push(exchanges.length);
      return answer(request);
    };
    const nextSends = (count: number) => {
      const upTo = sends.length + count;
      return until("the entry is sent again", () => sends.length >= upTo);
    };
    const gaps = () => sends.slice(1).map((pulls, index) => pulls - sends[index]!);

    try {
      sendLots();
      await nextSends(4);
      expect(gaps().map((gap, index) => gap >= 2 ** index)).toEqual([true, true, true]);

      answer = answering(503, {});
      await nextSends(1);
      answer = answering(400, {});
      await nextSends(2);
      expect(gaps().at(-1)).toBeLessThanOrEqual(2);

      for (const unpaced of [answering(409, { code: "lot_conflict_full" }), answering(409, { code: "lot_broker_mismatch" })]) {
        answer = unpaced;
        await nextSends(1);
        const from = sends.length - 1;
        await nextSends(4);
        expect(Math.max(...gaps().slice(from))).toBeLessThanOrEqual(2);
      }
    } finally {
      queueDeltaAnswer = null;
      forgetGestures();
      sendLots();
    }
  },
  SLOW
);

// --- A lot import on the replica ---

const importCard = (title: string, over: Answer = {}): Answer => ({ id: randomUUID(), kind: "chore", title, ...over });

const fileLot = (members: [string, number | null][], over: Answer = {}): Answer => ({
  id: randomUUID(),
  name: "imported",
  created_by: "deck",
  created_at: CLOSED_AT,
  closed_at: null,
  color: null,
  members: members.map(([card, rank]) => ({ card, rank })),
  ...over,
});

const importing = (items: Answer[], lots: Answer[]) => ({ format: ROADMAP_FILE_FORMAT, items, lots });

/** The ids among these that the replica holds as cards or as lots. */
const written = (items: Answer[], lots: Answer[]) => [
  ...items.map((item) => item.id as string).filter(replicaHasCard),
  ...lots.map((lot) => lot.id as string).filter(replicaHasLot),
];

/** A name of the longest length a lot takes, each character of which travels as six bytes. */
const WIDE_NAME = `a${"\u0001".repeat(ROADMAP_LOT_NAME_MAX - 2)}z`;
const wideLots = (count: number) => Array.from({ length: count }, () => fileLot([], { name: WIDE_NAME }));

/** A snapshot of this many cards, each ranked alone, under ids of the longest length the grammar takes. */
function largeSnapshot(cards: number) {
  const members = Array.from({ length: cards }, (_, n) => `proposed-${n}`.padEnd(64, "x")).sort();
  return {
    name: "lot",
    color: null,
    closed_at: null,
    created_by: "deck",
    created_at: CLOSED_AT,
    members,
    waves: members.map((id) => [id]),
    execution_refs: [],
  };
}

test(
  "an import of lots on the replica writes its effect and one version 3 entry, that the principal applies",
  async () => {
    forgetGestures();
    const queued = await queuedUpstream(41);
    const fresh = importCard("carried by the file");
    const done = importCard("carried finished", { status: "done" });
    const open = fileLot([[queued, 1], [fresh.id, 2]], { name: "imported open" });
    const shut = fileLot([[done.id, null]], { name: "imported closed", closed_at: CLOSED_AT });

    try {
      const answer = await gesture("import-lots", importing([fresh, done], [open, shut]));

      expect([answer.lots_created, answer.cards_placed]).toEqual([[open.id, shut.id], [queued, fresh.id, done.id]]);
      const [entry, ...others] = journal();
      expect([others, entry!.version, entry!.sent_at, entry!.rev]).toEqual([[], 3, null, adoptedDefaultRev()]);
      expect([...entry!.lots].sort()).toEqual(sortedIds("default", open.id, shut.id));
      expect(entry!.bases.map((lot) => lot.base)).toEqual([{ kind: "new" }, { kind: "new" }]);
      expect(entry!.meta.map((change) => change.op).sort()).toEqual(["close", "create", "create"]);
      expect([proposalOf(open.id)!.waves, proposalOf(shut.id)!.members]).toEqual([[[queued], [fresh.id]], [done.id]]);

      sendLots();
      await drained();

      expect([conflictOf(open.id), conflictOf(shut.id)]).toEqual([null, null]);
      expect(upstreamCards(queued, fresh.id, done.id)).toEqual([
        { status: "idea", lot_id: open.id, queue: 1 },
        { status: "idea", lot_id: open.id, queue: 2 },
        { status: "done", lot_id: shut.id, queue: null },
      ]);
      expect(rows(upstream, "SELECT closed_at FROM roadmap_lots WHERE id = ?", shut.id)).toEqual([{ closed_at: CLOSED_AT }]);
    } finally {
      forgetGestures();
      sendLots();
    }
  },
  SLOW
);

test(
  "an import is journaled over the base held at the gesture, which a later pull leaves, and once",
  async () => {
    forgetGestures();
    const { lot, cards } = await adoptedLot("there before the import");
    const [added] = (await pulledCards("added by the import")) as [string];
    const base = stateOf(lot)!.base;
    const file = importing([], [fileLot([[cards[0]!, null], [added, null]], { id: lot })]);

    try {
      await gesture("import-lots", file);
      sql(upstream, "UPDATE roadmap_lots SET name = 'theirs' WHERE id = ?", lot);
      await caughtUp(lot);
      await gesture("import-lots", file);

      expect(journal().map((entry) => [entry.bases, entry.meta, entry.ops])).toEqual([
        [
          [{ lot_id: lot, base, execution_refs: [] } as never],
          [],
          [{ op: "move_members", ids: [added], from: null, to: lot }],
        ],
      ]);
    } finally {
      forgetGestures();
      sendLots();
    }
  },
  SLOW
);

test(
  "a lot an import lists as it stands journals nothing, even after a card of it was finished",
  async () => {
    forgetGestures();
    const { lot, cards } = await rankedLot("finished then listed", "listed with its rank");
    const [done, ranked] = cards as [string, string];

    try {
      await whileCutOff(async () => {
        holdLots();
        await finish(done);
        await gesture("import-lots", importing([], [fileLot([[done, null], [ranked, 2]], { id: lot })]));

        expect(journal()).toEqual([]);
        sql(replica, "DELETE FROM roadmap_queue_outbox");
      });
      await until("the closure reaches the upstream", () => closedUpstream(done));
    } finally {
      forgetGestures();
      sendLots();
    }
  },
  SLOW
);

test(
  "a queued card the same import finishes leaves the default queue it stood in before the file was read",
  async () => {
    forgetGestures();
    const card = await queuedUpstream(43);
    const shut = fileLot([[card, null]], { closed_at: CLOSED_AT });

    try {
      await gesture("import-lots", importing([{ id: card, kind: "chore", title: "finished by the file", status: "done" }], [shut]));

      expect(journal().map((entry) => [entry.ops, entry.rev])).toEqual([
        [[{ op: "move_members", ids: [card], from: "default", to: shut.id }], adoptedDefaultRev()],
      ]);
    } finally {
      forgetGestures();
      sendLots();
    }
  },
  SLOW
);

test.each<[string, () => { items: Answer[]; lots: Answer[] }, [number, string]]>([
  [
    "more than 500 changes",
    () => ({ items: [importCard("beside too many lots")], lots: Array.from({ length: 501 }, () => fileLot([])) }),
    [413, "lot_delta_too_large"],
  ],
  [
    "more than 5000 cards",
    () => {
      const items = Array.from({ length: 5001 }, (_, n) => importCard(`one of too many ${n}`));
      return { items, lots: [fileLot(items.map((item) => [item.id, null]))] };
    },
    [413, "lot_delta_too_large"],
  ],
  [
    "a card id outside the envelope grammar",
    () => {
      const items = [importCard("under a long id", { id: "z".repeat(65) })];
      return { items, lots: [fileLot([[items[0]!.id, null]])] };
    },
    [400, "lot_delta_invalid"],
  ],
  [
    "a directive in a named lot",
    () => {
      const items = [importCard("a command", { kind: "directive", directive: "clear" })];
      return { items, lots: [fileLot([[items[0]!.id, null]])] };
    },
    [400, "lot_directive"],
  ],
])(
  "an import with %s is refused whole: no card, no lot, no entry",
  async (_, file, refusal) => {
    forgetGestures();
    const { items, lots } = file();

    try {
      expect(await refusedGesture(replica, "import-lots", importing(items, lots))).toEqual(refusal);
      expect([written(items, lots), journal()]).toEqual([[], []]);
    } finally {
      sendLots();
    }
  },
  SLOW
);

test(
  "an import whose entry passes the text bound alone is refused whole, the lot it adds to untouched",
  async () => {
    forgetGestures();
    // A pending proposal of this size makes the base of the next entry on its lot.
    const lot = randomUUID();
    try {
      sql(replica, INSERT_LOT, PK, lot, null);
      sql(
        replica,
        "INSERT INTO roadmap_lot_sync_state (project_key, lot_id, local_state) VALUES (?, ?, ?)",
        PK,
        lot,
        JSON.stringify(largeSnapshot(3500))
      );
      const card = importCard("added to the large lot");
      const created = wideLots(450);

      expect(
        await refusedGesture(replica, "import-lots", importing([card], [...created, fileLot([[card.id, null]], { id: lot })]))
      ).toEqual([413, "lot_delta_too_large"]);
      expect([written([card], created), journal(), proposalOf(lot)!.members.length]).toEqual([[], [], 3500]);
    } finally {
      sql(replica, "DELETE FROM roadmap_lots WHERE id = ?", lot);
      sql(replica, "DELETE FROM roadmap_lot_sync_state WHERE lot_id = ?", lot);
      sql(replica, "DELETE FROM roadmap_lot_tombstones WHERE lot_id = ?", lot);
      forgetGestures();
      sendLots();
    }
  },
  SLOW
);

test(
  "an import joins no entry it would take past the text bound, and follows it whole",
  async () => {
    forgetGestures();
    const { lot } = await adoptedLot();
    await gesture("rename", { lot_id: lot, name: "written before the import" });
    const [older] = journal();
    const created = wideLots(480);
    try {
      sql(
        replica,
        "UPDATE roadmap_queue_outbox SET bases = ? WHERE mutation_id = ?",
        JSON.stringify([{ lot_id: lot, base: { kind: "known", upstream_rev: 1, snapshot: largeSnapshot(5000) }, execution_refs: [] }]),
        older!.mutation_id
      );
      const card = importCard("added behind the large entry");

      await gesture("import-lots", importing([card], [...created, fileLot([[card.id, null]], { id: lot })]));

      const entries = journal();
      expect(entries.map((entry) => [entry.mutation_id === older!.mutation_id, entry.meta.length])).toEqual([
        [true, 1],
        [false, 480],
      ]);
    } finally {
      forgetGestures();
      sql(replica, "DELETE FROM roadmap_lot_sync_state WHERE lot_id IN (SELECT value FROM json_each(?))", JSON.stringify(created.map((made) => made.id)));
      sql(replica, "DELETE FROM roadmap_lots WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(created.map((made) => made.id)));
      sendLots();
    }
  },
  SLOW
);

test(
  "an import placing a card the upstream holds under another project is refused whole, one never pushed is taken",
  async () => {
    forgetGestures();
    const elsewhere = "github.com/vocsap/replica-offline-elsewhere";
    const known = (
      await call("/roadmap/upsert", { project_key: elsewhere, title: "held upstream elsewhere", by: "offline-seeder" })
    ).item.id as string;
    const marker = `never-pushed-${randomUUID()}`;
    try {
      refusedPushes.add(marker);
      const unpushed = (await post(replica, "/roadmap/upsert", { project_key: elsewhere, title: marker, by: "offline-seeder" }))
        .item.id as string;
      await until("the upstream card arrives", () => replicaHasCard(known));
      const beside = importCard("beside a card of another project");
      const lot = fileLot([[known, null]]);

      expect(
        await refusedGesture(
          replica,
          "import-lots",
          importing([beside, { id: known, kind: "chore", title: "brought over" }], [lot])
        )
      ).toEqual([404, "lot_unknown_card"]);
      expect([
        written([beside], [lot]),
        journal(),
        rows(replica, "SELECT project_key, title FROM roadmap_items WHERE id = ?", known),
      ]).toEqual([[], [], [{ project_key: elsewhere, title: "held upstream elsewhere" }]]);

      const taken = fileLot([[unpushed, null]]);
      await gesture("import-lots", importing([{ id: unpushed, kind: "chore", title: marker }], [taken]));

      expect(journal().map((entry) => entry.lots)).toEqual([[taken.id]]);
    } finally {
      refusedPushes.clear();
      forgetGestures();
      sendLots();
    }
  },
  SLOW
);

test(
  "an import re-keying a synced card that keeps its lot and rank is refused whole",
  async () => {
    forgetGestures();
    sendLots();
    const { lot, cards } = await rankedLot("synced under its project");
    const [card] = cards as [string];
    const elsewhere = "github.com/vocsap/replica-offline-rekeyed";
    const kept = fileLot([[card, 1]], { id: lot, name: "lot" });

    try {
      expect(
        await refusedGesture(replica, "import-lots", {
          project_key: elsewhere,
          ...importing([{ id: card, kind: "chore", title: "re-keyed" }], [kept]),
        })
      ).toEqual([404, "lot_unknown_card"]);

      expect([
        rows(replica, "SELECT project_key, title, lot_id, queue FROM roadmap_items WHERE id = ?", card),
        rows(replica, "SELECT 1 FROM roadmap_lots WHERE project_key = ?", elsewhere),
        journal(),
      ]).toEqual([[{ project_key: PK, title: "synced under its project", lot_id: lot, queue: 1 }], [], []]);
    } finally {
      forgetGestures();
      sendLots();
    }
  },
  SLOW
);

/**
 * Posts a lot import in one chunk on a socket of its own, and gives what the broker wrote back. An answer
 * other than a refusal for size is not waited on past its first bytes.
 */
function chunkedImport(broker: TestBroker, body: string, path = "/roadmap/import-lots"): Promise<string> {
  const { hostname, port } = new URL(broker.url);
  const socket = connect(Number(port), hostname);
  const closed = new Promise<string>((resolve) => {
    let received = "";
    // A reset is one way for the broker to close, and "close" follows it.
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      received += chunk.toString("utf8");
      if (!received.startsWith("HTTP/1.1 413")) socket.end();
    });
    socket.on("close", () => resolve(received));
    socket.write(
      `POST ${path} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nContent-Type: application/json\r\n` +
        `Authorization: Bearer ${bearer}\r\nTransfer-Encoding: chunked\r\n\r\n` +
        `${Buffer.byteLength(body).toString(16)}\r\n${body}\r\n0\r\n\r\n`
    );
  });
  return reachedWithin(closed, "the broker answering a chunked upload").finally(() => socket.destroy());
}

/** A lot import of one card and one lot, padded to exactly this many bytes. */
function paddedImport(bytes: number, project_key: string = PK) {
  const card = importCard("in a file of a set size");
  const lot = fileLot([[card.id, null]]);
  const text = JSON.stringify(deckAuthored({ project_key, ...importing([card], [lot]) }));
  return { card, lot, body: text + " ".repeat(bytes - Buffer.byteLength(text)) };
}

const postImport = (broker: TestBroker, body: string) =>
  fetch(`${broker.url}/roadmap/import-lots`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
    body,
  });

test(
  "a replica reads no lot import past 33554432 bytes, a bound the principal does not set",
  async () => {
    forgetGestures();
    const over = paddedImport(33_554_433);

    try {
      const answer = await chunkedImport(replica, over.body);

      expect([
        /^HTTP\/1\.1 (\d{3})/.exec(answer)?.[1],
        /"code":"([a-z_]+)"/.exec(answer)?.[1],
        /^connection: close\r$/im.test(answer),
      ]).toEqual(["413", "lot_delta_too_large", true]);
      expect([written([over.card], [over.lot]), journal()]).toEqual([[], []]);

      const full = paddedImport(33_554_432);
      expect((await postImport(replica, full.body)).status).toBe(200);
      expect(written([full.card], [full.lot])).toEqual([full.card.id, full.lot.id]);
      const past = paddedImport(33_554_433, "github.com/vocsap/replica-offline-principal");
      expect((await postImport(upstream, past.body)).status).toBe(200);
    } finally {
      forgetGestures();
      sendLots();
    }
  },
  SLOW
);

test(
  "a replica refuses the import of a lot it read as purged, forced or not, and writes and journals nothing",
  async () => {
    forgetGestures();
    const purged = purgedLot();
    await until("the tombstone arrives", () => replicaHasTombstone(purged) && !replicaHasLot(purged));
    const card = importCard("brought back with a purged lot");
    const lot = fileLot([[card.id, null]], { id: purged, closed_at: CLOSED_AT });

    try {
      for (const force of [false, true]) {
        const refused = await refusedGesture(replica, "import-lots", { ...importing([card], [lot]), force });
        expect([force, ...refused]).toEqual([force, 409, "lot_purged"]);
      }
      expect([written([card], [lot]), journal()]).toEqual([[], []]);
    } finally {
      forgetGestures();
      sendLots();
    }
  },
  SLOW
);

test(
  "with the flag off an oversize answer still restores and drops the entry, and the status says nothing of offline lots",
  async () => {
    const card = await upstreamCard("oversize witness");
    await until("the card reaches the unflagged replica", () => holds(plain, "roadmap_items", "id", card));
    plainAnswer = () => Response.json({ error: "too large", code: "lot_delta_too_large" }, { status: 413 });

    await post(plain, "/roadmap/upsert", { project_key: PK, id: card, queue: 1, by: "offline-seeder" });
    await until("the entry is dropped", () => rows(plain, "SELECT 1 FROM roadmap_queue_outbox").length === 0);

    expect(rows(plain, "SELECT queue FROM roadmap_items WHERE id = ?", card)).toEqual([{ queue: null }]);
    expect("lot_offline" in (await syncStatus(plain))).toBe(false);
    plainAnswer = null;
  },
  SLOW
);

test(
  "a replica answers its lot list writable with offline lots on, and read only without them",
  async () => {
    const writable = async (broker: TestBroker) => (await post(broker, "/roadmap/lot/list", { project_key: PK })).writable;

    expect([await writable(replica), await writable(plain)]).toEqual([true, false]);
  },
  SLOW
);

test(
  "lot_offline in the global settings file alone turns offline lots on, on a principal serving replicas and on a replica",
  async () => {
    const dirs: string[] = [];
    const brokers: TestBroker[] = [];
    const startOn = async (content: Record<string, unknown>) => {
      const dir = mkdtempSync(join(tmpdir(), "lot-settings-"));
      dirs.push(dir);
      mkdirSync(join(dir, "claude-peers"));
      writeFileSync(join(dir, "claude-peers", "config.json"), JSON.stringify(content));
      const broker = await startBroker({ APPDATA: dir, XDG_CONFIG_HOME: dir });
      brokers.push(broker);
      return broker;
    };
    try {
      const principal = await startOn({ serve_replicas: true, lot_offline: true });
      const filed = await startOn({ broker_url: "http://127.0.0.1:9", offline_replica: true, lot_offline: true });

      const health = (await (await fetch(`${principal.url}/health`)).json()) as Answer;
      const listed = await post(filed, "/roadmap/lot/list", { project_key: PK });

      expect([health.lot_offline_protocol, listed.writable]).toEqual([1, true]);
    } finally {
      await Promise.all(brokers.map(stopBroker));
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }
  },
  SLOW
);

test(
  "with the flag off every lot gesture and the lot import stay refused, nothing written",
  async () => {
    forgetGestures();
    const lot = upstreamLot();
    await until("both replicas hold the lot", () => replicaHasLot(lot) && holds(plain, "roadmap_lots", "id", lot));

    const card = importCard("offered to the unflagged replica");
    const offered = fileLot([[card.id, null]]);
    const res = await fetch(`${plain.url}/roadmap/import-lots`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify(deckAuthored({ project_key: PK, ...importing([card], [offered]) })),
    });
    expect([res.status, await res.text()]).toEqual([
      403,
      '{"error":"/roadmap/import-lots is refused on a replica broker","code":"lot_replica_read_only"}',
    ]);
    expect([holds(plain, "roadmap_items", "id", card.id), holds(plain, "roadmap_lots", "id", offered.id)]).toEqual([
      false,
      false,
    ]);
    for (const [route, body] of [
      ["create", { name: "refused" }],
      ["rename", { lot_id: lot, name: "refused" }],
      ["close", { lot_id: lot }],
      ["order", { lot_id: lot, waves: [], expected_queue_rev: 0 }],
      ["move", { ids: ["any-card"], from: null, to: lot }],
    ] as const) {
      expect([route, await refusedGesture(plain, route, body)]).toEqual([route, [403, "lot_replica_read_only"]]);
    }
    expect([journal(), rows(plain, "SELECT * FROM roadmap_queue_outbox")]).toEqual([[], []]);
  },
  SLOW
);

test(
  "with the flag off the pull overwrites lots and places as any replica does, and records nothing for offline lots",
  async () => {
    const lot = randomUUID();
    sql(upstream, INSERT_LOT, PK, lot, null);
    sql(
      upstream,
      "UPDATE roadmap_lot_sync_state SET relayed_created_by = ? WHERE lot_id = ?",
      `via:${meta(plain, "replica_id")!.slice(0, 8)}:deck`,
      lot
    );
    const card = await upstreamCard("kicks the lot list");
    await until("the lot reaches the unflagged replica", () => holds(plain, "roadmap_lots", "id", lot) && holds(plain, "roadmap_items", "id", card));
    sql(
      plain,
      `INSERT INTO roadmap_lot_sync_state (project_key, lot_id, conflict_id) VALUES (?, ?, 'conflict-3')`,
      PK,
      lot
    );
    sql(upstream, "UPDATE roadmap_lots SET name = 'overwrites' WHERE id = ?", lot);
    const directive = upstreamPlacedCard("directive", lot, 1);
    await until(
      "the unflagged replica takes both",
      () => holds(plain, "roadmap_items", "id", directive) && rows(plain, "SELECT 1 FROM roadmap_lots WHERE name = 'overwrites'").length === 1
    );

    expect(rows(plain, "SELECT lot_id, queue FROM roadmap_items WHERE id = ?", directive)).toEqual([
      { lot_id: lot, queue: 1 },
    ]);
    expect(rows(plain, "SELECT created_by FROM roadmap_lots WHERE id = ?", lot)).toEqual([
      { created_by: `via:${meta(plain, "replica_id")!.slice(0, 8)}:deck` },
    ]);
    expect(rows(plain, "SELECT base, upstream_rev FROM roadmap_lot_sync_state")).toEqual([
      { base: null, upstream_rev: null },
    ]);
    expect(rows(plain, "SELECT COUNT(*) AS n FROM roadmap_lot_upstream_places")).toEqual([{ n: 0 }]);
  },
  SLOW
);

test(
  "with the flag off a lot entry left in the journal holds no closure back",
  async () => {
    const card = await upstreamCard("closed with the flag off");
    await until("the card reaches the unflagged replica", () => holds(plain, "roadmap_items", "id", card));
    sql(plain, "INSERT INTO roadmap_sync_meta (key, value) VALUES ('lot_upstream_broker_id', ?)", upstreamBrokerId);
    sql(
      plain,
      `INSERT INTO roadmap_queue_outbox (project_key, mutation_id, version, lots, bases, meta, ops)
       VALUES (?, ?, 3, '["named-left"]', '[]', '[]', ?)`,
      PK,
      randomUUID(),
      JSON.stringify([{ op: "move_members", ids: [card], from: null, to: "named-left" }])
    );

    try {
      await post(plain, "/roadmap/upsert", { project_key: PK, id: card, status: "done", by: "offline-seeder" });
      await until("the closure reaches the upstream", () => closedUpstream(card));
    } finally {
      sql(plain, "DELETE FROM roadmap_queue_outbox");
      sql(plain, "DELETE FROM roadmap_sync_meta WHERE key = 'lot_upstream_broker_id'");
    }
  },
  SLOW
);

test(
  "with the flag off the pull body is unchanged and nothing is observed",
  async () => {
    const card = await upstreamCard("seen by both");
    await until("the card reaches the unflagged replica", () => holds(plain, "roadmap_items", "id", card));

    // A pull sent before the flagged replica's id was read is filed here too.
    const plainId = meta(plain, "replica_id");
    const keys = plainPulls
      .map((body) => JSON.parse(body) as Record<string, unknown>)
      .filter((request) => request.replica_id === plainId)
      .map((request) => Object.keys(request).join());

    expect(keys.length).toBeGreaterThan(0);
    expect(keys).toEqual(keys.map(() => "replica_id,since_rev,limit"));
    expect(
      rows(
        plain,
        `SELECT (SELECT COUNT(*) FROM roadmap_lot_facts) AS facts,
                (SELECT COUNT(*) FROM roadmap_lot_tombstones) AS tombstones,
                (SELECT COUNT(*) FROM roadmap_lot_upstream_conflicts) AS conflicts,
                (SELECT COUNT(*) FROM roadmap_sync_meta WHERE key LIKE 'lot%') AS keys`
      )
    ).toEqual([{ facts: 0, tombstones: 0, conflicts: 0, keys: 0 }]);
  },
  SLOW
);

// --- Lot conflicts as a replica reads them, and the resolutions it relays ---

const RELAY = "/roadmap/sync/resolve-relayed";

/** A lot held by a conflict of the upstream: renamed on both sides while the replica moved a card into it. */
async function conflicted(): Promise<{ lot: string; card: string; conflict: string }> {
  forgetGestures();
  const { lot } = await adoptedLot();
  const [card] = (await pulledCards("proposed into a conflict")) as [string];
  await gesture("move", { ids: [card], from: null, to: lot });
  await gesture("rename", { lot_id: lot, name: "ours" });
  sql(upstream, "UPDATE roadmap_lots SET name = 'theirs' WHERE id = ?", lot);
  sendLots();
  await drained();
  const conflict = conflictOf(lot)!;
  await until("the summary of the conflict arrives", () => replicaHasConflict(conflict));
  return { lot, card, conflict };
}

const NOTHING_OWN = { facts_seq: 0, unreadable: 0, executions_total: 0, executions: [] };
const conflictsHere = (extra: Answer = {}, broker: TestBroker = replica): Promise<Answer> =>
  post(broker, "/roadmap/sync/conflicts", { project_key: PK, lot_offline_protocol: 1, ...extra });
const principalDetail = async (conflict: string): Promise<Answer> =>
  (await call("/roadmap/sync/conflicts", { project_key: PK, lot_offline_protocol: 1, conflict_id: conflict }))
    .lot_conflicts[0] as Answer;

/** The operator's decision to rename the first lot of a conflict, as the Deck of this broker would send it. */
async function decided(conflict: string, broker: TestBroker = replica): Promise<Answer> {
  const read = await principalDetail(conflict);
  const lot = read.lot_ids[0] as string;
  return {
    target: "lot_conflict",
    route: "/roadmap/sync/resolve",
    broker_id: meta(broker, "broker_id")!,
    project_key: PK,
    conflict_id: conflict,
    revision: read.revision,
    resolution_id: randomUUID(),
    resolution: {
      lots: (read.current as Answer[]).map(({ lot_id, upstream_rev }) => ({ lot_id, expected_upstream_rev: upstream_rev })),
      meta: [{ op: "rename", lot_id: lot, name: "settled" }],
      ops: [],
    },
  };
}

async function resolveAt(broker: TestBroker, body: Answer): Promise<[number, Answer]> {
  const res = await fetch(`${broker.url}/roadmap/sync/resolve`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
    body: JSON.stringify(deckAuthored(body, "/roadmap/sync/resolve")),
  });
  return [res.status, (await res.json()) as Answer];
}
const refusedHere = async (body: Answer) => {
  const [status, answer] = await resolveAt(replica, body);
  return [status, answer.code];
};
const pendingAnswer = (body: Answer, replayed = false): [number, Answer] => [
  200,
  { resolution_id: body.resolution_id, conflict_id: body.conflict_id, outcome: "pending", replayed },
];
const resolutionBodies = (resolutionId: string): string[] =>
  relayed.filter((sent) => sent.path === RELAY && sent.body.includes(resolutionId)).map((sent) => sent.body);
const sentTimes = (resolutionId: string, count: number) =>
  until(`${count} sends of the resolution`, () => resolutionBodies(resolutionId).length >= count);
const waiting = async (): Promise<Answer[]> => (await syncStatus()).lot_offline.resolutions as Answer[];
const waitingEntry = (body: Answer, state: "pending" | "refused", code: string | null) => ({
  project_key: PK,
  conflict_id: body.conflict_id,
  resolution_id: body.resolution_id,
  state,
  code,
});
const forgetResolutions = () => {
  sql(replica, "DELETE FROM roadmap_lot_pending_resolutions");
  relayAnswer = null;
};
const later = () => Response.json({ error: "later" }, { status: 503 });

test(
  "a replica lists the open lot conflicts of a project as pulled summaries and reads one in detail from the bound upstream",
  async () => {
    const { lot, card, conflict } = await conflicted();
    const here = meta(replica, "broker_id");
    const settled = upstreamConflict(lot, card);
    sql(upstream, "UPDATE roadmap_sync_conflicts SET resolution_id = 'resolved-elsewhere' WHERE conflict_id = ?", settled);
    await until("the closed summary arrives", () =>
      holds(replica, "roadmap_lot_upstream_conflicts", "state = 'resolved' AND conflict_id", settled)
    );

    const listed = await conflictsHere();
    const detail = await conflictsHere({ conflict_id: conflict });

    expect([listed.lot_conflicts_source, listed.broker_id, listed.items, listed.complete]).toEqual(["pulled", here, [], true]);
    expect(listed.lot_conflicts).toContainEqual(
      expect.objectContaining({ conflict_id: conflict, project_key: PK, lot_ids: [lot], state: "open" })
    );
    expect((listed.lot_conflicts as Answer[]).filter((one) => one.state !== "open")).toEqual([]);
    expect([detail.lot_conflicts_source, detail.broker_id, detail.items]).toEqual(["upstream", here, []]);
    expect(detail.lot_conflicts).toEqual([{ ...(await principalDetail(conflict)), own_effects: NOTHING_OWN }]);
    expect((detail.lot_conflicts as Answer[])[0]!.current[0].upstream_rev).toBe(upstreamRev(lot));
    expect(rows(replica, "SELECT COUNT(*) AS n FROM roadmap_sync_conflicts")).toEqual([{ n: 0 }]);
  },
  SLOW
);

function seedPulled(project: string, conflict_id: string, revision: number, state = "open"): void {
  sql(
    replica,
    `INSERT INTO roadmap_lot_upstream_conflicts (conflict_id, project_key, revision, lot_ids, card_ids, reasons, state)
     VALUES (?, ?, ?, '["lot-a"]', '[]', '[]', ?)`,
    conflict_id,
    project,
    revision,
    state
  );
}

async function askHeadsHere(project: string, extra: Answer = {}): Promise<[number, Answer]> {
  const res = await fetch(`${replica.url}/roadmap/sync/conflicts`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ project_key: project, lot_offline_protocol: 1, lot_conflict_heads: true, ...extra }),
  });
  return [res.status, (await res.json()) as Answer];
}

test("a replica serves as pulled the heads of the open conflicts of one project, sorted by id, none of their lists read", async () => {
  const project = "github.com/vocsap/heads-pulled";
  seedPulled(project, "heads-z", 4);
  seedPulled(project, "fact:heads-held", 2);
  seedPulled(project, "heads-a", 5);
  seedPulled(project, "heads-merged", 1, "merged");
  seedPulled(project, "heads-resolved", 1, "resolved");
  seedPulled(`${project}-elsewhere`, "heads-elsewhere", 1);

  const first = await askHeadsHere(project);
  const plan = JSON.parse(readFileSync(planLog, "utf8").trim().split("\n").at(-1)!) as string[];
  const again = await askHeadsHere(project);

  expect(first).toEqual([
    200,
    {
      items: [],
      broker_id: meta(replica, "broker_id"),
      lot_conflicts_source: "pulled",
      lot_conflict_heads: [
        { conflict_id: "fact:heads-held", revision: 2 },
        { conflict_id: "heads-a", revision: 5 },
        { conflict_id: "heads-z", revision: 4 },
      ],
      complete: true,
    },
  ]);
  expect(again).toEqual(first);
  expect(plan.join(" | ")).toMatch(/\bCOVERING INDEX idx_roadmap_lot_upstream_conflicts_open\b/);
});

test("a replica serves 320 heads at most and says whether more pulled conflicts stand open", async () => {
  const project = "github.com/vocsap/heads-pulled-bound";
  const seed = (from: number, to: number) =>
    sql(
      replica,
      `WITH RECURSIVE n(i) AS (SELECT ? UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO roadmap_lot_upstream_conflicts (conflict_id, project_key, revision, lot_ids, card_ids, reasons, state)
       SELECT printf('heads-pulled-%03d', i), ?, 1, '[]', '[]', '[]', 'open' FROM n`,
      from,
      to,
      project
    );
  const read = async () => {
    const [, answer] = await askHeadsHere(project);
    return [answer.lot_conflict_heads.length, answer.lot_conflict_heads.at(-1).conflict_id, answer.complete];
  };

  seed(0, 319);
  const full = await read();
  seed(320, 320);

  expect([full, await read()]).toEqual([
    [320, "heads-pulled-319", true],
    [320, "heads-pulled-319", false],
  ]);
});

test("a replica refuses heads asked by anything but true, or beside a conflict or a cursor, and pages on false", async () => {
  const project = "github.com/vocsap/heads-pulled-asked";
  seedPulled(project, "heads-asked-here", 1);

  const [status, paged] = await askHeadsHere(project, { lot_conflict_heads: false });

  expect([status, paged.lot_conflicts.map((c: Answer) => c.conflict_id), "lot_conflict_heads" in paged]).toEqual([
    200,
    ["heads-asked-here"],
    false,
  ]);
  for (const extra of [{ lot_conflict_heads: "true" }, { conflict_id: "heads-asked-here" }, { conflicts_since: 0 }]) {
    const [refused, answer] = await askHeadsHere(project, extra);
    expect([extra, refused, Object.keys(answer)]).toEqual([extra, 400, ["error"]]);
  }
});

test(
  "the detail of a conflict between two copies of one fact keeps its copies, none naming an operator",
  async () => {
    const lot = upstreamLot();
    const settled = {
      ...startFact(lot),
      kind: "settle",
      frontier: undefined,
      payload: {
        sends: [{ origin_broker_id: "broker-origin-1", operator_id: "operator-kept", operation_id: "op-1", card_id: "card-1" }],
      },
    };
    const sent = {
      ...startFact(lot),
      kind: "send",
      frontier: undefined,
      payload: { operator_id: "operator-hidden", operation_id: "op-1", card_id: "card-1" },
    };
    for (const fact of [sent, settled]) {
      await call("/roadmap/sync/push", { replica_id: "replica-seed-0001", facts: [fact] });
      await call("/roadmap/sync/push", { replica_id: "replica-seed-0002", facts: [{ ...fact, parents: ["another"] }] });
    }
    for (const fact of [sent, settled]) {
      const conflict = `fact:${fact.fact_id}`;
      await until("the summary of the fact conflict arrives", () => replicaHasConflict(conflict));

      const [detail] = (await conflictsHere({ conflict_id: conflict })).lot_conflicts as Answer[];

      expect([detail!.unreadable, detail!.branches.length]).toEqual([0, 2]);
      expect(detail).toEqual({ ...(await principalDetail(conflict)), own_effects: NOTHING_OWN });

      const genuine = await call("/roadmap/sync/conflicts", { project_key: PK, lot_offline_protocol: 1, conflict_id: conflict });
      const [read] = genuine.lot_conflicts as Answer[];
      const branches = (read!.branches as Answer[]).map((branch) => ({
        ...branch,
        fact: {
          ...branch.fact,
          instance_token: "leaked",
          payload: { ...branch.fact.payload, operator_id: "leaked" },
        },
      }));
      conflictAnswer = () => Response.json({ ...genuine, lot_conflicts: [{ ...read, branches }] });
      const altered = await conflictsHere({ conflict_id: conflict });
      conflictAnswer = null;
      expect([altered.lot_conflicts_source, JSON.stringify(altered).includes("leaked")]).toEqual(["upstream", false]);
    }
  },
  SLOW
);

test(
  "a detail the bound upstream does not give is answered with the pulled summary",
  async () => {
    const { conflict } = await conflicted();
    const genuine = await call("/roadmap/sync/conflicts", { project_key: PK, lot_offline_protocol: 1, conflict_id: conflict });
    const [read] = genuine.lot_conflicts as Answer[];
    const altered = (over: Answer) => () => Response.json({ ...genuine, lot_conflicts: [{ ...read, ...over }] });
    const summary = (await conflictsHere()).lot_conflicts.find((one: Answer) => one.conflict_id === conflict);
    const execution = {
      lot_id: read!.lot_ids[0],
      execution_ref: "relayed-run",
      origin_broker_id: "relayed-broker",
      relayed_by: null,
      controller: null,
      state: "running",
      interrupt_reason: null,
      sends_total: 0,
      sends: [],
      last_fact: { kind: "start", seq: 1, received_at: null },
    };
    const telling = (over: Answer = {}, entry: Answer = {}) =>
      altered({ effects: { ...read!.effects, executions_total: 1, executions: [{ ...execution, ...entry }], ...over } });

    for (const [what, answer] of [
      ["null effects", altered({ effects: null })],
      ["effects out of grammar", telling({ facts_seq: -1 })],
      ["an operator in an execution", telling({}, { operator_id: "leaked" })],
      ["an execution of a lot outside the conflict", telling({}, { lot_id: randomUUID() })],
      ["one of two executions outside the conflict", telling({ executions_total: 2, executions: [execution, { ...execution, lot_id: randomUUID() }] })],
      ["an omission of effects that is not a listed one", altered({ effects: undefined, effects_omitted: "facts_over_time" })],
      ["effects both served and omitted", altered({ effects_omitted: "facts_over_limit" })],
      ["card places out of grammar", altered({ card_places: [{ ...read!.card_places[0], queue: 0 }] })],
      ["a default queue read at another revision", altered({ default_queue: { rev: read!.default_queue_rev + 1, waves: [] } })],
      ["a default queue naming a card twice", altered({ default_queue: { rev: read!.default_queue_rev, waves: [["card-1"], ["card-1"]] } })],
      ["a default queue both served and omitted", altered({ default_queue: { rev: read!.default_queue_rev, waves: [] }, default_queue_omitted: "queue_over_limit" })],
      ["an omission of the default queue that is not a listed one", altered({ default_queue_omitted: "queue_over_time" })],
      ["no answer", later],
      ["another broker", () => Response.json({ ...genuine, broker_id: "broker-somebody-else" })],
      ["another conflict", altered({ conflict_id: randomUUID() })],
      ["another project", altered({ project_key: "github.com/vocsap/elsewhere" })],
      ["a revision that is no number", altered({ current: [{ ...read!.current[0], upstream_rev: "1" }] })],
      ["a snapshot out of grammar", altered({ current: [{ ...read!.current[0], snapshot: { name: "x" } }] })],
      ["no default queue revision", altered({ default_queue_rev: null })],
    ] as [string, () => Response][]) {
      conflictAnswer = answer;
      const served = await conflictsHere({ conflict_id: conflict });
      expect([what, served.lot_conflicts_source, served.lot_conflicts]).toEqual([what, "pulled", [summary]]);
    }
    conflictAnswer = altered({ instance_token: "leaked", current: [{ ...read!.current[0], instance_token: "leaked" }] });
    const served = await conflictsHere({ conflict_id: conflict });
    expect(served.lot_conflicts_source).toBe("upstream");
    expect(JSON.stringify(served)).not.toContain("leaked");
    conflictAnswer = telling();
    const told = await conflictsHere({ conflict_id: conflict });
    expect([told.lot_conflicts_source, told.lot_conflicts[0].effects.executions]).toEqual(["upstream", [execution]]);
    const places = [{ card_id: "card-elsewhere", lot_id: "lot-elsewhere", queue: 3, terminal: false }];
    conflictAnswer = altered({ card_places: places });
    expect((await conflictsHere({ conflict_id: conflict })).lot_conflicts[0].card_places).toEqual(places);
    conflictAnswer = altered({ card_places: undefined });
    const unplaced = await conflictsHere({ conflict_id: conflict });
    expect([unplaced.lot_conflicts_source, "card_places" in unplaced.lot_conflicts[0]]).toEqual(["upstream", false]);
    const queue = { rev: read!.default_queue_rev, waves: [["card-1", "card-2"], ["card-3"]] };
    conflictAnswer = altered({ default_queue: queue });
    expect((await conflictsHere({ conflict_id: conflict })).lot_conflicts[0].default_queue).toEqual(queue);
    conflictAnswer = altered({ default_queue: undefined, default_queue_omitted: "queue_over_limit" });
    const [capped] = (await conflictsHere({ conflict_id: conflict })).lot_conflicts;
    expect([capped.default_queue_omitted, "default_queue" in capped]).toEqual(["queue_over_limit", false]);
    conflictAnswer = altered({ default_queue: undefined, default_queue_omitted: undefined });
    const unqueued = await conflictsHere({ conflict_id: conflict });
    expect([unqueued.lot_conflicts_source, "default_queue" in unqueued.lot_conflicts[0], "default_queue_omitted" in unqueued.lot_conflicts[0]]).toEqual(["upstream", false, false]);
    conflictAnswer = altered({ effects: undefined });
    const older = await conflictsHere({ conflict_id: conflict });
    expect([older.lot_conflicts_source, "effects" in older.lot_conflicts[0]]).toEqual(["upstream", false]);
    expect("effects_omitted" in older.lot_conflicts[0]).toBe(false);
    for (const effects_omitted of ["facts_over_limit", "facts_over_bytes"]) {
      conflictAnswer = altered({ effects: undefined, effects_omitted });
      const [cut] = (await conflictsHere({ conflict_id: conflict })).lot_conflicts;
      expect([cut.effects_omitted, "effects" in cut]).toEqual([effects_omitted, false]);
    }
    conflictAnswer = null;

    await expect(conflictsHere({ conflict_id: randomUUID() })).rejects.toThrow("answered 404");
    rewrite = withoutOfflineLots;
    await furtherPulls(2);
    expect((await conflictsHere({ conflict_id: conflict })).lot_conflicts_source).toBe("pulled");
    rewrite = null;
  },
  SLOW
);

/** An execution of this replica in a given lot and one send of it, written in SQL. */
function sendIn(lot: string): string {
  const ref = randomUUID();
  sql(
    replica,
    `INSERT INTO roadmap_lot_executions
       (project_key, lot_id, epoch, state, operator_id, group_id, run_ref, controller_ref, controller_peer_id, started_at, execution_ref)
     VALUES (?, ?, 1, 'closed', 'operator', 'group', 'run', 'controller', 'peer', '2026-01-01T00:00:00.000Z', ?)`,
    PK,
    lot,
    ref
  );
  sql(
    replica,
    `INSERT INTO roadmap_lot_dispatched
       (project_key, lot_id, epoch, card_id, operator_id, operation_id, mode, target_peer_id, sent_at)
     VALUES (?, ?, 1, 'card', 'operator', ?, 'wave', 'peer', '2026-01-01T00:00:00.000Z')`,
    PK,
    lot,
    lot
  );
  return ref;
}

const detailHere = async (conflict: string): Promise<Answer> =>
  ((await conflictsHere({ conflict_id: conflict })).lot_conflicts as Answer[])[0]!;
const ownKeys = (detail: Answer): string[] => Object.keys(detail).filter((key) => key.startsWith("own_"));
const seededAs = (set: string, facts: string[], ...values: string[]) =>
  facts.forEach((fact) => sql(replica, `UPDATE roadmap_lot_facts SET ${set} WHERE fact_id = ?`, ...values, fact));

test(
  "a replica adds to a conflict detail what its facts the upstream does not hold tell of its lots, and nothing else",
  async () => {
    const { lot, conflict } = await conflicted();
    holdFacts();
    const ref = sendIn(lot);
    try {
      refuseClaims(lot);
      claimAndSettle(lot);
      await until("the settlement is written past the refused claim", () => factKinds(replica, lot).length === 1);
      const [shared, pulled, twin] = seedOwnFacts(3, "send", 0, lot) as [string, string, string];
      seededAs("shared = 1", [shared]);
      seededAs("written_here = 0", [pulled]);
      seededAs("project_key = ?", [twin], "github.com/vocsap/replica-offline-twin");
      seedOwnFacts(1, "send", 0);
      const [settle] = rows<{ seq: number; received_at: string | null }>(
        replica,
        "SELECT seq, received_at FROM roadmap_lot_facts WHERE execution_ref = ?",
        ref
      );
      const genuine = await call("/roadmap/sync/conflicts", { project_key: PK, lot_offline_protocol: 1, conflict_id: conflict });
      const [read] = genuine.lot_conflicts as Answer[];

      const served = await detailHere(conflict);

      expect(ownKeys(read!), "a principal tells none").toEqual([]);
      expect(served.own_effects).toEqual({
        facts_seq: settle!.seq,
        unreadable: 1,
        executions_total: 1,
        executions: [
          {
            lot_id: lot,
            execution_ref: ref,
            origin_broker_id: meta(replica, "broker_id"),
            relayed_by: null,
            controller: "peer",
            state: "running",
            interrupt_reason: null,
            sends_total: 1,
            sends: [{ card_id: "card", operation_id: lot, claimed: false, settled: true }],
            last_fact: { kind: "settle", seq: settle!.seq, received_at: settle!.received_at },
          },
        ],
      });

      const claimed = { own_effects: NOTHING_OWN, own_effects_omitted: "facts_over_limit" };
      conflictAnswer = () => Response.json({ ...genuine, lot_conflicts: [{ ...read, ...claimed }] });
      const told = await detailHere(conflict);
      expect([ownKeys(told), told.own_effects]).toEqual([["own_effects"], served.own_effects]);

      conflictAnswer = later;
      expect(ownKeys(await detailHere(conflict)), "a pulled summary tells none").toEqual([]);
    } finally {
      conflictAnswer = null;
      forgetSeededFacts();
      forgetRefusedLot({ lot, ref });
      factsAnswer = null;
    }
  },
  SLOW
);

/** `count` own unshared sends of a lot, each of its own execution, in one statement. */
const seedSends = (lot: string, count: number): void =>
  sql(
    replica,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
     INSERT INTO roadmap_lot_facts
       (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload, written_here)
     SELECT 'bound-' || ?2 || i, 'seeded', ?3, ?4, ?5, 'bound-' || ?2 || i, 'send', '[]',
            '{"operator_id":"operator","operation_id":"op","card_id":"card"}', 1 FROM n`,
    count,
    randomUUID().slice(0, 8),
    meta(replica, "broker_id")!,
    PK,
    lot
  );

/** One execution of a lot written in SQL with one send of its own, shared or not. */
function ranOnce(lot: string, epoch: number, shared: 0 | 1): void {
  const ref = `bound-run-${randomUUID()}`;
  sql(
    replica,
    `INSERT INTO roadmap_lot_executions
       (project_key, lot_id, epoch, state, operator_id, group_id, run_ref, controller_ref, controller_peer_id, started_at, execution_ref)
     VALUES (?, ?, ?, 'closed', 'operator', 'group', 'run', 'controller', 'peer', '2026-01-01T00:00:00.000Z', ?)`,
    PK,
    lot,
    epoch,
    ref
  );
  sql(
    replica,
    `INSERT INTO roadmap_lot_facts
       (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload, written_here, shared)
     VALUES (?, 'seeded', ?, ?, ?, ?, 'send', '[]', '{"operator_id":"operator","operation_id":"op","card_id":"card"}', 1, ?)`,
    ref,
    meta(replica, "broker_id")!,
    PK,
    lot,
    ref,
    shared
  );
}

test(
  "a replica reads the controllers of the executions its unshared facts tell, and none of the rest of their history",
  async () => {
    const { lot, conflict } = await conflicted();
    holdFacts();
    const read = async () => {
      writeFileSync(rowLog, "");
      const detail = await detailHere(conflict);
      const controllers = readFileSync(rowLog, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { sql: string; rows: number })
        .filter((one) => one.sql.includes("controller_peer_id"))
        .map((one) => one.rows);
      return [controllers, (detail.own_effects.executions as Answer[]).map((execution) => execution.controller)];
    };
    try {
      for (const epoch of [1, 2, 3, 4, 5]) ranOnce(lot, epoch, 1);

      expect(await read(), "a history wholly shared").toEqual([[], []]);

      ranOnce(lot, 6, 0);

      expect(await read()).toEqual([[1], ["peer"]]);
    } finally {
      forgetSeededFacts();
      sql(replica, "DELETE FROM roadmap_lot_executions WHERE lot_id = ?", lot);
      factsAnswer = null;
    }
  },
  SLOW
);

test(
  "past the bounds of effects a replica omits what its unshared facts tell, pulled and shared ones counting toward neither",
  async () => {
    const { lot, conflict } = await conflicted();
    holdFacts();
    const told = async () => {
      const detail = await detailHere(conflict);
      return [detail.own_effects_omitted ?? null, detail.own_effects?.executions_total ?? null];
    };
    const settled = (set: string) =>
      sql(replica, `UPDATE roadmap_lot_facts SET ${set} WHERE lot_id = ? AND execution_ref LIKE 'bound-%'`, lot);
    try {
      seedSends(lot, LOT_EFFECT_FACTS_MAX + 1);
      settled("written_here = 0");
      expect(await told(), "pulled facts").toEqual([null, 0]);
      settled("written_here = 1, shared = 1");
      expect(await told(), "shared facts").toEqual([null, 0]);

      seedSends(lot, LOT_EFFECT_FACTS_MAX);
      expect(await told()).toEqual([null, LOT_EFFECT_FACTS_MAX]);
      seedSends(lot, 1);
      expect(await told()).toEqual(["facts_over_limit", null]);

      forgetSeededFacts();
      seedOwnFacts(5, "settle", 2 * 1024 * 1024, lot);
      expect(await told()).toEqual(["facts_over_bytes", null]);
    } finally {
      forgetSeededFacts();
      factsAnswer = null;
    }
  },
  SLOW
);

test(
  "a decision is recorded pending, applies nothing here, and leaves with the same bytes until the upstream settles it",
  async () => {
    const { lot, card, conflict } = await conflicted();
    const body = await decided(conflict);
    relayAnswer = later;

    expect(await resolveAt(replica, body)).toEqual(pendingAnswer(body));
    await sentTimes(body.resolution_id, 3);

    expect([conflictOf(lot), proposalOf(lot)?.name, lotRow(replica, lot)?.name, lotRow(upstream, lot)?.name]).toEqual([
      conflict,
      "ours",
      "ours",
      "theirs",
    ]);
    expect((await conflictsHere()).lot_conflicts).toContainEqual(expect.objectContaining({ conflict_id: conflict, state: "open" }));
    expect(await waiting()).toEqual([waitingEntry(body, "pending", null)]);
    const { project_key, revision, resolution_id, resolution } = body;
    const bodies = resolutionBodies(resolution_id);
    expect([new Set(bodies).size, JSON.parse(bodies[0]!)]).toEqual([
      1,
      {
        replica_id: replicaId,
        expected_broker_id: upstreamBrokerId,
        lot_resolution: { project_key, conflict_id: conflict, revision, resolution_id, resolution },
      },
    ]);

    expect(await resolveAt(replica, body)).toEqual(pendingAnswer(body, true));
    expect(await refusedHere({ ...body, resolution_id: randomUUID() })).toEqual([409, "lot_resolution_pending"]);
    expect(await refusedHere({ ...body, revision: revision + 1 })).toEqual([409, "lot_resolution_reused"]);
    expect(await waiting()).toEqual([waitingEntry(body, "pending", null)]);

    relayAnswer = null;
    await until("the lot leaves its conflict", () => conflictOf(lot) === null);
    await until("the resolved lot arrives", () => lotRow(replica, lot)?.name === "settled" && places(card)[0]![0] === null);
    await caughtUp(lot);

    expect([proposalOf(lot), stateOf(lot)!.base, stateOf(lot)!.remote, places(card)]).toEqual([
      null,
      { kind: "known", upstream_rev: upstreamRev(lot), snapshot: expect.objectContaining({ name: "settled", members: [] }) },
      null,
      [[null, null]],
    ]);
    expect(await waiting()).toEqual([]);
    expect(rows(upstream, "SELECT resolution_id FROM roadmap_sync_conflicts WHERE conflict_id = ?", conflict)).toEqual([
      { resolution_id },
    ]);
    expect(new Set(resolutionBodies(resolution_id)).size).toBe(1);
  },
  SLOW
);

test(
  "a branch that took a card to the default queue is composed by the Deck from the real detail, adopted at the principal, and followed by the replica",
  async () => {
    forgetGestures();
    const { lot, cards } = await adoptedLot("taken to the default queue", "kept in the lot");
    const [moved, kept] = cards as [string, string];
    await gesture("move", { ids: [moved], from: lot, to: "default" });
    await gesture("rename", { lot_id: lot, name: "ours" });
    sql(upstream, "UPDATE roadmap_lots SET name = 'theirs' WHERE id = ?", lot);
    sendLots();
    await drained();
    const conflict = conflictOf(lot)!;
    await until("the summary of the conflict arrives", () => replicaHasConflict(conflict));
    const ranked = await upstreamCard("ranked by the principal meanwhile");
    sql(upstream, "UPDATE roadmap_items SET lot_id = 'default', queue = 1 WHERE id = ?", ranked);
    sql(upstream, "UPDATE roadmap_queue_state SET rev = rev + 1 WHERE project_key = ? AND lot_id = 'default'", PK);

    const composeNow = async () => {
      const read = readLotConflictDetailAnswer(await conflictsHere({ conflict_id: conflict }), PK, conflict);
      if (read.kind !== "read") throw new Error(`the detail is ${read.kind}`);
      const model = lotConflictModel(read.input, read.effects);
      const choices = lotConflictChoices(model);
      const held = rows<{ id: string; lot_id: string | null; status: string; inactive: number }>(
        replica,
        "SELECT id, lot_id, status, inactive FROM roadmap_items WHERE project_key = ?",
        PK
      );
      const composed = composeLotResolution({
        input: read.input,
        model,
        choices,
        choice: { kind: "adopt", branch: 0 },
        cards: new Map(
          held.map((row) => [row.id, { lot_id: row.lot_id, terminal: row.status === "done" || row.status === "archived", inactive: row.inactive === 1 }])
        ),
        broker_id: read.broker_id,
        seen: { revision: read.input.revision, facts_seq: read.effects.kind === "read" ? read.effects.effects.facts_seq : null },
      });
      if (!composed.ok) throw new Error(JSON.stringify(composed.refusal));
      return { read, choices, composed };
    };

    const first = await composeNow();
    expect(first.read.input.branches).toMatchObject([{ proposal: "replayed", queue: { entering: [moved], leaving: [] } }]);
    const served = first.read.input.default_queue;
    expect([served?.rev, served?.waves.flat().includes(ranked), served?.waves.flat().includes(moved)]).toEqual([
      first.read.input.default_queue_rev,
      true,
      false,
    ]);
    expect(first.choices.adopt[0]!.refused).toEqual([]);
    expect(first.composed.body.resolution.ops).toEqual([{ op: "move_members", ids: [moved], from: lot, to: "default" }]);

    sql(upstream, "UPDATE roadmap_queue_state SET rev = rev + 1 WHERE project_key = ? AND lot_id = 'default'", PK);
    const stale = first.composed.body as unknown as Answer;
    expect((await resolveAt(replica, stale))[0]).toBe(200);
    await until("the principal's refusal is shown", () => holds(replica, "roadmap_lot_pending_resolutions", "refused IS NOT NULL AND conflict_id", conflict));
    expect([await waiting(), conflictOf(lot), lotRow(upstream, lot)?.name]).toEqual([[waitingEntry(stale, "refused", "lot_resolution_stale")], conflict, "theirs"]);

    const { composed } = await composeNow();
    expect(composed.body.resolution.lots).toContainEqual({ lot_id: "default", expected_upstream_rev: first.read.input.default_queue_rev + 1 });
    const [status] = await resolveAt(replica, composed.body as unknown as Answer);
    expect(status).toBe(200);
    await until("the lot leaves its conflict", () => conflictOf(lot) === null);
    const placeOf = (broker: TestBroker, id: string) =>
      rows(broker, "SELECT lot_id, queue FROM roadmap_items WHERE id = ?", id);
    await until("the replica follows the principal", () => lotRow(replica, lot)?.name === "ours" && placeOf(replica, moved)[0]?.lot_id === "default");
    await caughtUp(lot);

    expect([lotRow(upstream, lot)?.name, placeOf(upstream, moved), placeOf(replica, moved), upstreamMembers(lot).map((one) => one.id)]).toEqual([
      "ours",
      [{ lot_id: "default", queue: null }],
      [{ lot_id: "default", queue: null }],
      [kept],
    ]);
    expect(rows(upstream, "SELECT resolution_id FROM roadmap_sync_conflicts WHERE conflict_id = ?", conflict)).toEqual([
      { resolution_id: composed.body.resolution_id },
    ]);
  },
  SLOW
);

test(
  "a branch that ranks the default queue is composed by the Deck, adopted at the principal, and leaves the same queue on both brokers",
  async () => {
    forgetGestures();
    const { lot, cards } = await adoptedLot("taken to the default queue", "kept in the lot");
    const [moved, kept] = cards as [string, string];
    const [fresh] = (await pulledCards("enters the default queue ranked")) as [string];
    const queue = [await queuedUpstream(1001), await queuedUpstream(1002), await queuedUpstream(1003)];
    const [first, second, last] = queue as [string, string, string];

    await whileCutOff(async () => {
      await gesture("move", { ids: [moved], from: lot, to: "default" });
      // The last queued card goes ahead of the first, and a card no lot held joins the wave of the first.
      await post(replica, "/roadmap/upsert", { project_key: PK, id: last, queue: 1000, by: "offline-seeder" });
      await post(replica, "/roadmap/upsert", { project_key: PK, id: fresh, queue: 1001, by: "offline-seeder" });
      await gesture("rename", { lot_id: lot, name: "ours" });
    });
    sql(upstream, "UPDATE roadmap_lots SET name = 'theirs' WHERE id = ?", lot);
    sendLots();
    await drained();
    const conflict = conflictOf(lot)!;
    await until("the summary of the conflict arrives", () => replicaHasConflict(conflict));

    const read = readLotConflictDetailAnswer(await conflictsHere({ conflict_id: conflict }), PK, conflict);
    if (read.kind !== "read") throw new Error(`the detail is ${read.kind}`);
    const model = lotConflictModel(read.input, read.effects);
    const choices = lotConflictChoices(model);
    const held = rows<{ id: string; lot_id: string | null; status: string; inactive: number }>(
      replica,
      "SELECT id, lot_id, status, inactive FROM roadmap_items WHERE project_key = ?",
      PK
    );
    const composed = composeLotResolution({
      input: read.input,
      model,
      choices,
      choice: { kind: "adopt", branch: 0 },
      cards: new Map(
        held.map((row) => [row.id, { lot_id: row.lot_id, terminal: row.status === "done" || row.status === "archived", inactive: row.inactive === 1 }])
      ),
      broker_id: read.broker_id,
      seen: { revision: read.input.revision, facts_seq: read.effects.kind === "read" ? read.effects.effects.facts_seq : null },
    });
    if (!composed.ok) throw new Error(JSON.stringify(composed.refusal));

    expect(choices.adopt[0]!.refused).toEqual([]);
    expect(read.input.branches).toMatchObject([
      {
        proposal: "replayed",
        queue: {
          entering: sortedIds(moved, fresh),
          leaving: [],
          ranks: [
            { op: "place", ids: [last], before: first },
            { op: "join", ids: [fresh], anchor: first },
          ],
        },
      },
    ]);
    const ops = (composed.body.resolution as { ops: Answer[] }).ops;
    expect(ops.slice(2)).toEqual([
      { op: "place", ids: [last], before: first, lot_id: "default" },
      { op: "join", ids: [fresh], anchor: first, lot_id: "default" },
    ]);
    expect(ops.slice(0, 2)).toEqual(
      expect.arrayContaining([
        { op: "move_members", ids: [moved], from: lot, to: "default" },
        { op: "move_members", ids: [fresh], from: null, to: "default" },
      ])
    );

    const [status] = await resolveAt(replica, composed.body as unknown as Answer);
    expect(status).toBe(200);
    await until("the lot leaves its conflict", () => conflictOf(lot) === null);
    const ranked = [...queue, moved, fresh];
    const here = (broker: TestBroker) =>
      Object.fromEntries(
        ranked.map((id) => [id, rows(broker, "SELECT lot_id, queue FROM roadmap_items WHERE id = ?", id)[0]])
      ) as Record<string, { lot_id: string | null; queue: number | null }>;
    await until("the replica follows the principal", () => JSON.stringify(here(replica)) === JSON.stringify(here(upstream)));
    await caughtUp(lot);

    const queued = here(upstream);
    expect(here(replica)).toEqual(queued);
    expect([queued[last]!.queue! < queued[first]!.queue!, queued[fresh]!.queue, queued[first]!.queue! < queued[second]!.queue!]).toEqual([
      true,
      queued[first]!.queue,
      true,
    ]);
    expect(rows(upstream, "SELECT lot_id FROM roadmap_items WHERE id = ?", kept)).toEqual([{ lot_id: lot }]);
  },
  SLOW
);

test(
  "the upstream's answer alone shows no conflict resolved: only a pulled summary does",
  async () => {
    const { lot, conflict } = await conflicted();
    const body = await decided(conflict);
    try {
      relayAnswer = () =>
        Response.json({
          resolution_id: body.resolution_id,
          conflict_id: conflict,
          outcome: "resolved",
          broker_id: upstreamBrokerId,
          lots: [],
          items: [],
          replayed: false,
        });

      await resolveAt(replica, body);
      await until("the decision is settled", () => resolutionBodies(body.resolution_id).length === 1);
      await furtherPulls(3);

      expect([await waiting(), conflictOf(lot), proposalOf(lot)?.name, lotRow(replica, lot)?.name]).toEqual([
        [],
        conflict,
        "ours",
        "ours",
      ]);
      expect((await conflictsHere()).lot_conflicts).toContainEqual(expect.objectContaining({ conflict_id: conflict, state: "open" }));
      expect(resolutionBodies(body.resolution_id).length).toBe(1);
    } finally {
      forgetResolutions();
    }
  },
  SLOW
);

test(
  "an answer that settles nothing leaves the decision pending",
  async () => {
    const { conflict } = await conflicted();
    const body = await decided(conflict);
    const resolved = { resolution_id: body.resolution_id, conflict_id: conflict, outcome: "resolved", lots: [], items: [] };
    const bound = () => ({ broker_id: upstreamBrokerId });
    try {
      for (const [what, status, answer] of [
        ["a failure", 500, bound()],
        ["a success of another broker", 200, { ...resolved, broker_id: "broker-somebody-else" }],
        ["a success naming no broker", 200, resolved],
        ["a success for another resolution", 200, { ...resolved, ...bound(), resolution_id: randomUUID() }],
        ["a refusal of another broker", 409, { code: "lot_conflict_stale", broker_id: "broker-somebody-else" }],
        ["a mismatch", 409, { code: "lot_broker_mismatch", broker_id: "broker-somebody-else" }],
        ["an upstream with offline lots off", 400, { code: "lot_offline_unsupported", ...bound() }],
        ["a refused credential", 401, { error: "unauthorized" }],
        ["a refusal with no code", 404, bound()],
      ] as [string, number, Answer][]) {
        sql(replica, "DELETE FROM roadmap_lot_pending_resolutions");
        const sent = { ...body, resolution_id: randomUUID() };
        relayAnswer = (request) =>
          Response.json(
            "resolution_id" in answer && what !== "a success for another resolution"
              ? { ...answer, resolution_id: request.lot_resolution.resolution_id }
              : answer,
            { status }
          );
        await resolveAt(replica, sent);
        await sentTimes(sent.resolution_id, 2);
        expect([what, await waiting()]).toEqual([what, [waitingEntry(sent, "pending", null)]]);
      }
    } finally {
      forgetResolutions();
    }
  },
  SLOW
);

test(
  "a refusal of the upstream is shown with its code, sent no further, and gives way to the next decision",
  async () => {
    const { lot, conflict } = await conflicted();
    const body = await decided(conflict);
    const stale = { ...body, revision: body.revision + 1, resolution_id: randomUUID() };
    const refused = () => until("the refusal is shown", () => holds(replica, "roadmap_lot_pending_resolutions", "refused IS NOT NULL AND conflict_id", conflict));

    await resolveAt(replica, stale);
    await refused();
    await furtherPulls(3);

    expect([await waiting(), resolutionBodies(stale.resolution_id).length, conflictOf(lot)]).toEqual([
      [waitingEntry(stale, "refused", "lot_conflict_stale")],
      1,
      conflict,
    ]);
    expect(await resolveAt(replica, stale)).toEqual(pendingAnswer(stale));
    await refused();
    expect(resolutionBodies(stale.resolution_id).length).toBe(2);

    relayAnswer = () => Response.json({ error: "too large" }, { status: 413 });
    const large = { ...body, resolution_id: randomUUID() };
    expect(await resolveAt(replica, large)).toEqual(pendingAnswer(large));
    await refused();
    expect(await waiting()).toEqual([waitingEntry(large, "refused", "lot_resolution_too_large")]);

    relayAnswer = null;
    expect(await resolveAt(replica, body)).toEqual(pendingAnswer(body));
    await until("the lot leaves its conflict", () => conflictOf(lot) === null);
    await until("nothing waits", () => !holds(replica, "roadmap_lot_pending_resolutions", "conflict_id", conflict));
  },
  SLOW
);

test(
  "a conflict resolved on the upstream by another path releases its lot, and the decision waiting here is shown refused",
  async () => {
    const { lot, conflict } = await conflicted();
    const body = await decided(conflict);
    try {
      relayAnswer = later;
      await resolveAt(replica, body);

      expect((await resolveAt(upstream, await decided(conflict, upstream)))[0]).toBe(200);
      await until("the lot leaves its conflict", () => conflictOf(lot) === null);
      await caughtUp(lot);
      expect([proposalOf(lot), lotRow(replica, lot)?.name, await waiting()]).toEqual([
        null,
        "settled",
        [waitingEntry(body, "pending", null)],
      ]);

      relayAnswer = null;
      await until("the refusal is shown", () => holds(replica, "roadmap_lot_pending_resolutions", "refused IS NOT NULL AND conflict_id", conflict));
      expect(await waiting()).toEqual([waitingEntry(body, "refused", "lot_conflict_stale")]);
    } finally {
      forgetResolutions();
    }
  },
  SLOW
);

test(
  "a lot whose conflict closes without moving it takes the upstream state set aside as its base",
  async () => {
    const { lot, conflict } = await conflicted();
    await until("the upstream state is set aside", () => stateOf(lot)!.remote?.upstream_rev === upstreamRev(lot));

    sql(upstream, "UPDATE roadmap_sync_conflicts SET resolution_id = 'resolved-elsewhere' WHERE conflict_id = ?", conflict);
    await until("the lot leaves its conflict", () => conflictOf(lot) === null);
    await furtherPulls(2);

    expect([proposalOf(lot), stateOf(lot)!.base, stateOf(lot)!.remote, lotRow(replica, lot)?.name]).toEqual([
      null,
      { kind: "known", upstream_rev: upstreamRev(lot), snapshot: expect.objectContaining({ name: "theirs" }) },
      null,
      "theirs",
    ]);
  },
  SLOW
);

test(
  "a decision waits while the bound upstream is away",
  async () => {
    const { lot, conflict } = await conflicted();
    const body = await decided(conflict);
    rewrite = withoutOfflineLots;
    await furtherPulls(2);

    expect(await resolveAt(replica, body)).toEqual(pendingAnswer(body));
    await furtherPulls(3);
    expect([resolutionBodies(body.resolution_id), await waiting(), conflictOf(lot)]).toEqual([
      [],
      [waitingEntry(body, "pending", null)],
      conflict,
    ]);

    rewrite = null;
    await until("the lot leaves its conflict", () => conflictOf(lot) === null);
    expect(await waiting()).toEqual([]);
  },
  SLOW
);

test(
  "a lot follows a merged conflict to the surviving one, and keeps its proposal while an entry still waits",
  async () => {
    const { lot, card, conflict } = await conflicted();
    const survivor = upstreamConflict(lot, card);
    sql(upstream, "UPDATE roadmap_sync_conflicts SET merged_into = ? WHERE conflict_id = ?", survivor, conflict);
    await until("the lot follows the merge", () => conflictOf(lot) === survivor);
    expect(proposalOf(lot)?.name).toBe("ours");

    try {
      holdLots();
      await gesture("rename", { lot_id: lot, name: "made while held" });
      const base = stateOf(lot)!.base;
      sql(upstream, "UPDATE roadmap_sync_conflicts SET resolution_id = 'resolved-elsewhere' WHERE conflict_id = ?", survivor);
      await until("the lot leaves its conflict", () => conflictOf(lot) === null);
      await furtherPulls(2);

      expect([proposalOf(lot)?.name, stateOf(lot)!.base, lotRow(replica, lot)?.name, journal().length]).toEqual([
        "made while held",
        base,
        "made while held",
        1,
      ]);
    } finally {
      forgetGestures();
      sql(replica, "UPDATE roadmap_lot_sync_state SET local_state = NULL WHERE lot_id = ?", lot);
      sendLots();
    }
  },
  SLOW
);

test(
  "a decision this broker can judge invalid is refused at once, and nothing is recorded or sent",
  async () => {
    const { conflict } = await conflicted();
    const body = await decided(conflict);
    const sent = relayed.filter((one) => one.path === RELAY).length;
    // 501 changes of which neither list alone is past 500.
    const ops = Array.from({ length: 201 }, (_, n) => ({ op: "remove", lot_id: "lot-0", ids: [`card-${n}`] }));
    const renames = Array.from({ length: 300 }, (_, n) => ({ op: "rename", lot_id: `lot-${n}`, name: "renamed" }));

    for (const [over, status, code] of [
      [{ route: RELAY }, 403, "lot_resolution_misbound"],
      [{ broker_id: upstreamBrokerId }, 403, "lot_resolution_misbound"],
      [{ revision: 0 }, 400, "lot_resolution_invalid"],
      [{ resolution_id: "short" }, 400, "lot_resolution_invalid"],
      [{ conflict_id: "" }, 400, "lot_resolution_invalid"],
      [{ project_key: PK.toUpperCase() }, 400, "lot_resolution_invalid"],
      [{ resolution: { ...body.resolution, extra: true } }, 400, "lot_resolution_invalid"],
      [{ resolution: { ...body.resolution, meta: renames, ops } }, 400, "lot_resolution_invalid"],
    ] as [Answer, number, string][]) {
      expect([over, await refusedHere({ ...body, ...over })]).toEqual([over, [status, code]]);
    }
    const unsigned = await fetch(`${replica.url}/roadmap/sync/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ ...body, by: "offline-seeder" }),
    });
    expect([unsigned.status, ((await unsigned.json()) as Answer).code]).toEqual([403, "lot_resolution_unproven"]);
    // Sent by hand: the broker closes on an oversize body, which `fetch` may report as a reset.
    const wide = await chunkedImport(replica, JSON.stringify(deckAuthored(body, "/roadmap/sync/resolve")).padEnd(2_097_153), "/roadmap/sync/resolve");
    expect([/^HTTP\/1\.1 (\d{3})/.exec(wide)?.[1], /"code":"([a-z_]+)"/.exec(wide)?.[1]]).toEqual([
      "413",
      "lot_resolution_too_large",
    ]);
    await furtherPulls(2);

    expect([await waiting(), relayed.filter((one) => one.path === RELAY).length]).toEqual([[], sent]);
  },
  SLOW
);

test(
  "a card conflict is not resolved while the stored upstream rows may come from another broker",
  async () => {
    const card = await upstreamCard("diverged before the upstream changed");
    await until("the card arrives", () => replicaHasCard(card));
    refusedPushes.add(card);
    sql(replica, "UPDATE roadmap_items SET title = 'mine' WHERE id = ?", card);
    sql(upstream, "UPDATE roadmap_items SET title = 'theirs' WHERE id = ?", card);
    await until("the card is in conflict", () => holds(replica, "roadmap_items", "sync_state = 'conflict' AND id", card));
    rewrite = (answer) => void (answer.broker_id = "broker-somebody-else");
    await until("the foreign page is seen", () => meta(replica, "lot_foreign_rows") === "1");

    for (const choice of ["remote", "local", "merge_reopen"]) {
      expect([choice, await refusedHere({ id: card, choice })]).toEqual([choice, [409, "lot_upstream_foreign"]]);
    }
    expect(placed(card)?.title).toBe("mine");

    rewrite = null;
    await until("the bound upstream is read whole again", () => meta(replica, "lot_foreign_rows") === "0");
    expect((await resolveAt(replica, { id: card, choice: "remote" }))[0]).toBe(200);
    expect(placed(card)?.title).toBe("theirs");
    refusedPushes.clear();
  },
  SLOW
);

test(
  "with the flag off a replica records no lot resolution, serves no lot conflict and refuses no card resolution",
  async () => {
    const body = {
      target: "lot_conflict",
      route: "/roadmap/sync/resolve",
      broker_id: meta(plain, "broker_id"),
      project_key: PK,
      conflict_id: "conflict-unread",
      revision: 1,
      resolution_id: randomUUID(),
      resolution: { lots: [], meta: [], ops: [] },
    };
    expect(await resolveAt(plain, body)).toEqual([400, { error: "id is required" }]);
    expect(await resolveAt(plain, { ...body, padding: "x".repeat(2_097_152) })).toEqual([400, { error: "id is required" }]);
    expect(Object.keys(await conflictsHere({}, plain))).toEqual(["items"]);
    expect(Object.keys(await conflictsHere({ conflict_id: "conflict-unread" }, plain))).toEqual(["items"]);
    expect(Object.keys(await syncStatus(plain))).not.toContain("lot_offline");

    const card = await upstreamCard("arbitrated with the flag off");
    await until("the card reaches the unflagged replica", () => holds(plain, "roadmap_items", "id", card));
    try {
      sql(plain, "UPDATE roadmap_items SET sync_state = 'conflict', sync_remote = NULL WHERE id = ?", card);
      sql(plain, "INSERT INTO roadmap_sync_meta (key, value) VALUES ('lot_foreign_rows', '1')");
      expect(await resolveAt(plain, { id: card, choice: "remote" })).toEqual([
        409,
        { error: "the stored upstream row is unreadable, cannot resolve" },
      ]);
    } finally {
      sql(plain, "DELETE FROM roadmap_sync_meta WHERE key = 'lot_foreign_rows'");
      sql(plain, "UPDATE roadmap_items SET sync_state = 'clean' WHERE id = ?", card);
    }
    expect(rows(plain, "SELECT COUNT(*) AS n FROM roadmap_lot_pending_resolutions")).toEqual([{ n: 0 }]);
  },
  SLOW
);

async function linkedReplica() {
  const link = { cut: false, refused: 0, sent: [] as { path: string; body: string }[] };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "POST" ? await req.text() : undefined;
      if (link.cut) {
        link.refused += 1;
        return Response.json({ error: "cut off for a test" }, { status: 503 });
      }
      link.sent.push({ path: url.pathname, body: body ?? "" });
      return fetch(`${upstream.url}${url.pathname}${url.search}`, {
        method: req.method,
        headers: { "content-type": "application/json", authorization: req.headers.get("authorization") ?? "" },
        body,
      });
    },
  });
  const env = { ...replicaEnv(), CLAUDE_PEERS_BROKER_URL: `http://127.0.0.1:${server.port}`, CLAUDE_PEERS_LOT_OFFLINE: "1" };
  const first = await startBroker(env).catch((error: unknown) => {
    server.stop(true);
    throw error;
  });
  let broker = first;
  return {
    link,
    get broker() {
      return broker;
    },
    /** Returns once two requests met the outage, so that no pass begun before it is still on its way. */
    async cutOff() {
      const seen = link.refused;
      link.cut = true;
      await until("two requests meet the outage", () => link.refused >= seen + 2);
    },
    reconnect() {
      link.cut = false;
    },
    async restart() {
      broker.proc.kill();
      await reachedWithin(broker.proc.exited, "the killed replica exits before its restart");
      broker = { ...(await startBroker({ ...env, CLAUDE_PEERS_DB: first.dbPath })), dbPath: first.dbPath };
    },
    async stop() {
      try {
        await reachedWithin(stopBroker(broker), "the replica of its own stops");
        if (broker !== first) await reachedWithin(stopBroker(first), "the folder of its first process is removed");
      } finally {
        server.stop(true);
      }
    },
  };
}

const gestureAt = async (at: TestBroker, route: string, body: Record<string, unknown>): Promise<Answer> =>
  post(at, lotRoute(route), await signedGesture(at, route, body));

const closeRunAt = async (at: TestBroker, lot: string, open: string[]) =>
  post(
    at,
    "/roadmap/lot/execution/close",
    await lotAuthored(at, "/roadmap/lot/execution/close", { project_key: PK, lot_id: lot, expected_epoch: 1, confirm_card_ids: open })
  );

const conflictAt = (at: TestBroker, lot: string): string | null =>
  rows<{ conflict_id: string | null }>(at, "SELECT conflict_id FROM roadmap_lot_sync_state WHERE lot_id = ?", lot)[0]?.conflict_id ??
  null;
const lotNameAt = (at: TestBroker, lot: string) =>
  rows<{ name: string }>(at, "SELECT name FROM roadmap_lots WHERE id = ?", lot)[0]?.name;
const cardLotAt = (at: TestBroker, card: string) =>
  rows<{ lot_id: string | null }>(at, "SELECT lot_id FROM roadmap_items WHERE id = ?", card)[0]?.lot_id;
const openRunsAt = (at: TestBroker, lot: string) =>
  rows(at, "SELECT execution_ref FROM roadmap_lot_executions WHERE lot_id = ? AND state <> 'closed'", lot);
const unsharedAt = (at: TestBroker) => [
  rows(at, "SELECT mutation_id FROM roadmap_queue_outbox ORDER BY seq"),
  rows(at, "SELECT fact_id FROM roadmap_lot_facts WHERE written_here = 1 AND shared = 0 ORDER BY seq"),
];
const allShared = (at: TestBroker) => unsharedAt(at).every((list) => list.length === 0);

test(
  "a lot run on both sides of an outage keeps both runs, one decision settles it for good, and a replica back later gets a conflict of its own",
  async () => {
    const away = await linkedReplica();
    const opened = [away];
    try {
      const late = await linkedReplica();
      opened.push(late);
      const lot = upstreamLot();
      const a = await upstreamMember("run on both sides", lot, 1);
      const b = await upstreamMember("run away alone", lot, 2);
      const c = await upstreamMember("left waiting", lot, 3);
      const [d, e] = [await upstreamCard("composed away"), await upstreamCard("composed at the office")];
      for (const { broker } of [away, late]) {
        await rankedOn(broker, lot, [a, b, c]);
        await until("a replica adopts the base of the lot", () =>
          rows<{ base: string | null }>(broker, "SELECT base FROM roadmap_lot_sync_state WHERE lot_id = ?", lot).some(
            (row) => row.base !== null && (JSON.parse(row.base) as Answer).snapshot?.members.length === 3
          )
        );
        await until("a replica holds the loose cards", () => [d, e].every((id) => holds(broker, "roadmap_items", "id", id)));
      }
      const awayWorld = { lot, cards: [a, b, c], ...(await leadOn(away.broker)) };
      const officeWorld = { lot, cards: [a, b, c], ...(await leadOn(upstream)) };

      await away.cutOff();
      await late.cutOff();
      const awayLot = (await gestureAt(away.broker, "create", { name: "made away" })).lot.id as string;
      await gestureAt(away.broker, "move", { ids: [d], from: null, to: awayLot });
      const officeLot = (await gestureAt(upstream, "create", { name: "made at the office" })).lot.id as string;
      await gestureAt(upstream, "move", { ids: [e], from: null, to: officeLot });
      await gestureAt(away.broker, "rename", { lot_id: lot, name: "named away" });
      await gestureAt(upstream, "rename", { lot_id: lot, name: "named at the office" });
      await gestureAt(late.broker, "rename", { lot_id: lot, name: "named late" });
      for (const [at, world, ids, epoch] of [
        [away.broker, awayWorld, [a], null],
        [away.broker, awayWorld, [b], 1],
        [upstream, officeWorld, [a], null],
      ] as const) {
        const sent = await sendCards(at, world, [...ids], epoch);
        expect(sent.body.delivery, JSON.stringify(sent.body)).toBe("sent");
      }
      await closeRunAt(away.broker, lot, [a, b]);
      await closeRunAt(upstream, lot, [a]);

      // A status request turns the settlements still waiting into facts, so that the two readings compare.
      await syncStatus(away.broker);
      const kept = unsharedAt(away.broker);
      expect(kept.map((list) => list.length > 0), "both journal entries and facts wait to be shared").toEqual([true, true]);
      await away.restart();
      await away.cutOff();
      expect(unsharedAt(away.broker), "a restart keeps the journal and the facts not yet shared").toEqual(kept);

      const workMessages = () =>
        [
          [upstream, officeWorld.lead.instance_token],
          [away.broker, awayWorld.lead.instance_token],
        ].map(([at, token]) => rows(at as TestBroker, "SELECT id FROM messages WHERE to_token = ? ORDER BY id", token as string));
      const written = workMessages();
      expect(written.map((list) => list.length), "each send wrote its lead one message").toEqual([1, 2]);

      away.reconnect();
      await until("the restarted replica shares its journal and its facts", () => allShared(away.broker));
      await until("the lot is held in a conflict", () => conflictAt(away.broker, lot) !== null);
      const held = conflictAt(away.broker, lot)!;
      const detail = await principalDetail(held);
      expect(detail.lot_ids, "the conflict is about this lot alone").toEqual([lot]);
      expect(
        (detail.effects.executions as Answer[])
          .map((run) => [run.origin_broker_id as string, (run.sends as Answer[]).map((send) => send.card_id as string).sort()])
          .sort(),
        "the principal keeps both real sends of the card, one in each run"
      ).toEqual([[upstreamBrokerId, [a]], [meta(away.broker, "broker_id")!, sortedIds(a, b)]].sort());
      expect(
        rows(
          upstream,
          "SELECT origin_broker_id FROM roadmap_lot_facts WHERE lot_id = ? AND kind = 'send' AND json_extract(payload, '$.card_id') = ?",
          lot,
          a
        )
          .map((row) => row.origin_broker_id as string)
          .sort(),
        "the principal stores a send of the card from each side"
      ).toEqual(sortedIds(upstreamBrokerId, meta(away.broker, "broker_id")!));
      await until(
        "each side gets what the other composed",
        () =>
          cardLotAt(upstream, d) === awayLot &&
          lotNameAt(upstream, awayLot) === "made away" &&
          cardLotAt(away.broker, e) === officeLot &&
          lotNameAt(away.broker, officeLot) === "made at the office"
      );

      await until("the summary of the conflict arrives", () => holds(away.broker, "roadmap_lot_upstream_conflicts", "conflict_id", held));
      const decision = await decided(held, away.broker);
      expect(await resolveAt(away.broker, decision)).toEqual(pendingAnswer(decision));
      await until(
        "the lot leaves its conflict as decided",
        () => conflictAt(away.broker, lot) === null && lotNameAt(away.broker, lot) === "settled"
      );
      const decidedConflict = () =>
        rows(upstream, "SELECT revision, resolution_id FROM roadmap_sync_conflicts WHERE conflict_id = ?", held);
      const settled = decidedConflict();
      expect(settled).toEqual([expect.objectContaining({ resolution_id: decision.resolution_id })]);

      await until(
        "nothing is left to share",
        () => allShared(away.broker) && rows(away.broker, "SELECT 1 FROM roadmap_lot_pending_resolutions").length === 0
      );
      const facts = () => rows(upstream, "SELECT fact_id FROM roadmap_lot_facts WHERE lot_id = ? ORDER BY seq", lot);
      const factsHeld = facts();
      await away.cutOff();
      const mark = away.link.sent.length;
      away.reconnect();
      await until(
        "the replica passes again",
        () => away.link.sent.slice(mark).filter((sent) => sent.path === "/roadmap/sync/pull").length >= 3
      );
      expect(
        away.link.sent
          .slice(mark)
          .filter(({ path, body }) => path === QUEUE_DELTA || path === RELAY || (path === "/roadmap/sync/push" && body.includes('"facts"')))
          .map((sent) => sent.path),
        "back again, the replica sends nothing of its lot work a second time"
      ).toEqual([]);

      late.reconnect();
      await until("the late replica sends its stale gesture", () => unsharedAt(late.broker)[0]!.length === 0);
      expect(lotNameAt(upstream, lot), "the principal keeps the decided name over the stale one").toBe("settled");
      await until("the late replica learns where its gesture went", () => conflictAt(late.broker, lot) !== null);
      const own = conflictAt(late.broker, lot)!;
      expect(own, "the stale gesture opens a conflict of its own").not.toBe(held);
      expect(decidedConflict(), "the decided conflict stays decided").toEqual(settled);
      expect((await principalDetail(own)).branches.length, "the new conflict holds the late gesture alone").toBe(1);
      expect([upstream, away.broker, late.broker].flatMap((at) => openRunsAt(at, lot)), "no closed run comes back").toEqual([]);
      expect(facts(), "no run and no send is added to the lot").toEqual(factsHeld);
      expect(workMessages(), "no work message is written again").toEqual(written);
    } finally {
      await Promise.all(opened.map((replicaOfItsOwn) => replicaOfItsOwn.stop()));
    }
  },
  SLOW
);

// --- The lot facts this replica wrote, sent to the bound upstream ---

const sentSeq = (): number => Number(meta(replica, "lot_facts_sent_seq") ?? "0");
const holdFacts = (): void => void (factsAnswer = later);
const pushesOf = (...facts: string[]) =>
  factPushes.filter((push) => facts.some((fact) => (push.facts as Answer[]).some((sent) => sent.fact_id === fact)));
const upstreamHolds = (fact: string) => holds(upstream, "roadmap_lot_facts", "fact_id", fact);
const replicaLog = () => readFileSync(join(replica.env.CLAUDE_PEERS_LOG_DIR!, "broker.log"), "utf8");
const factIds = (push: Answer): string[] => (push.facts as Answer[]).map((fact) => fact.fact_id);

interface OwnFact {
  lot: string;
  ref: string;
  fact: string;
  seq: number;
}

/** A settlement this replica wrote as a fact, whose execution is one of its own. */
async function ownFact(): Promise<OwnFact> {
  const { lot, ref } = waitingSend();
  sql(replica, "UPDATE roadmap_lot_dispatched SET settled_at = ?, settled_as = 'removed' WHERE lot_id = ?", CLOSED_AT, lot);
  const written = () =>
    rows<{ fact_id: string; seq: number }>(
      replica,
      "SELECT fact_id, seq FROM roadmap_lot_facts WHERE execution_ref = ? AND written_here = 1",
      ref
    );
  await until("the settlement is written", () => written().length === 1);
  return { lot, ref, fact: written()[0]!.fact_id, seq: written()[0]!.seq };
}

const forgetOwnFact = ({ lot, ref }: OwnFact): void => {
  forgetWaitingSend(lot, ref);
  sql(upstream, "DELETE FROM roadmap_lot_facts WHERE lot_id = ?", lot);
};

test(
  "a fact written here goes to the bound upstream, which holds it as relayed, and the sent cursor passes it",
  async () => {
    const own = await ownFact();
    try {
      await until("the upstream holds the fact", () => upstreamHolds(own.fact));
      await until("the cursor passes it", () => sentSeq() >= own.seq);

      expect(pushesOf(own.fact)[0]).toMatchObject({ replica_id: replicaId, expected_broker_id: upstreamBrokerId });
      expect(
        rows(upstream, "SELECT replica_id, written_here, origin_broker_id FROM roadmap_lot_facts WHERE fact_id = ?", own.fact)
      ).toEqual([{ replica_id: replicaId, written_here: 0, origin_broker_id: meta(replica, "broker_id") }]);
    } finally {
      forgetOwnFact(own);
    }
  },
  SLOW
);

const named = (push: Answer, over: Answer = {}): Answer => ({
  broker_id: upstreamBrokerId,
  accepted: factIds(push),
  replayed: [],
  diverged: [],
  ...over,
});

test.each<[string, (push: Answer) => Response]>([
  ["names no broker", (push) => Response.json({ accepted: factIds(push), replayed: [], diverged: [] })],
  ["names another broker", (push) => Response.json(named(push, { broker_id: "broker-somebody-else" }))],
  ["leaves a sent fact out of its three lists", (push) => Response.json(named(push, { accepted: [] }))],
  [
    "is a 409 lot_conflict_full",
    () => Response.json({ broker_id: upstreamBrokerId, code: "lot_conflict_full", fact_index: 0, error: "full" }, { status: 409 }),
  ],
  [
    "is a 409 lot_frontier_too_wide",
    () => Response.json({ broker_id: upstreamBrokerId, code: "lot_frontier_too_wide", fact_index: 0, error: "wide" }, { status: 409 }),
  ],
  ["is an outage", later],
])(
  "an answer that %s moves the sent cursor nowhere, the batch goes again, said once for its lot",
  async (_, answer) => {
    holdFacts();
    const own = await ownFact();
    try {
      const cursor = sentSeq();
      factsAnswer = answer;
      await until("the batch is sent three times", () => pushesOf(own.fact).length >= 3);

      expect([sentSeq(), upstreamHolds(own.fact)]).toEqual([cursor, false]);
      expect(replicaLog().split("\n").filter((line) => line.includes(own.lot)).length, "one trace for the lot").toBe(1);

      factsAnswer = null;
      await until("the cursor passes the fact once the upstream answers", () => sentSeq() >= own.seq);
      expect(upstreamHolds(own.fact)).toBe(true);
    } finally {
      forgetOwnFact(own);
    }
  },
  SLOW
);

test.each(["lot_conflict_full", "lot_frontier_too_wide"])(
  "lots the upstream cannot take yet (%s) let the others go, are tried again after, and are each said once",
  async (code) => {
    holdFacts();
    const full = [await ownFact(), await ownFact()];
    const behind = await ownFact();
    const traces = () =>
      full.map((own) => replicaLog().split("\n").filter((line) => line.includes(`lot facts of lot ${own.lot} not taken`)).length);
    try {
      factsAnswer = (push) => {
        const at = (push.facts as Answer[]).findIndex((fact) => full.some((own) => own.lot === fact.lot_id));
        return at < 0 ? null : Response.json({ broker_id: upstreamBrokerId, error: "refused for a test", code, fact_index: at }, { status: 409 });
      };
      await until("the lot behind the full ones leaves", () => upstreamHolds(behind.fact));
      expect(full.map((own) => upstreamHolds(own.fact))).toEqual([false, false]);

      const sent = full.map((own) => pushesOf(own.fact).length);
      await until("each full lot is tried twice more", () => full.every((own, i) => pushesOf(own.fact).length >= sent[i]! + 2));
      expect(traces()).toEqual([1, 1]);
      expect((await syncStatus()).lot_blocked_facts, "nothing is refused for good").toBeUndefined();

      factsAnswer = null;
      await until("both lots leave once taken", () => full.every((own) => upstreamHolds(own.fact)));
    } finally {
      factsAnswer = null;
      for (const own of [...full, behind]) forgetOwnFact(own);
    }
  },
  SLOW
);

test.each(
  ["lot_conflict_full", "lot_frontier_too_wide"].flatMap((code): [string, string, object][] => [
    [code, "with a negative fact_index", { fact_index: -1 }],
    [code, "with a fraction for fact_index", { fact_index: 1.5 }],
    [code, "with a string for fact_index", { fact_index: "1" }],
    [code, "with the length of the batch for fact_index", { fact_index: 2 }],
    [code, "naming no broker", { fact_index: 0, broker_id: undefined }],
    [code, "from another broker", { fact_index: 0, broker_id: "broker-somebody-else" }],
  ])
)(
  "no lot is left out after a %s 409 %s",
  async (code, _, over) => {
    holdFacts();
    const one = await ownFact();
    const two = await ownFact();
    try {
      const from = factPushes.length;
      factsAnswer = () => Response.json({ broker_id: upstreamBrokerId, error: "refused for a test", code, ...over }, { status: 409 });
      await until("the pair is sent three more times", () => factPushes.length >= from + 3);

      const sent = factPushes.slice(from).map(factIds);
      expect(sent).toEqual(sent.map(() => [one.fact, two.fact]));
    } finally {
      factsAnswer = null;
      forgetOwnFact(one);
      forgetOwnFact(two);
    }
  },
  SLOW
);

test(
  "a held lot keeps no lot of the same id in another project here",
  async () => {
    holdFacts();
    const held = waitingSend();
    const twin = "github.com/vocsap/replica-offline-twin";
    try {
      refuseClaims(held.lot);
      claimAndSettle(held.lot);
      await until("the settlement is written past the refused claim", () => factKinds(replica, held.lot).length === 1);
      const [fact] = seedOwnFacts(1, "send", 0, held.lot) as [string];
      sql(replica, "UPDATE roadmap_lot_facts SET project_key = ? WHERE fact_id = ?", twin, fact);

      factsAnswer = null;
      await until("the fact of the other project leaves", () => upstreamHolds(fact));
      expect(rows(upstream, "SELECT project_key FROM roadmap_lot_facts WHERE lot_id = ?", held.lot)).toEqual([{ project_key: twin }]);
    } finally {
      factsAnswer = null;
      forgetSeededFacts();
      forgetRefusedLot(held);
    }
  },
  SLOW
);

test(
  "a receipt placing the first of two facts only leaves the cursor where it was, the pair going again",
  async () => {
    holdFacts();
    const one = await ownFact();
    const two = await ownFact();
    try {
      const cursor = sentSeq();
      factsAnswer = (push) => Response.json(named(push, { accepted: [factIds(push)[0]] }));
      await until("the pair is sent three times", () => pushesOf(two.fact).length >= 3);

      expect(sentSeq()).toBe(cursor);
      expect(pushesOf(two.fact).at(-1)!.facts.map((fact: Answer) => fact.fact_id)).toEqual([one.fact, two.fact]);
    } finally {
      factsAnswer = null;
      forgetOwnFact(one);
      forgetOwnFact(two);
    }
  },
  SLOW
);

test(
  "a fact the upstream replays, or holds with another content, lets the cursor pass: the principal keeps the conflict",
  async () => {
    holdFacts();
    const one = await ownFact();
    const two = await ownFact();
    try {
      factsAnswer = (push) => {
        const [first, ...others] = factIds(push);
        return Response.json(
          named(push, {
            accepted: [],
            replayed: [first],
            diverged: others.map((fact_id) => ({ fact_id, conflict_id: `fact:${fact_id}` })),
          })
        );
      };
      await until("the cursor passes both", () => sentSeq() >= two.seq);

      expect([upstreamHolds(one.fact), upstreamHolds(two.fact)]).toEqual([false, false]);
    } finally {
      forgetOwnFact(one);
      forgetOwnFact(two);
    }
  },
  SLOW
);

/** The facts this replica wrote of a lot, oldest first. */
const ownFactsOf = (lot: string) =>
  rows<{ fact_id: string; seq: number; shared: number }>(
    replica,
    "SELECT fact_id, seq, shared FROM roadmap_lot_facts WHERE lot_id = ? AND written_here = 1 ORDER BY seq",
    lot
  );

test.each(["lot_fact_invalid", "lot_fact_origin"])(
  "a fact refused with %s keeps its lot here from it on, is counted, and the other lots go on",
  async (code) => {
    holdFacts();
    const before = await ownFact();
    const held = waitingSend();
    const own = [before];
    try {
      claimAndSettle(held.lot);
      await until("both facts of the lot are written", () => ownFactsOf(held.lot).length === 2);
      seedOwnFacts(1, "send", 0, held.lot);
      const lotFacts = ownFactsOf(held.lot);
      const [earlier, refused, later] = [lotFacts[0]!, lotFacts[1]!, lotFacts[2]!];
      const behind = await ownFact();
      own.push(behind);
      factsAnswer = (push) => {
        const at = factIds(push).indexOf(refused.fact_id);
        return at < 0 ? null : Response.json({ broker_id: upstreamBrokerId, error: "refused for a test", code, fact_index: at }, { status: 400 });
      };
      await until("the facts of the other lots are taken", () => upstreamHolds(before.fact) && upstreamHolds(behind.fact));
      await replicaPasses(3);

      expect(
        [sentSeq(), factKinds(upstream, held.lot), ownFactsOf(held.lot).map((fact) => fact.shared)],
        "the fact before the refused one left, the cursor stopping on it"
      ).toEqual([earlier.seq, ["claim"], [1, 0, 0]]);
      expect((await syncStatus()).lot_blocked_facts).toBe(1);
      expect(replicaLog(), "an error, not a skip").toContain(refused.fact_id);

      const sent = pushesOf(refused.fact_id, later.fact_id).length;
      await replicaPasses(2);
      expect(pushesOf(refused.fact_id, later.fact_id).length, "neither the refused fact nor the one behind it is sent again").toBe(sent);
    } finally {
      factsAnswer = null;
      forgetSeededFacts();
      forgetRefusedLot(held);
      for (const fact of own) forgetOwnFact(fact);
    }
    await replicaPasses(2);
    expect((await syncStatus()).lot_blocked_facts, "a fact that left the journal is no longer counted").toBeUndefined();
  },
  SLOW
);

/** `count` start facts of a lot written in SQL, each of its own execution. */
function seedStarts(broker: TestBroker, lot: string, count: number, origin: string, writtenHere: 0 | 1): string[] {
  const ids = Array.from({ length: count }, () => randomUUID());
  const db = openBrokerDb(broker.dbPath);
  try {
    db.transaction(() => {
      for (const id of ids) {
        db.run(
          `INSERT INTO roadmap_lot_facts
             (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, frontier, payload, written_here)
           VALUES (?, ?, ?, ?, ?, ?, 'start', '[]', '{"seen_facts":[],"accepted_closed_predecessors":[]}', '{"epoch":1}', ?)`,
          [id, "0".repeat(64), origin, PK, lot, `bound-${id}`, writtenHere]
        );
      }
    })();
  } finally {
    db.close();
  }
  return ids;
}

test(
  "a start past the executions the upstream takes keeps its lot here from it on, counted, the others going on and the pull taking every start",
  async () => {
    holdFacts();
    const before = await ownFact();
    const held = waitingSend();
    const own = [before];
    try {
      claimAndSettle(held.lot);
      await until("both facts of the lot are written", () => ownFactsOf(held.lot).length === 2);
      const [start] = seedStarts(replica, held.lot, 1, meta(replica, "broker_id")!, 1);
      seedOwnFacts(1, "send", 0, held.lot);
      const upstreamStarts = LOT_DELTA_EXECUTIONS_MAX + 1;
      seedStarts(upstream, held.lot, upstreamStarts, "broker-origin-1", 0);
      const behind = await ownFact();
      own.push(behind);
      const pulled = () =>
        rows(replica, "SELECT 1 FROM roadmap_lot_facts WHERE lot_id = ? AND kind = 'start' AND written_here = 0", held.lot).length;

      factsAnswer = null;
      await until("every start the upstream holds is pulled, past its own bound of pushed ones", () => pulled() === upstreamStarts);
      await until("the facts of the other lots are taken", () => upstreamHolds(before.fact) && upstreamHolds(behind.fact));
      await until("the facts before the refused start leave", () => ownFactsOf(held.lot).filter((fact) => fact.shared === 1).length === 2);
      await replicaPasses(3);

      expect(ownFactsOf(held.lot).map((fact) => fact.shared)).toEqual([1, 1, 0, 0]);
      expect([upstreamHolds(start!), (await syncStatus()).lot_blocked_facts]).toEqual([false, 1]);
      expect(replicaLog()).toContain(`refused lot fact ${start} (lot_executions_full)`);
      const sent = pushesOf(start!).length;
      await replicaPasses(2);
      expect(pushesOf(start!).length, "a refusal for good is not asked again").toBe(sent);
    } finally {
      factsAnswer = null;
      forgetSeededFacts();
      forgetRefusedLot(held);
      sql(replica, "DELETE FROM roadmap_lot_facts WHERE lot_id = ?", held.lot);
      for (const fact of own) forgetOwnFact(fact);
    }
    await replicaPasses(2);
    expect((await syncStatus()).lot_blocked_facts, "a fact that left the journal is no longer counted").toBeUndefined();
  },
  SLOW
);

test(
  "a fact that cannot be read keeps its lot here from it on, the other lots going on, and the lot leaves once it reads",
  async () => {
    holdFacts();
    const held = waitingSend();
    const own: OwnFact[] = [];
    try {
      claimAndSettle(held.lot);
      await until("both facts of the lot are written", () => ownFactsOf(held.lot).length === 2);
      const claim = ownFactsOf(held.lot)[0]!;
      const [{ payload }] = rows<{ payload: string }>(replica, "SELECT payload FROM roadmap_lot_facts WHERE fact_id = ?", claim.fact_id) as [
        { payload: string },
      ];
      sql(replica, "UPDATE roadmap_lot_facts SET payload = '[' WHERE fact_id = ?", claim.fact_id);
      const behind = await ownFact();
      own.push(behind);

      factsAnswer = null;
      await until("the fact of the other lot leaves", () => upstreamHolds(behind.fact));
      await replicaPasses(3);
      expect([factKinds(upstream, held.lot), ownFactsOf(held.lot).map((fact) => fact.shared)]).toEqual([[], [0, 0]]);

      sql(replica, "UPDATE roadmap_lot_facts SET payload = ? WHERE fact_id = ?", payload, claim.fact_id);
      await until("the lot leaves", () => factKinds(upstream, held.lot).length === 2);
    } finally {
      factsAnswer = null;
      forgetRefusedLot(held);
      for (const fact of own) forgetOwnFact(fact);
    }
  },
  SLOW
);

/** Refuses every claim fact of the lot on the replica, so that its waiting claim stays blocked. */
function refuseClaims(lot: string): void {
  sql(
    replica,
    `CREATE TRIGGER "refuse ${lot}" BEFORE INSERT ON roadmap_lot_facts WHEN NEW.lot_id = '${lot}' AND NEW.kind = 'claim'
       BEGIN SELECT RAISE(ABORT, 'claim refused by the test'); END`
  );
}

/** The send of the lot claimed then settled, each waiting to become a fact. */
function claimAndSettle(lot: string): void {
  sql(replica, "UPDATE roadmap_lot_dispatched SET claimed_at = NULL, settled_at = NULL WHERE lot_id = ?", lot);
  sql(replica, "UPDATE roadmap_lot_dispatched SET claimed_at = ? WHERE lot_id = ?", CLOSED_AT, lot);
  sql(replica, "UPDATE roadmap_lot_dispatched SET settled_at = ?, settled_as = 'removed' WHERE lot_id = ?", CLOSED_AT, lot);
}

const factKinds = (broker: TestBroker, lot: string): string[] =>
  rows<{ kind: string }>(broker, "SELECT kind FROM roadmap_lot_facts WHERE lot_id = ? ORDER BY seq", lot).map((row) => row.kind);

function forgetRefusedLot({ lot, ref }: { lot: string; ref: string }): void {
  sql(replica, `DROP TRIGGER IF EXISTS "refuse ${lot}"`);
  sql(replica, "DELETE FROM roadmap_lot_pending_facts WHERE operation_id = ?", lot);
  forgetWaitingSend(lot, ref);
  sql(upstream, "DELETE FROM roadmap_lot_facts WHERE lot_id = ?", lot);
}

test(
  "a lot with a fact that cannot be written keeps its facts here until it is written, the other lots going on",
  async () => {
    holdFacts();
    const before = await ownFact();
    const held = waitingSend();
    const own = [before];
    const traces = () => replicaLog().split("\n").filter((line) => line.includes(held.lot)).length;
    try {
      refuseClaims(held.lot);
      claimAndSettle(held.lot);
      await until("the settlement is written past the refused claim", () => factKinds(replica, held.lot).length === 1);
      const after = await ownFact();
      own.push(after);

      factsAnswer = null;
      await until("the facts of the other lots leave", () => upstreamHolds(before.fact) && upstreamHolds(after.fact));
      await replicaPasses(3);
      expect(
        [factKinds(upstream, held.lot), sentSeq(), ownFactsOf(held.lot).map((fact) => fact.shared)],
        "nothing of the held lot leaves, and the sent cursor stops before it"
      ).toEqual([[], before.seq, [0]]);
      expect((await syncStatus()).lot_blocked_facts).toBe(1);
      expect(traces(), "the refused row and the hold, once each").toBe(2);

      // What the next broker to open the database does for a blocked row.
      sql(replica, `DROP TRIGGER "refuse ${held.lot}"`);
      sql(replica, "UPDATE roadmap_lot_pending_facts SET blocked_code = NULL WHERE operation_id = ?", held.lot);
      await until("the claim is written and the lot leaves", () => factKinds(upstream, held.lot).length === 2);
      await until("the cursor passes the claim", () => sentSeq() >= ownFactsOf(held.lot)[1]!.seq);
      expect(factKinds(upstream, held.lot)).toEqual(["settle", "claim"]);
      expect((await syncStatus()).lot_blocked_facts).toBeUndefined();

      refuseClaims(held.lot);
      claimAndSettle(held.lot);
      await until("the second settlement is written", () => factKinds(replica, held.lot).length === 3);
      await replicaPasses(3);
      expect([factKinds(upstream, held.lot).length, traces()], "a lot held again is said again").toEqual([2, 4]);
    } finally {
      factsAnswer = null;
      forgetRefusedLot(held);
      for (const fact of own) forgetOwnFact(fact);
    }
  },
  SLOW
);

test.each<[string, (lot: string) => Promise<void>]>([
  [
    "a blocked row",
    async (lot) => {
      refuseClaims(lot);
      claimAndSettle(lot);
      await until("the settlement is written past the refused claim", () => factKinds(replica, lot).length === 1);
    },
  ],
  [
    "a fact that cannot be read",
    async (lot) => {
      claimAndSettle(lot);
      await until("both facts of the lot are written", () => factKinds(replica, lot).length === 2);
      sql(replica, "UPDATE roadmap_lot_facts SET payload = '[' WHERE lot_id = ? AND kind = 'claim'", lot);
    },
  ],
])(
  "a lot held by %s with more facts than a batch takes leaves its room to the other lots",
  async (_, hold) => {
    holdFacts();
    const held = waitingSend();
    const own: OwnFact[] = [];
    try {
      await hold(held.lot);
      seedOwnFacts(BATCH_FACTS, "send", 0, held.lot);
      const behind = await ownFact();
      own.push(behind);

      factsAnswer = null;
      await until("the fact of the other lot leaves", () => upstreamHolds(behind.fact));
      expect(factKinds(upstream, held.lot)).toEqual([]);
    } finally {
      factsAnswer = null;
      forgetSeededFacts();
      forgetRefusedLot(held);
      for (const fact of own) forgetOwnFact(fact);
    }
  },
  SLOW
);

test(
  "as many lots held by an unreadable fact as a batch takes leave their room to the others",
  async () => {
    holdFacts();
    seedOwnFacts(BATCH_FACTS, "send");
    sql(replica, "UPDATE roadmap_lot_facts SET payload = '[' WHERE execution_ref LIKE 'bound-%'");
    const own: OwnFact[] = [];
    try {
      const behind = await ownFact();
      own.push(behind);

      factsAnswer = null;
      await until("the fact of the readable lot leaves", () => upstreamHolds(behind.fact));
    } finally {
      // Read again once, so that the broker counts none of them unreadable after they are gone.
      holdFacts();
      sql(
        replica,
        `UPDATE roadmap_lot_facts SET payload = '{"operator_id":"operator","operation_id":"read","card_id":"card"}'
          WHERE execution_ref LIKE 'bound-%'`
      );
      await replicaPasses(2);
      forgetSeededFacts();
      factsAnswer = null;
      for (const fact of own) forgetOwnFact(fact);
    }
  },
  SLOW
);

test(
  "a start sent while another lot is held is shown as shared, though the sent cursor stays below it",
  async () => {
    forgetGestures();
    holdFacts();
    const held = waitingSend();
    let other: ReturnType<typeof ownedLot> | null = null;
    try {
      refuseClaims(held.lot);
      claimAndSettle(held.lot);
      await until("the settlement is written past the refused claim", () => factKinds(replica, held.lot).length === 1);
      const started = (other = ownedLot());
      factsAnswer = null;
      await until("the upstream holds the start", () => holds(upstream, "roadmap_lot_facts", "execution_ref", started.ref));
      await replicaPasses(1);

      expect(sentSeq()).toBeLessThan(started.seq);
      expect(await shownRefs(started.lot)).toEqual([started.ref]);
    } finally {
      factsAnswer = null;
      forgetRefusedLot(held);
      if (other) forgetOwnedLot(other);
      forgetGestures();
    }
  },
  SLOW
);

test(
  "no fact is sent while the lots here are held from another broker, and each goes once it is the bound one again",
  async () => {
    rewrite = (answer) => {
      answer.broker_id = "broker-somebody-else";
    };
    await furtherPulls(1);
    const own = await ownFact();
    try {
      const before = pushesOf(own.fact).length;
      await replicaPasses(3);
      expect([pushesOf(own.fact).length, upstreamHolds(own.fact)]).toEqual([before, false]);

      rewrite = null;
      await until("the fact reaches the upstream", () => upstreamHolds(own.fact));
    } finally {
      forgetOwnFact(own);
    }
  },
  SLOW
);

test(
  "a settlement waiting while every pass drops its page unapplied is turned into a fact and sent by the pass itself",
  async () => {
    // The cursor moves while a page travels: the pass ends before applying it.
    beforePull = async () => {
      sql(replica, "UPDATE roadmap_sync_meta SET value = 'moved' WHERE key = 'upstream_cursor'");
    };
    await furtherPulls(2);
    const { lot, ref } = waitingSend();
    try {
      sql(replica, "UPDATE roadmap_lot_dispatched SET settled_at = ?, settled_as = 'removed' WHERE lot_id = ?", CLOSED_AT, lot);
      await until("the waiting settlement reaches the upstream", () => holds(upstream, "roadmap_lot_facts", "execution_ref", ref));
    } finally {
      beforePull = null;
      forgetWaitingSend(lot, ref);
      sql(upstream, "DELETE FROM roadmap_lot_facts WHERE lot_id = ?", lot);
    }
    await replicaPasses(2);
  },
  SLOW
);

test(
  "a fact leaves though the queue revisions are in doubt, which only its parents decide",
  async () => {
    forgetGestures();
    const [card] = (await pulledCards("held by the doubt")) as [string];
    await atPassStart();
    rewrite = endlessReading();
    const own = await ownFact();
    try {
      await post(replica, "/roadmap/upsert", { project_key: PK, id: card, queue: 5, by: "offline-seeder" });
      await until("the fact reaches the upstream", () => upstreamHolds(own.fact));
      await replicaPasses(2);

      const failure = (((await syncStatus()).queue_outbox as Answer).last_failure as string | null) ?? "";
      expect(failure.startsWith("held: "), "the default queue entry is held by the doubt meanwhile").toBe(true);
    } finally {
      forgetOwnFact(own);
      rewrite = null;
      forgetGestures();
    }
  },
  SLOW
);

test(
  "a replica without the flag sends no fact and keeps no sent cursor",
  async () => {
    const lot = randomUUID();
    const fact = randomUUID();
    sql(
      plain,
      `INSERT INTO roadmap_lot_facts
         (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, frontier, payload, written_here)
       VALUES (?, ?, ?, ?, ?, ?, 'start', '[]', '{"seen_facts":[],"accepted_closed_predecessors":[]}', '{"epoch":1}', 1)`,
      fact,
      "0".repeat(64),
      meta(plain, "broker_id"),
      PK,
      lot,
      `run-${randomUUID()}`
    );
    try {
      for (let passes = 0, last = await lastSync(plain); passes < 3; ) {
        await Bun.sleep(25);
        const now = await lastSync(plain);
        if (now !== last) [passes, last] = [passes + 1, now];
      }
      expect([upstreamHolds(fact), meta(plain, "lot_facts_sent_seq")]).toEqual([false, null]);
    } finally {
      sql(plain, "DELETE FROM roadmap_lot_facts WHERE fact_id = ?", fact);
    }
  },
  SLOW
);

// --- What the sender hands over, and what it takes for a refusal of a fact ---

test(
  "a fact pulled from the upstream is never sent back, though it sits above the cursor before an own fact",
  async () => {
    holdFacts();
    const lot = upstreamLot();
    const foreign = startFact(lot);
    await upstreamFact(foreign);
    await until("the replica holds the foreign fact", () => replicaHasFact(foreign.fact_id));
    const own = await ownFact();
    try {
      const [{ seq }] = rows<{ seq: number }>(replica, "SELECT seq FROM roadmap_lot_facts WHERE fact_id = ?", foreign.fact_id) as [
        { seq: number },
      ];
      expect([seq > sentSeq(), seq < own.seq], "the foreign fact is in the range the sender reads").toEqual([true, true]);

      factsAnswer = null;
      await until("the own fact is taken", () => upstreamHolds(own.fact) && sentSeq() >= own.seq);

      expect(pushesOf(foreign.fact_id), "no batch carried it").toEqual([]);
      expect(pushesOf(own.fact).length).toBeGreaterThan(0);
    } finally {
      forgetOwnFact(own);
      sql(replica, "DELETE FROM roadmap_lot_facts WHERE fact_id = ?", foreign.fact_id);
      sql(upstream, "DELETE FROM roadmap_lot_facts WHERE lot_id = ?", lot);
    }
  },
  SLOW
);

test(
  "a fact acknowledged is not sent again by the passes that follow",
  async () => {
    const own = await ownFact();
    try {
      await until("the cursor passes it", () => sentSeq() >= own.seq);
      const sent = pushesOf(own.fact).length;
      await replicaPasses(3);

      expect(pushesOf(own.fact).length).toBe(sent);
    } finally {
      forgetOwnFact(own);
    }
  },
  SLOW
);

test.each<[string, unknown]>([
  ["negative", -1],
  ["the length of the batch", 2],
  ["a fraction", 1.5],
  ["a string", "1"],
])(
  "a refusal whose fact_index is %s names no fact of the batch: nothing is held, counted or skipped",
  async (_, index) => {
    holdFacts();
    const one = await ownFact();
    const two = await ownFact();
    try {
      const cursor = sentSeq();
      factsAnswer = () =>
        Response.json({ broker_id: upstreamBrokerId, error: "refused for a test", code: "lot_fact_invalid", fact_index: index }, { status: 400 });
      const before = pushesOf(two.fact).length;
      await until("the pair is sent three more times", () => pushesOf(two.fact).length >= before + 3);

      expect(sentSeq()).toBe(cursor);
      expect((await syncStatus()).lot_blocked_facts).toBeUndefined();
      expect(factIds(pushesOf(two.fact).at(-1)!), "the whole pair goes again").toEqual([one.fact, two.fact]);
    } finally {
      factsAnswer = null;
      forgetOwnFact(one);
      forgetOwnFact(two);
    }
  },
  SLOW
);

test(
  "a fact held at the principal with another content is a conflict there, and the replica cursor passes it",
  async () => {
    const [fact, lot] = [randomUUID(), randomUUID()];
    const send = (origin_broker_id: string, execution_ref: string, operation_id: string) => ({
      fact_id: fact,
      origin_broker_id,
      project_key: PK,
      lot_id: lot,
      execution_ref,
      kind: "send",
      parents: [],
      payload: { operator_id: "operator", operation_id, card_id: "card" },
    });
    await upstreamFact(send("broker-origin-1", `run-${randomUUID()}`, "held-at-the-principal") as never);
    const ref = `run-${randomUUID()}`;
    sql(
      replica,
      `INSERT INTO roadmap_lot_facts
         (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload, written_here)
       VALUES (?, ?, ?, ?, ?, ?, 'send', '[]', ?, 1)`,
      fact,
      "0".repeat(64),
      meta(replica, "broker_id"),
      PK,
      lot,
      ref,
      JSON.stringify(send("", "", "held-here").payload)
    );
    const [{ seq }] = rows<{ seq: number }>(replica, "SELECT seq FROM roadmap_lot_facts WHERE fact_id = ?", fact) as [{ seq: number }];
    const conflict = `fact:${fact}`;
    try {
      await until("the cursor passes the fact", () => sentSeq() >= seq);
      await until("the replica reads the summary of the conflict", () => replicaHasConflict(conflict));

      expect(rows(upstream, "SELECT conflict_id, reasons FROM roadmap_sync_conflicts WHERE conflict_id = ?", conflict)).toEqual([
        { conflict_id: conflict, reasons: '["fact_provenance"]' },
      ]);
      expect(
        rows(upstream, "SELECT origin_broker_id FROM roadmap_lot_facts WHERE fact_id = ?", fact),
        "the copy held first stands"
      ).toEqual([{ origin_broker_id: "broker-origin-1" }]);
      expect((await syncStatus()).lot_blocked_facts).toBeUndefined();
    } finally {
      sql(upstream, "DELETE FROM roadmap_sync_conflict_lots WHERE conflict_id = ?", conflict);
      sql(upstream, "DELETE FROM roadmap_sync_conflicts WHERE conflict_id = ?", conflict);
      sql(upstream, "DELETE FROM roadmap_lot_facts WHERE fact_id = ?", fact);
      sql(replica, "DELETE FROM roadmap_lot_upstream_conflicts WHERE conflict_id = ?", conflict);
      sql(replica, "DELETE FROM roadmap_lot_facts WHERE fact_id = ?", fact);
    }
  },
  SLOW
);

// --- The bounds of a batch of facts ---

const BATCH_BYTES = 2 * 1024 * 1024;
const BATCH_FACTS = 500;
const factBytes = (fact: Answer): number => Buffer.byteLength(JSON.stringify(fact), "utf8");

/** Facts this replica wrote, in SQL, behind a held upstream: a settlement of one send padded to `padding`, or a bare send. */
function seedOwnFacts(count: number, kind: "send" | "settle", padding = 0, lot?: string): string[] {
  const ids: string[] = [];
  const db = openBrokerDb(replica.dbPath);
  try {
    db.transaction(() => {
      for (let i = 0; i < count; i++) {
        const id = randomUUID();
        ids.push(id);
        const payload =
          kind === "send"
            ? { operator_id: "operator", operation_id: `bound-${i}`, card_id: "card" }
            : { sends: [{ origin_broker_id: "broker-origin-1", operator_id: "operator", operation_id: "x".repeat(padding), card_id: "card" }] };
        db.run(
          `INSERT INTO roadmap_lot_facts
             (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload, written_here)
           VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, 1)`,
          [id, "0".repeat(64), meta(replica, "broker_id"), PK, lot ?? randomUUID(), `bound-${randomUUID()}`, kind, JSON.stringify(payload)]
        );
      }
    })();
  } finally {
    db.close();
  }
  return ids;
}

const forgetSeededFacts = (): void => sql(replica, "DELETE FROM roadmap_lot_facts WHERE execution_ref LIKE 'bound-%'");
const everyFactTaken = (push: Answer) => Response.json(named(push));
const lastSeq = (ids: string[]): number =>
  Math.max(...ids.map((id) => rows<{ seq: number }>(replica, "SELECT seq FROM roadmap_lot_facts WHERE fact_id = ?", id)[0]!.seq));

test(
  "facts close to the size bound go in several batches, none past the byte budget",
  async () => {
    holdFacts();
    const ids = seedOwnFacts(40, "settle", 60_000);
    try {
      const from = factPushes.length;
      factsAnswer = everyFactTaken;
      await until("the cursor passes the last fact", () => sentSeq() >= lastSeq(ids));

      const taken = factPushes.slice(from).filter((push) => pushesOf(...ids).includes(push));
      expect(taken.reduce((total, push) => total + push.facts.length, 0), "each fact once").toBe(ids.length);
      expect(taken.length, "more than one batch").toBeGreaterThan(1);
      for (const push of taken) {
        expect((push.facts as Answer[]).reduce((total, fact) => total + factBytes(fact), 0)).toBeLessThanOrEqual(BATCH_BYTES);
      }
    } finally {
      forgetSeededFacts();
    }
  },
  SLOW
);

test(
  "a fact past the byte budget goes alone, and the facts behind it follow",
  async () => {
    holdFacts();
    const [huge] = seedOwnFacts(1, "settle", BATCH_BYTES + 1000) as [string];
    const [behind] = seedOwnFacts(1, "send") as [string];
    try {
      const from = factPushes.length;
      factsAnswer = everyFactTaken;
      await until("the cursor passes the fact behind", () => sentSeq() >= lastSeq([behind]));

      const taken = factPushes.slice(from).filter((push) => pushesOf(huge, behind).includes(push));
      expect(taken.map((push) => (push.facts as Answer[]).map((fact) => fact.fact_id))).toEqual([[huge], [behind]]);
    } finally {
      forgetSeededFacts();
    }
  },
  SLOW
);

test(
  "a batch holds 500 facts at most: 501 small facts go in two sends",
  async () => {
    holdFacts();
    const ids = seedOwnFacts(BATCH_FACTS + 1, "send");
    try {
      const from = factPushes.length;
      factsAnswer = everyFactTaken;
      await until("the cursor passes the last fact", () => sentSeq() >= lastSeq(ids));

      const taken = factPushes.slice(from).filter((push) => pushesOf(...ids).includes(push));
      expect(taken.map((push) => push.facts.length)).toEqual([BATCH_FACTS, 1]);
    } finally {
      forgetSeededFacts();
    }
  },
  SLOW
);

test(
  "the read of the facts written here goes through its index",
  async () => {
    writeFileSync(rowLog, "");
    await replicaPasses(2);
    const reads = readFileSync(rowLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { sql: string })
      .filter((read) => read.sql.includes("f.shared = 0"));

    expect(reads.length, "the sender read once a pass").toBeGreaterThan(0);
    const plan = rows<{ detail: string }>(replica, `EXPLAIN QUERY PLAN ${reads[0]!.sql}`, "[]", BATCH_FACTS).map((row) => row.detail);
    expect(plan[0]).toMatch(/^SEARCH f USING (COVERING )?INDEX idx_roadmap_lot_facts_unshared/);
    expect(plan.join("\n"), "the order comes from the index").not.toContain("TEMP B-TREE");
  },
  SLOW
);

// --- A start not yet shared is left out of what this replica shows of its lots ---

/** A lot made here with one execution of its own: the execution row and its start fact, as a dispatch writes them. */
function ownedLot(): { lot: string; ref: string; seq: number } {
  const { lot, ref } = waitingSend();
  sql(replica, INSERT_LOT, PK, lot, null);
  sql(
    replica,
    `INSERT INTO roadmap_lot_facts
       (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, frontier, payload, written_here)
     VALUES (?, ?, ?, ?, ?, ?, 'start', '[]', '{"seen_facts":[],"accepted_closed_predecessors":[]}', '{"epoch":1}', 1)`,
    randomUUID(),
    "0".repeat(64),
    meta(replica, "broker_id"),
    PK,
    lot,
    ref
  );
  const [{ seq }] = rows<{ seq: number }>(replica, "SELECT seq FROM roadmap_lot_facts WHERE execution_ref = ?", ref) as [{ seq: number }];
  return { lot, ref, seq };
}

const forgetOwnedLot = ({ lot, ref }: { lot: string; ref: string }): void => {
  forgetWaitingSend(lot, ref);
  sql(upstream, "DELETE FROM roadmap_lot_facts WHERE lot_id = ?", lot);
  sql(replica, "DELETE FROM roadmap_lot_sync_state WHERE lot_id = ?", lot);
  sql(replica, "DELETE FROM roadmap_lots WHERE id = ?", lot);
};

/** What a first gesture on a lot made by SQL takes as the execution refs this replica shows of it. */
async function shownRefs(lot: string): Promise<string[]> {
  await gesture("rename", { lot_id: lot, name: `renamed ${randomUUID()}` });
  return proposalOf(lot)!.execution_refs as string[];
}

test(
  "an execution whose start the upstream does not hold yet is not among the refs this replica shows, and a shared one is",
  async () => {
    forgetGestures();
    const shared = ownedLot();
    await until("the upstream holds the first start", () => sentSeq() >= shared.seq);
    holdFacts();
    const unshared = ownedLot();
    try {
      expect([await shownRefs(shared.lot), await shownRefs(unshared.lot)]).toEqual([[shared.ref], []]);
    } finally {
      factsAnswer = null;
      forgetOwnedLot(shared);
      forgetOwnedLot(unshared);
      forgetGestures();
    }
  },
  SLOW
);

test(
  "the base adopted from the upstream lists a start of this replica only once the upstream holds it",
  async () => {
    holdFacts();
    const lot = upstreamLot();
    await caughtUp(lot);
    const foreign = startFact(lot);
    await upstreamFact(foreign);
    await until("the replica reads the foreign start", () => replicaHasFact(foreign.fact_id));
    const own = ownedLot();
    sql(replica, "DELETE FROM roadmap_lots WHERE id = ?", own.lot);
    sql(replica, "UPDATE roadmap_lot_facts SET lot_id = ? WHERE execution_ref = ?", lot, own.ref);
    const refs = () => stateOf(lot)!.base!.snapshot.execution_refs as string[];
    const bump = async () => {
      sql(upstream, "UPDATE roadmap_lots SET name = ? WHERE id = ?", `bumped ${randomUUID()}`, lot);
      await caughtUp(lot);
    };
    try {
      await bump();
      expect(refs(), "the foreign start counts, the one not shared does not").toEqual([foreign.execution_ref]);

      factsAnswer = null;
      await until("the upstream holds the start", () => sentSeq() >= own.seq);
      await bump();
      expect(refs()).toEqual([own.ref, foreign.execution_ref].sort());
    } finally {
      factsAnswer = null;
      sql(replica, "DELETE FROM roadmap_lot_facts WHERE execution_ref = ?", own.ref);
      forgetWaitingSend(own.lot, own.ref);
      sql(upstream, "DELETE FROM roadmap_lot_facts WHERE lot_id = ?", lot);
    }
  },
  SLOW
);

test(
  "an upstream shows the executions it started itself, shared or not",
  async () => {
    const lot = upstreamLot();
    const card = await upstreamCard("in an upstream lot");
    const ref = `run-${randomUUID()}`;
    sql(
      upstream,
      `INSERT INTO roadmap_lot_facts
         (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, frontier, payload, written_here)
       VALUES (?, ?, ?, ?, ?, ?, 'start', '[]', '{"seen_facts":[],"accepted_closed_predecessors":[]}', '{"epoch":1}', 1)`,
      randomUUID(),
      "0".repeat(64),
      upstreamBrokerId,
      PK,
      lot,
      ref
    );
    const conflict = upstreamConflict(lot, card);
    try {
      const [read] = (await call("/roadmap/sync/conflicts", { project_key: PK, lot_offline_protocol: 1, conflict_id: conflict }))
        .lot_conflicts as Answer[];
      expect(read!.current[0].snapshot.execution_refs).toEqual([ref]);
    } finally {
      sql(upstream, "DELETE FROM roadmap_lot_facts WHERE lot_id = ?", lot);
    }
  },
  SLOW
);

// --- Held and sent entries while the reading of the upstream is stuck ---

test(
  "a version 2 entry not sent yet waits while the reading is stuck, as a version 1 one does",
  async () => {
    forgetGestures();
    const [card] = (await pulledCards("v2 held by the doubt")) as [string];
    const mutation = randomUUID();
    const fact = stickReading();
    try {
      await until("the reading stops before the row", readingStuck);
      await replicaPasses(1);
      sql(
        replica,
        `INSERT INTO roadmap_queue_outbox (project_key, mutation_id, version, lots, ops) VALUES (?, ?, 2, '["default"]', ?)`,
        PK,
        mutation,
        JSON.stringify([{ op: "remove", ids: [card], lot_id: "default" }])
      );
      await replicaPasses(3);

      expect([sentBodies(mutation).length, left(mutation)]).toEqual([0, false]);
      const failure = (((await syncStatus()).queue_outbox as Answer).last_failure as string | null) ?? "";
      expect(failure.startsWith("held: ")).toBe(true);
    } finally {
      mendReading(fact);
      sql(replica, "DELETE FROM roadmap_queue_outbox WHERE mutation_id = ?", mutation);
    }
    await until("the reading completes", () => exchanges.at(-1)?.answer.snapshot_complete === true);
  },
  SLOW
);

test(
  "an entry already sent is sent again while the reading is stuck, and its receipt settles it",
  async () => {
    forgetGestures();
    const [card] = (await pulledCards("sent before the doubt")) as [string];
    lostAnswers = 1_000_000;
    const before = queueDeltas;
    await post(replica, "/roadmap/upsert", { project_key: PK, id: card, queue: 4, by: "offline-seeder" });
    await until("the entry is sent and its answer lost", () => queueDeltas > before && journal().length === 1);
    const fact = stickReading();
    try {
      await until("the reading stops before the row", readingStuck);
      lostAnswers = 0;
      await drained();
    } finally {
      lostAnswers = 0;
      mendReading(fact);
    }
    await until("the reading completes", () => exchanges.at(-1)?.answer.snapshot_complete === true);
  },
  SLOW
);

test(
  "a card edited here reaches the upstream while the reading is stuck",
  async () => {
    const [card] = (await pulledCards("edited while stuck")) as [string];
    const fact = stickReading();
    try {
      await until("the reading stops before the row", readingStuck);
      await post(replica, "/roadmap/upsert", { project_key: PK, id: card, title: "edited while stuck here", by: "offline-seeder" });
      await until("the upstream takes the edit", () =>
        rows<{ title: string }>(upstream, "SELECT title FROM roadmap_items WHERE id = ?", card)[0]?.title === "edited while stuck here"
      );
    } finally {
      mendReading(fact);
    }
    await until("the reading completes", () => exchanges.at(-1)?.answer.snapshot_complete === true);
  },
  SLOW
);

test(
  "a decision relayed here gets its receipt while the reading is stuck",
  async () => {
    const { conflict } = await conflicted();
    const body = await decided(conflict);
    const fact = stickReading();
    try {
      await until("the reading stops before the row", readingStuck);
      expect((await resolveAt(replica, body))[0]).toBe(200);
      await until("the decision is settled", () => rows(replica, "SELECT 1 FROM roadmap_lot_pending_resolutions").length === 0);
      expect(rows(upstream, "SELECT resolution_id FROM roadmap_sync_conflicts WHERE conflict_id = ?", conflict)).toEqual([
        { resolution_id: body.resolution_id },
      ]);
    } finally {
      mendReading(fact);
    }
    await until("the reading completes", () => exchanges.at(-1)?.answer.snapshot_complete === true);
  },
  SLOW
);

// --- One execution claimed under two origins ---

const quarantineOf = (broker: TestBroker, lot: string) =>
  rows(
    broker,
    `SELECT execution_ref, held_origin, other_origin, source FROM roadmap_lot_origin_quarantine
      WHERE lot_id = ? ORDER BY execution_ref`,
    lot
  );
const forgetQuarantine = (lot: string): void => sql(replica, "DELETE FROM roadmap_lot_origin_quarantine WHERE lot_id = ?", lot);
const quarantineEntries = async (lot: string): Promise<Answer[]> =>
  (((await syncStatus()).lot_quarantine as Answer | undefined)?.lots ?? []).filter((entry: Answer) => entry.lot_id === lot);

/** A start written straight into the upstream, whose push door refuses one claiming a held execution. */
function storedUpstream(fact: ReturnType<typeof startFact>): number {
  sql(
    upstream,
    `INSERT INTO roadmap_lot_facts (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, frontier, payload)
     VALUES (?, ?, ?, ?, ?, ?, 'start', '[]', ?, ?)`,
    fact.fact_id,
    "0".repeat(64),
    fact.origin_broker_id,
    fact.project_key,
    fact.lot_id,
    fact.execution_ref,
    JSON.stringify(fact.frontier),
    JSON.stringify(fact.payload)
  );
  return rows<{ seq: number }>(upstream, "SELECT seq FROM roadmap_lot_facts WHERE fact_id = ?", fact.fact_id)[0]!.seq;
}

test(
  "a pulled fact claiming a held execution under another origin is left out, its lot quarantined, and the page applies",
  async () => {
    const lot = upstreamLot();
    const held = startFact(lot);
    await upstreamFact(held);
    await until("the replica holds the start", () => replicaHasFact(held.fact_id));
    const rival = { ...startFact(lot), execution_ref: held.execution_ref, origin_broker_id: "broker-origin-2" };
    const behind = startFact(lot);
    try {
      const rivalSeq = storedUpstream(rival);
      storedUpstream(behind);
      await until("the fact behind it arrives", () => replicaHasFact(behind.fact_id));

      expect(replicaHasFact(rival.fact_id)).toBe(false);
      expect(quarantineOf(replica, lot)).toEqual([
        { execution_ref: held.execution_ref, held_origin: "broker-origin-1", other_origin: "broker-origin-2", source: "pull" },
      ]);
      expect(Number(meta(replica, "lot_facts_cursor"))).toBeGreaterThanOrEqual(rivalSeq);
      expect(await quarantineEntries(lot)).toEqual([{ project_key: PK, lot_id: lot, source: "pull" }]);

      sql(upstream, "UPDATE roadmap_lots SET closed_at = ?, color = NULL WHERE id = ?", CLOSED_AT, lot);
      await until("the replica reads the closure", () => holds(replica, "roadmap_lots", "closed_at IS NOT NULL AND id", lot));
      expect([await quarantineEntries(lot), quarantineOf(replica, lot).length], "a closed lot leaves the status, its row stays").toEqual(
        [[], 1]
      );
    } finally {
      sql(upstream, "DELETE FROM roadmap_lot_facts WHERE lot_id = ?", lot);
      sql(replica, "DELETE FROM roadmap_lot_facts WHERE lot_id = ?", lot);
      forgetQuarantine(lot);
    }
  },
  SLOW
);

test(
  "a push refused after a pulled collision of the same execution leaves the lot suspended and keeps it whole here",
  async () => {
    holdFacts();
    const held = waitingSend();
    const rival = { ...startFact(held.lot), execution_ref: held.ref, origin_broker_id: "broker-origin-2" };
    const refusals = () =>
      rows<{ refusals: number }>(replica, "SELECT refusals FROM roadmap_lot_origin_quarantine WHERE lot_id = ?", held.lot)[0]
        ?.refusals ?? 0;
    try {
      const [earlier] = seedOwnFacts(1, "send", 0, held.lot) as [string];
      claimAndSettle(held.lot);
      await until("the facts of the lot are written", () => ownFactsOf(held.lot).length === 3);
      storedUpstream(rival);
      await until("the pulled collision is recorded", () => refusals() === 1);
      factsAnswer = null;
      await until("the push is refused too", () => refusals() === 2);
      await replicaPasses(3);

      expect(
        [upstreamHolds(earlier), ownFactsOf(held.lot).map((fact) => fact.shared)],
        "the fact of another execution stays with its lot"
      ).toEqual([false, [0, 0, 0]]);
      expect(quarantineOf(replica, held.lot)).toEqual([
        { execution_ref: held.ref, held_origin: meta(replica, "broker_id"), other_origin: "broker-origin-2", source: "pull" },
      ]);
    } finally {
      factsAnswer = null;
      forgetSeededFacts();
      forgetRefusedLot(held);
      forgetQuarantine(held.lot);
    }
    await replicaPasses(2);
  },
  SLOW
);

/** A quarantine row of the replica written as the broker would hold it, for states two gestures leave. */
const quarantineRow = (lot: string, ref: string, source: string, pushRefused: number): void =>
  sql(
    replica,
    `INSERT INTO roadmap_lot_origin_quarantine
       (project_key, lot_id, execution_ref, held_origin, other_origin, source, push_refused, refusals, seen_at)
     VALUES (?, ?, ?, 'origin-held', 'origin-other', ?, ?, 1, ?)`,
    PK,
    lot,
    ref,
    source,
    pushRefused,
    CLOSED_AT
  );

test(
  "one execution with a refused push keeps its whole lot here, whatever another row of the lot records",
  async () => {
    holdFacts();
    const held = waitingSend();
    const own: OwnFact[] = [];
    try {
      seedOwnFacts(1, "send", 0, held.lot);
      claimAndSettle(held.lot);
      await until("the facts of the lot are written", () => ownFactsOf(held.lot).length === 3);
      quarantineRow(held.lot, held.ref, "pull", 0);
      quarantineRow(held.lot, `run-${randomUUID()}`, "push-refused", 1);
      const behind = await ownFact();
      own.push(behind);

      factsAnswer = null;
      await until("the other lot leaves", () => upstreamHolds(behind.fact));
      await replicaPasses(3);

      expect([factKinds(upstream, held.lot), ownFactsOf(held.lot).map((fact) => fact.shared)]).toEqual([[], [0, 0, 0]]);
    } finally {
      factsAnswer = null;
      forgetSeededFacts();
      forgetRefusedLot(held);
      forgetQuarantine(held.lot);
      for (const fact of own) forgetOwnFact(fact);
    }
    await replicaPasses(2);
  },
  SLOW
);

test(
  "an open lot stays in the status though a tombstone of it is pulled",
  async () => {
    const lot = randomUUID();
    try {
      sql(replica, INSERT_LOT, PK, lot, null);
      quarantineRow(lot, `run-${randomUUID()}`, "pull", 0);
      sql(
        upstream,
        `INSERT INTO roadmap_lot_tombstones (project_key, lot_id, closed_at, final_queue_rev, deleted_at, seq)
         VALUES (?, ?, ?, 0, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM roadmap_lot_tombstones))`,
        PK,
        lot,
        CLOSED_AT,
        CLOSED_AT
      );
      await until("the replica receives the tombstone", () => replicaHasTombstone(lot));

      expect([holds(replica, "roadmap_lots", "closed_at IS NULL AND id", lot), await quarantineEntries(lot)]).toEqual([
        true,
        [{ project_key: PK, lot_id: lot, source: "pull" }],
      ]);
    } finally {
      sql(upstream, "DELETE FROM roadmap_lot_tombstones WHERE lot_id = ?", lot);
      for (const table of ["roadmap_lot_tombstones", "roadmap_lot_sync_state"]) {
        sql(replica, `DELETE FROM ${table} WHERE lot_id = ?`, lot);
      }
      sql(replica, "DELETE FROM roadmap_lots WHERE id = ?", lot);
      forgetQuarantine(lot);
    }
    await replicaPasses(2);
  },
  SLOW
);

test.each([
  ["empty", ""],
  ["underscored", "broker_origin_two"],
  ["seven characters long", "a".repeat(7)],
  ["sixty-five characters long", "a".repeat(65)],
])(
  "a refusal whose held_origin is %s records no quarantine and keeps the lot from the refused fact on only",
  async (_, held_origin) => {
    holdFacts();
    const held = waitingSend();
    try {
      const [earlier] = seedOwnFacts(1, "send", 0, held.lot) as [string];
      claimAndSettle(held.lot);
      await until("the facts of the lot are written", () => ownFactsOf(held.lot).length === 3);
      const refused = ownFactsOf(held.lot)[1]!.fact_id;
      factsAnswer = (push) => {
        const at = factIds(push).indexOf(refused);
        return at < 0
          ? null
          : Response.json(
              { broker_id: upstreamBrokerId, error: "refused for a test", code: "lot_fact_origin", fact_index: at, held_origin },
              { status: 400 }
            );
      };
      await replicaPasses(3);

      expect(quarantineOf(replica, held.lot)).toEqual([]);
      await until("the fact ahead of the refused one leaves", () => upstreamHolds(earlier));
      expect(ownFactsOf(held.lot).map((fact) => fact.shared)).toEqual([1, 0, 0]);
    } finally {
      factsAnswer = null;
      forgetSeededFacts();
      forgetRefusedLot(held);
      forgetQuarantine(held.lot);
    }
    await replicaPasses(2);
  },
  SLOW
);

test(
  "a push the upstream refuses over an origin keeps that whole lot here, and the other lots go on",
  async () => {
    holdFacts();
    const held = waitingSend();
    const own: OwnFact[] = [];
    const rival = { ...startFact(held.lot), execution_ref: held.ref, origin_broker_id: "broker-origin-2" };
    // The pull would bring the rival and settle the matter first.
    rewrite = (answer) => {
      if (answer.facts) answer.facts = (answer.facts as Answer[]).filter((fact) => fact.fact_id !== rival.fact_id);
    };
    try {
      storedUpstream(rival);
      const [earlier] = seedOwnFacts(1, "send", 0, held.lot) as [string];
      claimAndSettle(held.lot);
      await until("the facts of the lot are written", () => ownFactsOf(held.lot).length === 3);
      factsAnswer = null;
      await until("the refusal is recorded", () => quarantineOf(replica, held.lot).length === 1);
      const behind = await ownFact();
      own.push(behind);
      await until("the other lot leaves", () => upstreamHolds(behind.fact));
      await replicaPasses(3);

      expect(
        [upstreamHolds(earlier), factKinds(upstream, held.lot), ownFactsOf(held.lot).map((fact) => fact.shared)],
        "the fact ahead of the refused one stays with its lot"
      ).toEqual([false, ["start"], [0, 0, 0]]);
      expect(quarantineOf(replica, held.lot)).toEqual([
        { execution_ref: held.ref, held_origin: "broker-origin-2", other_origin: meta(replica, "broker_id"), source: "push-refused" },
      ]);
      expect(await quarantineEntries(held.lot)).toEqual([{ project_key: PK, lot_id: held.lot, source: "push-refused" }]);

      rewrite = null;
      storedUpstream({ ...rival, fact_id: randomUUID() });
      await until("the pulled collision suspends the lot", () =>
        quarantineOf(replica, held.lot).some((row) => (row as { source: string }).source === "pull")
      );
      await replicaPasses(3);
      expect(
        [upstreamHolds(earlier), ownFactsOf(held.lot).map((fact) => fact.shared)],
        "a suspension recorded after the refused push releases nothing of the lot"
      ).toEqual([false, [0, 0, 0]]);
    } finally {
      factsAnswer = null;
      rewrite = null;
      forgetSeededFacts();
      forgetRefusedLot(held);
      forgetQuarantine(held.lot);
      for (const fact of own) forgetOwnFact(fact);
    }
    await replicaPasses(2);
  },
  SLOW
);

const weightOf = (push: Answer): number => (push.facts as Answer[]).reduce((total, fact) => total + factBytes(fact), 0);
const tooLarge = (body = "") => new Response(body, { status: 413 });

test.each<[string, string]>([
  ["an HTML page", "<html><h1>413 Request Entity Too Large</h1></html>"],
  ["an empty body", ""],
  ["JSON naming no broker", JSON.stringify({ error: "too large" })],
])(
  "a 413 answered with %s on a fact alone marks nothing, lets the other lots leave and counts the fact while it waits",
  async (_, body) => {
    holdFacts();
    const refused = await ownFact();
    const blocked = (await syncStatus()).lot_blocked_facts ?? 0;
    // Each pair is written while a push waits for its answer, so that it is there when the next batch is built.
    let first: string[] = [];
    let second: string[] = [];
    try {
      const from = factPushes.length;
      const refusals = () => factPushes.slice(from).filter((push) => factIds(push).includes(refused.fact));
      factsAnswer = (push) => {
        const sent = factIds(push);
        if (sent.includes(refused.fact)) {
          if (first.length === 0) first = seedOwnFacts(2, "send");
          return tooLarge(body);
        }
        if (second.length === 0 && sent.includes(first[0]!)) second = seedOwnFacts(2, "send");
        return null;
      };
      await until("both pairs leave", () => second.length === 2 && [...first, ...second].every(upstreamHolds));
      await until("the fact is refused again after them", () => refusals().length >= 3);

      expect(refusals().map(factIds), "the fact goes alone").toEqual(refusals().map(() => [refused.fact]));
      expect(pushesOf(second[0]!).map(factIds)).toContainEqual(second);
      expect([upstreamHolds(refused.fact), ownFactsOf(refused.lot).map((fact) => fact.shared), sentSeq() < refused.seq]).toEqual([
        false,
        [0],
        true,
      ]);
      expect((await syncStatus()).lot_blocked_facts).toBe(blocked + 1);

      factsAnswer = null;
      await until("the fact leaves once the bound is lifted", () => upstreamHolds(refused.fact));
      await replicaPasses(2);
      expect((await syncStatus()).lot_blocked_facts ?? 0).toBe(blocked);
    } finally {
      factsAnswer = null;
      forgetSeededFacts();
      forgetOwnFact(refused);
    }
  },
  SLOW
);

const RECEIPT_BOUND = 1_048_576;
const PAGE_BOUND = 67_108_864;
/** A cancelled answer is let go of at once; one only dropped is closed on a later collection or at the request deadline. */
const HUNG_UP_MS = 300;

interface EndlessSeen {
  sent: number;
  cancelled: boolean;
}

/** An answer that never ends: `seen` counts the bytes the server handed out and whether the replica hung up. */
function endlessAnswer(status: number, head: string): { response: Response; seen: EndlessSeen } {
  const seen: EndlessSeen = { sent: head.length, cancelled: false };
  const filler = new Uint8Array(65_536).fill(120);
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => controller.enqueue(new TextEncoder().encode(head)),
    pull: (controller) => {
      seen.sent += filler.length;
      controller.enqueue(filler);
    },
    cancel: () => {
      seen.cancelled = true;
    },
  });
  return { response: new Response(body, { status }), seen };
}

const declaredServers: { stop(closeActive?: boolean): void }[] = [];

/**
 * An answer that announces `declaredLength` bytes and sends none: Bun.serve rewrites the Content-Length of a Response,
 * so the head is written on a raw socket the proxy sends the replica to. A replica that refuses on the declared length
 * and lets go closes the socket at once; one that waits for the body is ended by its request deadline.
 */
function declaredAnswer(status: number, declaredLength: number): { response: Response; seen: EndlessSeen } {
  const seen: EndlessSeen = { sent: 0, cancelled: false };
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket) {
        socket.write(`HTTP/1.1 ${status} Answer\r\ncontent-length: ${declaredLength}\r\nconnection: close\r\n\r\n`);
      },
      close() {
        seen.cancelled = true;
      },
      error() {
        seen.cancelled = true;
      },
    },
  });
  declaredServers.push(server);
  return { response: Response.redirect(`http://127.0.0.1:${server.port}/answer`, 307), seen };
}

afterAll(() => {
  for (const server of declaredServers) server.stop(true);
});

/** Whether the replica lets go of an answer within `HUNG_UP_MS` of the moment it was served. */
async function hungUp(seen: EndlessSeen): Promise<boolean> {
  const deadline = Date.now() + HUNG_UP_MS;
  while (!seen.cancelled && Date.now() < deadline) await Bun.sleep(25);
  return seen.cancelled;
}

test.each<[string, number | undefined, number]>([
  ["with no length declared", undefined, RECEIPT_BOUND * 8],
  ["with a declared length past the bound", RECEIPT_BOUND + 1, RECEIPT_BOUND],
])(
  "an answer past the bound of its route %s is cut and read as empty, so a 413 stays a 413 and none of its body is logged",
  async (_, declaredLength, sentAtMost) => {
    holdFacts();
    const refused = await ownFact();
    const sentinel = `SENTINEL${randomUUID().replaceAll("-", "")}`;
    const answers: EndlessSeen[] = [];
    try {
      factsAnswer = (push) => {
        if (!factIds(push).includes(refused.fact)) return null;
        const answer = declaredLength === undefined ? endlessAnswer(413, sentinel) : declaredAnswer(413, declaredLength);
        answers.push(answer.seen);
        return answer.response;
      };
      await until("the endless answer is served", () => answers.length > 0);
      expect(await hungUp(answers[0]!), "the replica lets go of the answer").toBe(true);

      expect(answers[0]!.sent, "the answer is cut near its bound, not read to its end").toBeLessThan(sentAtMost);
      await until("the 413 is acted on as a 413", () => replicaLog().includes(`lot fact ${refused.fact} of lot ${refused.lot} answered 413 alone`));
      expect(replicaLog(), "the cut is traced with its status and bound").toContain(`answered 413 with a body over ${RECEIPT_BOUND} bytes, read as empty`);
      expect(replicaLog(), "nothing of the body is logged").not.toContain(sentinel);
    } finally {
      factsAnswer = null;
      forgetOwnFact(refused);
    }
  },
  SLOW
);

test(
  "a success answer past the bound is cut and fails the push, traced with its status and none of its body",
  async () => {
    const sentinel = `SENTINEL${randomUUID().replaceAll("-", "")}`;
    const answers: EndlessSeen[] = [];
    factsAnswer = () => {
      const answer = endlessAnswer(200, sentinel);
      answers.push(answer.seen);
      return answer.response;
    };
    const own = await ownFact();
    try {
      await until("the endless answer is served", () => answers.length > 0);
      expect(await hungUp(answers[0]!), "the replica lets go of the answer").toBe(true);

      expect(answers[0]!.sent, "the answer is cut near its bound, not read to its end").toBeLessThan(RECEIPT_BOUND * 8);
      await until("the push is said to have failed", () => replicaLog().includes(`/roadmap/sync/push answered 200 with a body over ${RECEIPT_BOUND} bytes`));
      expect(
        replicaLog().split("\n").filter((line) => line.includes(own.lot) && line.includes("(no answer)")),
        "the push counts as unanswered, not as an empty receipt"
      ).toHaveLength(1);
      expect(upstreamHolds(own.fact), "an unusable answer settles nothing").toBe(false);
      expect(replicaLog(), "nothing of the body is logged").not.toContain(sentinel);
    } finally {
      factsAnswer = null;
      forgetOwnFact(own);
    }
  },
  SLOW
);

test(
  "a 413 declaring a length past the page bound still refuses the relayed decision as too large",
  async () => {
    const { conflict } = await conflicted();
    const body = await decided(conflict);
    const large = { ...body, resolution_id: randomUUID() };
    const answers: EndlessSeen[] = [];
    try {
      relayAnswer = () => {
        const answer = declaredAnswer(413, PAGE_BOUND + 1);
        answers.push(answer.seen);
        return answer.response;
      };
      expect(await resolveAt(replica, large)).toEqual(pendingAnswer(large));
      await until("the refusal is shown", () => holds(replica, "roadmap_lot_pending_resolutions", "refused IS NOT NULL AND conflict_id", conflict));

      expect(await waiting()).toEqual([waitingEntry(large, "refused", "lot_resolution_too_large")]);
      expect(await hungUp(answers[0]!), "the replica lets go of the answer").toBe(true);
    } finally {
      relayAnswer = null;
      forgetResolutions();
    }
  },
  SLOW
);

test(
  "a 413 to a lot mutation declaring a length past the page bound blocks the entry as too large",
  async () => {
    forgetGestures();
    await createLot("too large lot");
    const { mutation_id } = journal()[0]!;
    const answers: EndlessSeen[] = [];
    try {
      queueDeltaAnswer = () => {
        const answer = declaredAnswer(413, PAGE_BOUND + 1);
        answers.push(answer.seen);
        return answer.response;
      };
      sendLots();
      await until("the entry is blocked", () => blockedEntries()[0]?.[1] != null);

      expect(blockedEntries()).toEqual([[mutation_id, "lot_delta_too_large"]]);
      expect(await hungUp(answers[0]!), "the replica lets go of the answer").toBe(true);
    } finally {
      queueDeltaAnswer = null;
      forgetGestures();
    }
  },
  SLOW
);

test(
  "a non-JSON answer to a push of lot facts is traced with its route and status, and none of its body",
  async () => {
    const sentinel = `SENTINEL${randomUUID().replaceAll("-", "")}`;
    // A lot is said once while it is stuck: the first answer it gets must be this one.
    factsAnswer = () => new Response(`${sentinel} proxy restarting`, { status: 200 });
    const own = await ownFact();
    try {
      await until("the batch is sent twice", () => pushesOf(own.fact).length >= 2);

      expect(replicaLog(), "the failure names the route and the status").toContain("/roadmap/sync/push answered 200 with a body that is not JSON");
      expect(replicaLog(), "nothing of the body is logged").not.toContain(sentinel);
    } finally {
      factsAnswer = null;
      forgetOwnFact(own);
    }
  },
  SLOW
);

test(
  "a fact refused 413 alone and then refused for good is counted once",
  async () => {
    holdFacts();
    const refused = await ownFact();
    const blocked = (await syncStatus()).lot_blocked_facts ?? 0;
    try {
      const from = factPushes.length;
      factsAnswer = () => tooLarge();
      await until("the fact is refused 413", () => factPushes.length >= from + 2);
      factsAnswer = () =>
        Response.json({ broker_id: upstreamBrokerId, error: "refused for a test", code: "lot_fact_invalid", fact_index: 0 }, { status: 400 });
      const then = factPushes.length;
      await until("the fact is sent again", () => factPushes.length > then);
      await replicaPasses(2);

      expect((await syncStatus()).lot_blocked_facts).toBe(blocked + 1);
    } finally {
      factsAnswer = null;
      forgetOwnFact(refused);
    }
    await replicaPasses(2);
  },
  SLOW
);

/**
 * Runs `body` with a replica started for it, which the proxy and the helpers take for the flagged one: the byte
 * budget its process holds ends with it.
 */
async function onReplicaOfItsOwn(body: () => Promise<void>): Promise<void> {
  const shared = { replica, replicaId, plainPulls: plainPulls.length };
  const own = await startBroker({ ...replicaEnv(), CLAUDE_PEERS_LOT_OFFLINE: "1" });
  try {
    holdFacts();
    replica = own;
    replicaId = meta(own, "replica_id")!;
    await until("it binds the upstream", () => meta(own, "lot_upstream_broker_id") === upstreamBrokerId);
    await body();
  } finally {
    await stopBroker(own);
    ({ replica, replicaId } = shared);
    // The shared flagged replica was taken for an unflagged one meanwhile.
    plainPulls.length = shared.plainPulls;
    factsAnswer = null;
    rewrite = null;
  }
}

type FactsAnswer = (push: Answer) => Response;

const PADDING = 60_000;
const sizesFrom = (from: number): number[] => factPushes.slice(from).map((push) => push.facts.length);
const tooLargeFrom =
  (count: number): FactsAnswer =>
  (push) =>
    push.facts.length >= count ? tooLarge() : everyFactTaken(push);
/** Waits for the cursor to pass the last of `ids`, seeded in that order. */
function allLeave(ids: string[]): Promise<void> {
  const last = lastSeq(ids.slice(-1));
  return until("the cursor passes the last fact", () => sentSeq() >= last);
}

/** Facts seeded behind a held upstream, which answers with `answer` every push from `from` on. */
function offer(count: number, answer: FactsAnswer, kind: "send" | "settle" = "settle", padding = PADDING) {
  holdFacts();
  const ids = seedOwnFacts(count, kind, padding);
  const from = factPushes.length;
  factsAnswer = answer;
  return { ids, from };
}

/** Drops the seeded facts, and waits until no push built from them is still on its way. */
async function dropSeededFacts(): Promise<void> {
  holdFacts();
  forgetSeededFacts();
  await replicaPasses(2);
}

test(
  "a byte budget lowered by a 413 on several facts doubles on every eighth receipt of the bound broker, which no other answer is",
  () =>
    onReplicaOfItsOwn(async () => {
      const held = () => [
        rows(replica, "SELECT fact_id, shared FROM roadmap_lot_facts ORDER BY seq"),
        meta(replica, "lot_facts_sent_seq"),
        rows(replica, "SELECT * FROM roadmap_queue_receipts"),
      ];
      const [lone] = seedOwnFacts(1, "send") as [string];
      const before = held();
      const first = factPushes.length;
      factsAnswer = (push) => Response.json(named(push), { status: 413 });
      await until("the fact is refused", () => factPushes.length > first);
      await replicaPasses(3);
      expect([held(), upstreamHolds(lone)], "a 413 that carries a full receipt of the bound broker").toEqual([before, false]);
      await dropSeededFacts();
      const blocked = (await syncStatus()).lot_blocked_facts;

      const four = seedOwnFacts(4, "settle", PADDING);
      await until("the batch goes twice under the outage", () => pushesOf(...four).length >= 2);
      expect(pushesOf(...four).filter((push) => push.facts.length !== 4), "an outage lowers nothing").toEqual([]);
      let from = factPushes.length;
      factsAnswer = tooLargeFrom(4);
      await allLeave(four);
      expect(sizesFrom(from), "half the weight of the refused batch").toEqual([4, 2, 2]);
      expect((await syncStatus()).lot_blocked_facts, "a batch is not a blocked fact").toBe(blocked);

      ({ from } = offer(4, (push) => Response.json({ accepted: factIds(push), replayed: [], diverged: [] })));
      await until("seven answers naming no broker", () => factPushes.length >= from + 7);
      expect(sizesFrom(from).filter((size) => size !== 2), "an answer naming no broker raises nothing").toEqual([]);
      await dropSeededFacts();

      ({ from } = offer(1, () => tooLarge(), "settle", 4 * PADDING));
      await until("seven refusals of a fact alone", () => factPushes.length >= from + 7);
      expect(sizesFrom(from).filter((size) => size !== 1)).toEqual([]);
      await dropSeededFacts();

      let offered = offer(16, everyFactTaken);
      await allLeave(offered.ids);
      expect(sizesFrom(offered.from), "the eighth receipt doubles the budget").toEqual([2, 2, 2, 2, 2, 2, 4]);

      offered = offer(6, everyFactTaken);
      await allLeave(offered.ids);
      expect(sizesFrom(offered.from), "doubled, and not lifted whole").toEqual([4, 2]);

      offered = offer(4, tooLargeFrom(4));
      await allLeave(offered.ids);
      expect(sizesFrom(offered.from)).toEqual([4, 2, 2]);
      offered = offer(16, everyFactTaken);
      await allLeave(offered.ids);
      expect(sizesFrom(offered.from), "the receipts are counted from the last 413 on").toEqual([2, 2, 2, 2, 2, 2, 4]);
    }),
  SLOW
);

test(
  "a byte budget doubles back no further than it started, and a binding to another broker starts it whole",
  () =>
    onReplicaOfItsOwn(async () => {
      const lower = async () => {
        const { ids, from } = offer(40, tooLargeFrom(21));
        await allLeave(ids);
        expect(sizesFrom(from)).toEqual([34, 17, 17, 6]);
      };
      await lower();
      // With the three receipts of the lighter batches, sixteen.
      for (let receipt = 0; receipt < 13; receipt++) await allLeave(offer(1, everyFactTaken, "send").ids);
      const whole = offer(40, everyFactTaken);
      await allLeave(whole.ids);
      expect(sizesFrom(whole.from), "two doublings stop at the most a batch weighs").toEqual([34, 6]);

      await lower();
      const other = "broker-second-upstream";
      holdFacts();
      rewrite = (answer) => void (answer.broker_id = other);
      sql(replica, "DELETE FROM roadmap_sync_meta WHERE key = 'lot_upstream_broker_id'");
      await until("another broker is bound", () => meta(replica, "lot_upstream_broker_id") === other);
      const rebound = offer(40, (push) => Response.json(named(push, { broker_id: other })));
      await allLeave(rebound.ids);
      expect(sizesFrom(rebound.from), "what was lowered for the broker bound before does not follow").toEqual([34, 6]);
    }),
  SLOW
);
