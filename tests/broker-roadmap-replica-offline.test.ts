// What a replica reads of lots processed offline, over two real brokers with the
// flag on. A proxy this file controls records each pull and may rewrite its
// answer; a third replica with the flag off witnesses what stays unchanged.
// Every wait is on a condition of one of the brokers, never on a duration.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  LOT_FACT_PAGE,
  LOT_READING_ITEMS_MAX,
  LOT_STATE_PAGE,
  LOT_TOMBSTONE_PAGE,
} from "../shared/roadmap-lot-sync.ts";
import { openBrokerDb, startBroker, stopBroker, type TestBroker } from "./_helper.ts";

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

beforeAll(async () => {
  upstream = await startBroker({
    CLAUDE_PEERS_BROKER_TOKEN: bearer,
    CLAUDE_PEERS_SERVE_REPLICAS: "1",
    CLAUDE_PEERS_LOT_OFFLINE: "1",
  });
  upstreamBrokerId = meta(upstream, "broker_id")!;
  proxy = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "POST" ? await req.text() : undefined;
      const response = await fetch(`${upstream.url}${url.pathname}${url.search}`, {
        method: req.method,
        headers: { "content-type": "application/json", authorization: req.headers.get("authorization") ?? "" },
        body,
      });
      if (url.pathname === "/roadmap/sync/queue-delta" && body?.includes(replicaId)) queueDeltas += 1;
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
  const replicaEnv = {
    CLAUDE_PEERS_BROKER_URL: `http://127.0.0.1:${proxy.port}`,
    CLAUDE_PEERS_BROKER_TOKEN: bearer,
    CLAUDE_PEERS_OFFLINE_REPLICA: "1",
    CLAUDE_PEERS_SYNC_TICK_MS: "200",
  };
  replica = await startBroker({ ...replicaEnv, CLAUDE_PEERS_LOT_OFFLINE: "1" });
  replicaId = meta(replica, "replica_id")!;
  plain = await startBroker(replicaEnv);
}, SLOW);

afterAll(async () => {
  proxy?.stop(true);
  await Promise.all([plain, replica, upstream].filter(Boolean).map(stopBroker));
});

let heldLot = "";
let heldFact = "";

test(
  "facts, tombstones and conflict summaries are read as observations bound to the upstream, and open no execution",
  async () => {
    heldLot = upstreamLot();
    const card = await upstreamCard("observed");
    const fact = startFact(heldLot);
    heldFact = fact.fact_id;
    await upstreamFact(fact);
    const purged = purgedLot();
    const conflict = upstreamConflict(heldLot, card);

    await until(
      "the observations reach the replica",
      () => replicaHasFact(heldFact) && replicaHasTombstone(purged) && replicaHasConflict(conflict)
    );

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

test.each<[string, (answer: Answer) => void]>([
  ["another broker id", (answer) => void (answer.broker_id = "broker-somebody-else")],
  ["no offline lots", withoutOfflineLots],
])(
  "once bound, a page naming %s brings card content and places nothing until the bound upstream is back",
  async (_, disguise) => {
    const queued = await upstreamCard("queued here while away");
    const moved = await upstreamCard("still here");
    await until("both cards arrive", () => replicaHasCard(queued) && replicaHasCard(moved));
    rewrite = (answer) => {
      disguise(answer);
      answer.lot_queue_revs = { [PK]: { default: 4242 } };
    };
    await furtherPulls(1);
    const sent = queueDeltas;
    await post(replica, "/roadmap/upsert", { project_key: PK, id: queued, queue: 1, by: "offline-seeder" });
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

    rewrite = null;
    await until(
      "the bound upstream places the cards and takes the move",
      () =>
        placed(moved)?.lot_id === lot && placed(born)?.lot_id === lot && replicaHasLot(lot) && pendingMoves().length === 0
    );
    expect([placed(moved)?.queue, queueDeltas > sent]).toEqual([3, true]);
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
         title = 'freed away' WHERE id = ?`,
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
    rewrite = withoutOfflineLots;
    await furtherPulls(1);
    sql(replica, "DELETE FROM roadmap_sync_meta WHERE key = 'lot_upstream_broker_id'");
    const lot = upstreamLot();

    await until("the lot is adopted", () => replicaHasLot(lot));
    rewrite = null;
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
