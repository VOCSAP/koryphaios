// The upstream half of the replication protocol, exercised against a single
// broker: paging and its cap, the four push outcomes, the lock relay (claim,
// re-assertion, contested annotation, release), the sweep exemption a relayed
// lock lives by, and the two projections that must never carry a credential
// across the boundary.

import { test, expect, beforeAll, afterAll } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reachedWithin } from "./_bounded-await.ts";
import {
  startBroker as startPlainBroker,
  stopBroker,
  livePid,
  deckAuthored,
  lotAuthored,
  FIXTURE_OPERATOR,
  FIXTURE_OPERATOR_ID,
  type TestBroker,
  openBrokerDb,
  seedLotExecution,
  behindWriter,
} from "./_helper.ts";
import { buildAuthProof, deriveOperatorId, generateCredential } from "../shared/approval.ts";
import { COUNT_QUERIES_HEADER, PLAN_LOG_ENV, QUERY_COUNT_HEADER } from "./_query-count.ts";
import { buildRoadmapAppendHeader } from "../shared/roadmap-append.ts";
import { ROADMAP_TITLE_MAX } from "../shared/roadmap-title.ts";
import {
  LOT_DELTA_EXECUTIONS_MAX,
  LOT_FRONTIER_MAX,
  canonicalAutonomousDelta,
  canonicalLotFact,
  parseAutonomousDelta,
  type LotBase,
  type LotFact,
} from "../shared/roadmap-lot-sync.ts";
import { QUEUE_DELTA_MAX_IDS, queueToWaves } from "../shared/roadmap-queue-delta.ts";
import { ROADMAP_FILE_FORMAT, type RoadmapLot } from "../shared/roadmap-lot.ts";
import type {
  RoadmapLotConflictDetail,
  RoadmapLotMutationResponse,
  RoadmapSyncConflictsResponse,
  RoadmapSyncLotResolveResponse,
  RegisterResponse,
  RoadmapContextDocument,
  RoadmapContextDocumentSyncPullResponse,
  RoadmapContextDocumentSyncPushResponse,
  RoadmapItem,
  RoadmapLotQueueDeltaConflict,
  RoadmapLotQueueDeltaResponse,
  RoadmapQueueDeltaConflict,
  RoadmapQueueDeltaResponse,
  RoadmapSyncFactsResponse,
  RoadmapSyncLockClaimResponse,
  RoadmapSyncLockReleaseResponse,
  RoadmapSyncPullResponse,
  RoadmapSyncPushConflict,
  RoadmapSyncPushItem,
  RoadmapSyncPushResponse,
  RoadmapSyncRow,
  RoadmapSyncStatus,
} from "../shared/types.ts";

const PK = "github.com/vocsap/sync-routes-repo";
const R1 = "replica-one";
const R2 = "replica-two";
/**
 * An upstream in this file is two opt-ins, not one: `serve_replicas` for the
 * ROLE and a broker_token to authenticate the replicas that take it up. Every
 * upstream here runs with both and every request carries the Bearer;
 * `startPlainBroker` is used raw only where the absence of one of the two IS
 * the subject.
 */
const TOKEN = "sync-routes-token";
/** A second operator the offline upstream trusts beside the fixture one. */
const SECOND_OPERATOR = generateCredential();
const planLog = join(tmpdir(), `cp-plan-${crypto.randomUUID()}.log`);

function startBroker(env: Record<string, string> = {}): Promise<TestBroker> {
  return startPlainBroker({
    CLAUDE_PEERS_BROKER_TOKEN: TOKEN,
    CLAUDE_PEERS_SERVE_REPLICAS: "1",
    ...env,
  });
}

async function post<T = unknown>(url: string, body: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as T };
}

type UpsertRes = { item: RoadmapItem };

function pushItem(overrides: Partial<RoadmapSyncPushItem> & { id: string }): RoadmapSyncPushItem {
  return {
    project_key: PK,
    kind: "feature",
    title: "pushed card",
    description: "",
    rationale: "",
    context: "",
    priority: "could",
    value: "medium",
    effort: "medium",
    status: "planned",
    triage: null,
    tags: [],
    depends_on: [],
    deleted_at: null,
    queue: null,
    directive: null,
    target_peer_ids: [],
    inactive: false,
    created_by: "agent-replica",
    updated_by: "agent-replica",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function syncDocument(id: string, units: RoadmapContextDocument["units"]): RoadmapContextDocument {
  return {
    id,
    roadmap_item_id: "card-document-sync",
    project_key: PK,
    created_by: "cli:document-host:document-user",
    created_at: "2026-09-23T14:00:00.000Z",
    units,
  };
}

function documentTimestamp(index: number): string {
  return new Date(Date.UTC(2026, 8, 23, 14, 0, index)).toISOString();
}

function documentUnits(prefix: string, count: number, raw: string): RoadmapContextDocument["units"] {
  return Array.from({ length: count }, (_, position) => ({
    id: `${prefix}-unit-${position}`,
    source_target: position === 0 ? "body" : documentTimestamp(position),
    raw,
    deported_at: "2026-09-23T14:00:00.000Z",
    position,
  }));
}

function documentableContext(count: number, text: string): { context: string; targets: string[] } {
  const targets = ["body"];
  let context = text;
  for (let index = 1; index < count; index += 1) {
    const target = documentTimestamp(index);
    targets.push(target);
    context += `${buildRoadmapAppendHeader(target, "agent-local")}${text}`;
  }
  return { context, targets };
}

function pull(b: TestBroker, since_rev: number, limit?: number) {
  return post<RoadmapSyncPullResponse & { error?: string }>(`${b.url}/roadmap/sync/pull`, {
    replica_id: R1,
    since_rev,
    ...(limit === undefined ? {} : { limit }),
  });
}

/** A pull from the last card on: the page that ends the cards, whatever the table holds. */
function pullPastCards(b: TestBroker, extra: Record<string, unknown> = {}) {
  const { rev } = offlineRows<{ rev: number }>(b, "SELECT COALESCE(MAX(rev), 0) AS rev FROM roadmap_items")[0]!;
  return post<RoadmapSyncPullResponse & { error?: string }>(`${b.url}/roadmap/sync/pull`, {
    replica_id: R1,
    since_rev: rev,
    ...extra,
  });
}

async function pollUntil<T>(
  budgetMs: number,
  intervalMs: number,
  check: () => Promise<{ done: boolean; value: T }>
): Promise<T> {
  const deadline = Date.now() + budgetMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    const { done, value } = await check();
    last = value;
    if (done) return value;
    await Bun.sleep(intervalMs);
  }
  throw new Error(`pollUntil timed out after ${budgetMs}ms; last observed: ${JSON.stringify(last)}`);
}

// Started once for the file: a test isolates itself by its own ids, and starts its own broker only for a different env, an empty table or a sweep it waits for.
let shared: TestBroker;
let openUpstream: TestBroker;
let noRole: TestBroker;
let bare: TestBroker;
let deadReplica: TestBroker;
let offline: TestBroker;
let openOffline: TestBroker;

beforeAll(async () => {
  [shared, openUpstream, noRole, bare, deadReplica, offline, openOffline] = await Promise.all([
    startBroker(),
    startPlainBroker({ CLAUDE_PEERS_SERVE_REPLICAS: "1" }),
    startPlainBroker({ CLAUDE_PEERS_BROKER_TOKEN: TOKEN }),
    startPlainBroker(),
    startBroker({
      CLAUDE_PEERS_BROKER_URL: "http://127.0.0.1:9",
      CLAUDE_PEERS_OFFLINE_REPLICA: "1",
      CLAUDE_PEERS_SYNC_TICK_MS: "60000",
    }),
    startPlainBroker(
      {
        CLAUDE_PEERS_BROKER_TOKEN: TOKEN,
        CLAUDE_PEERS_SERVE_REPLICAS: "1",
        CLAUDE_PEERS_LOT_OFFLINE: "1",
        [PLAN_LOG_ENV]: planLog,
      },
      {
        command: ["bun", "--preload", "./tests/_query-count.ts", "broker.ts"],
        trustedOperators: [FIXTURE_OPERATOR.publicKey, SECOND_OPERATOR.publicKey],
      }
    ),
    startPlainBroker({ CLAUDE_PEERS_SERVE_REPLICAS: "1", CLAUDE_PEERS_LOT_OFFLINE: "1" }),
  ]);
}, 30_000);

afterAll(async () => {
  await Promise.all(
    [shared, openUpstream, noRole, bare, deadReplica, offline, openOffline].map((b) => (b ? stopBroker(b) : undefined))
  );
  rmSync(planLog, { force: true });
});

test.concurrent("pull pages by rev, answers a cursor, and caps the page size at 500", async () => {
  const b = await startBroker();
  try {
    const ids: string[] = [];
    for (const title of ["first", "second", "third"]) {
      const created = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
        project_key: PK,
        by: "agent-pull",
        title,
      });
      ids.push(created.body.item.id);
    }

    const page = await pull(b, 0, 2);
    expect(page.status).toBe(200);
    expect(page.body.items.map((i) => i.id)).toEqual([ids[0]!, ids[1]!]);
    expect(page.body.next_rev).toBe(page.body.items[1]!.rev);

    const rest = await pull(b, page.body.next_rev);
    expect(rest.body.items.map((i) => i.id)).toEqual([ids[2]!]);

    const drained = await pull(b, rest.body.next_rev);
    expect([
      "an empty page leaves the cursor where it was",
      drained.body.items.length,
      drained.body.next_rev,
    ]).toEqual(["an empty page leaves the cursor where it was", 0, rest.body.next_rev]);

    // 520 rows written straight into the table so the cap is measured, not
    // assumed: the triggers stamp them exactly as a route write would.
    const db = openBrokerDb(b.dbPath);
    const insert = db.prepare(
      "INSERT INTO roadmap_items (id, project_key, kind, title, created_at, updated_at) VALUES (?, ?, 'feature', ?, datetime('now'), datetime('now'))"
    );
    const bulk = db.transaction(() => {
      for (let i = 0; i < 520; i++) insert.run(`bulk-${i}`, PK, `bulk card ${i}`);
    });
    bulk();
    db.close();

    const capped = await pull(b, 0, 10_000);
    expect([
      "a caller asking for more than the cap gets one capped page, not the whole table",
      capped.body.items.length,
    ]).toEqual([
      "a caller asking for more than the cap gets one capped page, not the whole table",
      500,
    ]);
    const defaulted = await pull(b, 0);
    expect(defaulted.body.items.length).toBe(500);
  } finally {
    await stopBroker(b);
  }
}, 30_000);

test.concurrent("a relayed lock survives the owner-gone sweep while its relay is fresh, and falls once it goes quiet", async () => {
  // No peers row upstream carries 'agent-remote' -- that is the whole point:
  // the agent is registered on the replica, so without the relay exemption
  // the owner-gone clause would release this lock on its first pass.
  const b = await startBroker({
    CLAUDE_PEERS_LOCK_TTL_SEC: "3600",
    CLAUDE_PEERS_LOCK_GRACE_SEC: "30",
    CLAUDE_PEERS_LOCK_SWEEP_SEC: "1",
  });
  try {
    const created = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
      project_key: PK,
      by: "agent-seed",
      title: "relayed through the sweep",
    });
    const id = created.body.item.id;
    const claim = await post<RoadmapSyncLockClaimResponse>(`${b.url}/roadmap/sync/lock`, {
      replica_id: R1,
      id,
      action: "claim",
      owner: { peer_id: "agent-remote", group_id: "default" },
    });
    expect(claim.status).toBe(200);

    // A lock nobody relays and no peer owns falls on the first sweep after it
    // is taken, which is what proves a pass ran past the relayed one below.
    const ghost = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
      project_key: PK,
      by: "agent-ghost",
      title: "owner gone, nobody relays it",
      status: "in_progress",
    });
    expect(ghost.body.item.locked).toBe(true);
    await pollUntil(12_000, 100, async () => {
      const page = await pull(b, 0);
      return { done: !page.body.items.find((i) => i.id === ghost.body.item.id)!.locked, value: null };
    });

    // The pass that took the ghost left the relayed lock, whose heartbeat is fresh.
    const held = await pull(b, 0);
    expect([
      "a lock relayed by a live replica survives the owner-gone sweep",
      held.body.items.find((i) => i.id === id)!.locked,
    ]).toEqual(["a lock relayed by a live replica survives the owner-gone sweep", true]);

    // The replica goes quiet: the relay ages past the grace window exactly
    // like an owner's own silence would.
    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE roadmap_items SET lock_relay_seen = datetime('now', '-120 seconds') WHERE id = ?", [id]);
    db.close();

    const swept = await pollUntil(12_000, 300, async () => {
      const page = await pull(b, 0);
      const row = page.body.items.find((i) => i.id === id)!;
      return { done: !row.locked, value: row };
    });
    expect(swept.updated_by).toBe("lock-sweep");
  } finally {
    await stopBroker(b);
  }
}, 30_000);

test.concurrent("a replica with serve_replicas set warns at startup and still refuses to serve the routes", async () => {
  // The flag is dead config on a replica: chaining replicas is what the mode
  // refusal exists to prevent, and a role opt-in must never be able to undo it.
  // The warning is the other half -- an operator who set the flag must not read
  // his own replicas' 403s as a bug.
  const upstream = await startBroker();
  const replica = await startPlainBroker({
    CLAUDE_PEERS_BROKER_URL: upstream.url,
    CLAUDE_PEERS_BROKER_TOKEN: TOKEN,
    CLAUDE_PEERS_OFFLINE_REPLICA: "1",
    CLAUDE_PEERS_SERVE_REPLICAS: "1",
  });
  try {
    const health = (await (await fetch(`${replica.url}/health`)).json()) as {
      mode: string;
      serve_replicas: boolean;
    };
    expect(["the replica reports its mode", health.mode]).toEqual(["the replica reports its mode", "replica"]);
    expect([
      "/health reports the flag as configured, even where the broker will not act on it",
      health.serve_replicas,
    ]).toEqual([
      "/health reports the flag as configured, even where the broker will not act on it",
      true,
    ]);

    for (const [route, body] of [
      ["/roadmap/sync/pull", { replica_id: R1, since_rev: 0 }],
      [
        "/roadmap/sync/push",
        { replica_id: R1, item: pushItem({ id: "card-chained" }), expected_content_rev: null },
      ],
      [
        "/roadmap/sync/lock",
        { replica_id: R1, id: "card-chained", action: "claim", owner: { peer_id: "agent-x", group_id: null } },
      ],
    ] as const) {
      const res = await post<{ error?: string }>(`${replica.url}${route}`, body);
      expect([`${route}: a replica with the flag still refuses`, res.status]).toEqual([
        `${route}: a replica with the flag still refuses`,
        403,
      ]);
      expect([
        `${route}: the refusal is the replica-mode one, not the role one`,
        (res.body.error ?? "").includes("this broker is a replica"),
      ]).toEqual([`${route}: the refusal is the replica-mode one, not the role one`, true]);
      expect([
        `${route}: a replica never answers with the serve_replicas hint`,
        (res.body.error ?? "").includes("serve_replicas"),
      ]).toEqual([`${route}: a replica never answers with the serve_replicas hint`, false]);
    }

    // A pristine replica publishes the counter at zero rather than omitting it:
    // a poller that reads `undefined` on a fresh broker cannot tell "nothing
    // replaced yet" from "this broker does not report it".
    const status = await post<RoadmapSyncStatus>(`${replica.url}/roadmap/sync/status`, {});
    expect([
      "a fresh replica publishes queue_replaced at zero",
      status.body.mode,
      status.body.queue_replaced,
    ]).toEqual(["a fresh replica publishes queue_replaced at zero", "replica", 0]);

    const logged = await Bun.file(join(replica.tmpDir, "logs", "broker.log")).text();
    expect(
      logged.includes("serve_replicas is set on a broker running in replica mode"),
      "the operator who set a flag the broker will not obey is told so at startup"
    ).toBe(true);
  } finally {
    await stopBroker(replica);
    await stopBroker(upstream);
  }
}, 30_000);

test.concurrent("a relayed lock survives the TTL clause too, while its relay keeps beating", async () => {
  // The TTL clause reads `updated_at`, which no lock claim refreshes: a replica
  // whose agent works for hours without writing the card has a live relay and a
  // stale row, and the sweep would take the lock away from an agent that is
  // demonstrably still there -- leaving the replica locked while the upstream
  // shows the card free.
  const b = await startBroker({
    CLAUDE_PEERS_LOCK_TTL_SEC: "5",
    CLAUDE_PEERS_LOCK_GRACE_SEC: "30",
    CLAUDE_PEERS_LOCK_SWEEP_SEC: "1",
  });
  try {
    const relayed = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
      project_key: PK,
      by: "agent-seed",
      title: "relayed through the TTL",
    });
    const claim = await post<RoadmapSyncLockClaimResponse>(`${b.url}/roadmap/sync/lock`, {
      replica_id: R1,
      id: relayed.body.item.id,
      action: "claim",
      owner: { peer_id: "agent-remote", group_id: "default" },
    });
    expect(claim.status).toBe(200);

    // A lock nobody relays, aged the same way: it must fall on the first sweep,
    // which is what proves the sweep ran at all during the window below.
    const ghost = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
      project_key: PK,
      by: "agent-ghost",
      title: "aged, nobody relays it",
      status: "in_progress",
    });
    expect(ghost.body.item.locked).toBe(true);

    const db = openBrokerDb(b.dbPath);
    db.run(
      "UPDATE roadmap_items SET updated_at = datetime('now', '-600 seconds') WHERE id IN (?, ?)",
      [relayed.body.item.id, ghost.body.item.id]
    );
    db.close();

    const fallen = await pollUntil(12_000, 300, async () => {
      const page = await pull(b, 0);
      const held = page.body.items.find((i) => i.id === relayed.body.item.id)!;
      expect([
        "a lock whose relay is beating is not stale, however old the row is",
        held.locked,
      ]).toEqual(["a lock whose relay is beating is not stale, however old the row is", true]);
      const other = page.body.items.find((i) => i.id === ghost.body.item.id)!;
      return { done: !other.locked, value: other };
    });
    expect(fallen.updated_by).toBe("lock-sweep");

    // The relay goes quiet: the row is stale AND unrelayed, and falls.
    const db2 = openBrokerDb(b.dbPath);
    db2.run("UPDATE roadmap_items SET lock_relay_seen = datetime('now', '-120 seconds') WHERE id = ?", [
      relayed.body.item.id,
    ]);
    db2.close();
    const swept = await pollUntil(12_000, 300, async () => {
      const page = await pull(b, 0);
      const row = page.body.items.find((i) => i.id === relayed.body.item.id)!;
      return { done: !row.locked, value: row };
    });
    expect(swept.updated_by).toBe("lock-sweep");
  } finally {
    await stopBroker(b);
  }
}, 30_000);

test.concurrent("a relay the sweep released leaves nothing behind, and cannot write behind the peer that took the card", async () => {
  // The sweep clears the lock but used to leave `lock_relay` pointing at the
  // replica that held it. A native peer then takes the card, and the push guard
  // -- which asks "is the holder MY relay?" -- reads that stale pointer and
  // lets the departed replica write straight through a lock it no longer has.
  const b = await startBroker({
    CLAUDE_PEERS_LOCK_TTL_SEC: "3600",
    CLAUDE_PEERS_LOCK_GRACE_SEC: "1",
    CLAUDE_PEERS_LOCK_SWEEP_SEC: "1",
  });
  try {
    const created = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
      project_key: PK,
      by: "agent-seed",
      title: "relayed, then swept, then taken",
    });
    const id = created.body.item.id;
    const claim = await post<RoadmapSyncLockClaimResponse>(`${b.url}/roadmap/sync/lock`, {
      replica_id: R1,
      id,
      action: "claim",
      owner: { peer_id: "agent-remote", group_id: "default" },
    });
    expect(claim.status).toBe(200);

    // The replica goes away for good: its heartbeat ages past the grace window
    // and the sweep reclaims the card.
    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE roadmap_items SET lock_relay_seen = datetime('now', '-120 seconds') WHERE id = ?", [id]);
    db.close();
    await pollUntil(12_000, 200, async () => {
      const page = await pull(b, 0);
      return { done: !page.body.items.find((i) => i.id === id)!.locked, value: null };
    });

    const swept = openBrokerDb(b.dbPath);
    const after = swept
      .query("SELECT lock_relay, lock_relay_seen, lock_contested_by FROM roadmap_items WHERE id = ?")
      .get(id) as { lock_relay: string | null; lock_relay_seen: string | null; lock_contested_by: string };
    swept.close();
    expect([
      "a released lock keeps no relay: the pointer that grants a replica its rights dies with it",
      after.lock_relay,
      after.lock_relay_seen,
      after.lock_contested_by,
    ]).toEqual([
      "a released lock keeps no relay: the pointer that grants a replica its rights dies with it",
      null,
      null,
      "[]",
    ]);

    // A native peer picks the card up.
    const reg = await post<RegisterResponse>(`${b.url}/register`, {
      pid: livePid(),
      cwd: "/work/sync-relay-taken",
      git_root: null,
      tty: null,
      summary: "",
      host: "sync-host",
      client_pid: livePid(),
      project_key: PK,
      group_id: "default",
      group_secret_hash: null,
    });
    const taken = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
      project_key: PK,
      id,
      by: reg.body.peer_id,
      instance_token: reg.body.instance_token,
      status: "in_progress",
    });
    expect([taken.body.item.locked, taken.body.item.locked_by]).toEqual([true, reg.body.peer_id]);

    const row = (await pull(b, 0)).body.items.find((i) => i.id === id)!;
    const pushed = await post<RoadmapSyncPushConflict>(`${b.url}/roadmap/sync/push`, {
      replica_id: R1,
      item: pushItem({ id, title: "written by a relay that no longer holds anything" }),
      expected_content_rev: row.content_rev,
    });
    expect([
      "the replica that used to relay this lock is a third party like any other",
      pushed.status,
      pushed.body.reason,
    ]).toEqual([
      "the replica that used to relay this lock is a third party like any other",
      409,
      "locked_upstream",
    ]);
    const stillTheirs = (await pull(b, 0)).body.items.find((i) => i.id === id)!;
    expect([
      "and it wrote nothing",
      stillTheirs.title,
      stillTheirs.locked_by,
    ]).toEqual(["and it wrote nothing", "relayed, then swept, then taken", reg.body.peer_id]);

    const release = await post<RoadmapSyncLockReleaseResponse>(`${b.url}/roadmap/sync/lock`, {
      replica_id: R1,
      id,
      action: "release",
      owner: { peer_id: "agent-remote", group_id: "default" },
    });
    expect([
      "nor can it release the lock it no longer relays",
      release.status,
      release.body.released,
      release.body.item?.locked,
    ]).toEqual(["nor can it release the lock it no longer relays", 200, false, true]);
  } finally {
    await stopBroker(b);
  }
}, 30_000);

test.concurrent("a push behind a relay whose heartbeat has gone stale is refused, sweep or no sweep", async () => {
  // The relay pointer alone is not a right: it is worth exactly as much as the
  // heartbeat behind it, the same measure the sweep uses to decide the agent is
  // still there. Swept out of the way here (a 1 h sweep interval) so the check
  // is the push guard's own and not the sweep's.
  const b = await startBroker({
    CLAUDE_PEERS_LOCK_TTL_SEC: "3600",
    CLAUDE_PEERS_LOCK_GRACE_SEC: "30",
    CLAUDE_PEERS_LOCK_SWEEP_SEC: "3600",
  });
  try {
    const created = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
      project_key: PK,
      by: "agent-seed",
      title: "relayed by a replica gone quiet",
    });
    const id = created.body.item.id;
    const claim = await post<RoadmapSyncLockClaimResponse>(`${b.url}/roadmap/sync/lock`, {
      replica_id: R1,
      id,
      action: "claim",
      owner: { peer_id: "agent-remote", group_id: "default" },
    });
    expect(claim.status).toBe(200);
    const fresh = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
      replica_id: R1,
      item: pushItem({ id, title: "written while the relay beats" }),
      expected_content_rev: claim.body.item.content_rev,
    });
    expect(["a beating relay writes behind its own lock", fresh.status]).toEqual([
      "a beating relay writes behind its own lock",
      200,
    ]);

    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE roadmap_items SET lock_relay_seen = datetime('now', '-120 seconds') WHERE id = ?", [id]);
    db.close();
    const stale = await post<RoadmapSyncPushConflict>(`${b.url}/roadmap/sync/push`, {
      replica_id: R1,
      item: pushItem({ id, title: "written after it went quiet" }),
      expected_content_rev: fresh.body.content_rev,
    });
    expect([
      "a relay that stopped beating no longer speaks for the agent behind it",
      stale.status,
      stale.body.reason,
    ]).toEqual([
      "a relay that stopped beating no longer speaks for the agent behind it",
      409,
      "locked_upstream",
    ]);
  } finally {
    await stopBroker(b);
  }
}, 30_000);

test("pull refuses a malformed cursor, page size or replica_id instead of clamping it", async () => {
  const b = shared;
  for (const body of [
    { replica_id: R1, since_rev: Number.NaN },
    { replica_id: R1, since_rev: 1.5 },
    { replica_id: R1, since_rev: -1 },
    { replica_id: R1, since_rev: "0" },
    { replica_id: R1, since_rev: 0, limit: Number.NaN },
    { replica_id: R1, since_rev: 0, limit: 0 },
    { replica_id: "no", since_rev: 0 },
    { replica_id: "has@sign-in-it", since_rev: 0 },
  ]) {
    const res = await post<{ error?: string }>(`${b.url}/roadmap/sync/pull`, body);
    expect([JSON.stringify(body), res.status]).toEqual([JSON.stringify(body), 400]);
  }
}, 20_000);

test("a pulled row never carries locked_by_token or operator_id, which the stored row does carry", async () => {
  const b = shared;
  const reg = await post<RegisterResponse>(`${b.url}/register`, {
    pid: livePid(),
    cwd: "/work/sync-projection",
    git_root: null,
    tty: null,
    summary: "",
    host: "sync-host",
    client_pid: livePid(),
    project_key: PK,
    group_id: "default",
    group_secret_hash: null,
  });
  const created = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
    project_key: PK,
    by: reg.body.peer_id,
    instance_token: reg.body.instance_token,
    title: "locked and signed",
    status: "in_progress",
  });
  const id = created.body.item.id;
  const signed = await post<UpsertRes>(
    `${b.url}/roadmap/upsert`,
    deckAuthored({ project_key: PK, id, description: "operator signed this" }, "/roadmap/upsert")
  );
  expect(signed.status).toBe(200);

  // The guarantee is only worth asserting if the columns are actually
  // populated: read them back before checking they do not travel.
  const db = openBrokerDb(b.dbPath);
  const stored = db
    .query("SELECT locked_by_token, operator_id FROM roadmap_items WHERE id = ?")
    .get(id) as { locked_by_token: string | null; operator_id: string | null };
  db.close();
  expect(stored.locked_by_token).not.toBeNull();
  expect(stored.operator_id).not.toBeNull();

  const page = await pull(b, 0);
  const row = page.body.items.find((i) => i.id === id)! as RoadmapSyncRow & Record<string, unknown>;
  expect([
    "a replica never receives the lock owner's instance_token",
    "locked_by_token" in row,
  ]).toEqual(["a replica never receives the lock owner's instance_token", false]);
  expect([
    "a replica never receives the operator signature of an upstream write",
    "operator_id" in row,
  ]).toEqual(["a replica never receives the operator signature of an upstream write", false]);
  expect([
    "a replica never receives a dispatch state tag, local to the broker that computed it",
    "dispatch_state_tag" in row,
  ]).toEqual(["a replica never receives a dispatch state tag, local to the broker that computed it", false]);
  expect(JSON.stringify(page.body), "no field of the pulled page holds the stored token's value").not.toContain(stored.locked_by_token!);
  // The rest of the lock state does travel: the point is the credential, not the lock.
  expect(row.locked).toBe(true);
  expect(row.locked_by).toBe(reg.body.peer_id);
}, 20_000);

test("push: fast-forward accepted, stale base refused, unknown base refused, insert only with a null base", async () => {
  const b = shared;
  // Insert: no base claimed, id unknown upstream.
  const inserted = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: "card-insert", title: "born on the replica" }),
    expected_content_rev: null,
  });
  expect(inserted.status).toBe(200);
  expect(inserted.body.item.title).toBe("born on the replica");
  expect([
    "a pushed card keeps the replica's attribution and reaches the upstream unqueued",
    inserted.body.item.created_by,
    inserted.body.item.queue,
  ]).toEqual([
    "a pushed card keeps the replica's attribution and reaches the upstream unqueued",
    "agent-replica",
    null,
  ]);
  const baseRev = inserted.body.content_rev;

  // Fast-forward: the base matches what the upstream holds.
  const forwarded = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: "card-insert", description: "second version" }),
    expected_content_rev: baseRev,
  });
  expect(forwarded.status).toBe(200);
  expect(forwarded.body.item.description).toBe("second version");
  expect(forwarded.body.content_rev).toBeGreaterThan(baseRev);

  // Stale base: the upstream moved since.
  const stale = await post<RoadmapSyncPushConflict>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: "card-insert", description: "third version" }),
    expected_content_rev: baseRev,
  });
  expect([
    "a stale base is a CONTENT divergence, and the body says so",
    stale.status,
    stale.body.error,
    stale.body.reason,
  ]).toEqual(["a stale base is a CONTENT divergence, and the body says so", 409, "conflict", "content"]);
  expect(stale.body.item?.description).toBe("second version");

  // A null base on an id the upstream already has is a divergence too.
  const collision = await post<RoadmapSyncPushConflict>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: "card-insert", description: "offline creation" }),
    expected_content_rev: null,
  });
  expect([collision.status, collision.body.item?.id, collision.body.reason]).toEqual([
    409,
    "card-insert",
    "content",
  ]);

  // A base claimed for a row the upstream does not have: nothing to
  // fast-forward from, and the empty item says so.
  const orphan = await post<RoadmapSyncPushConflict>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: "card-gone" }),
    expected_content_rev: 7,
  });
  expect([
    "a base for a row the upstream lost is refused with an empty item",
    orphan.status,
    orphan.body.item,
    orphan.body.reason,
  ]).toEqual([
    "a base for a row the upstream lost is refused with an empty item",
    409,
    null,
    "missing",
  ]);
}, 20_000);

test("push: the card date travels with adopted content, is never invented, and never moves on identical content", async () => {
  const b = shared;
  const D1 = "2026-03-01T00:00:00.000Z";
  const D2 = "2026-04-02T00:00:00.000Z";
  const D3 = "2026-05-03T00:00:00.000Z";
  const send = (item: RoadmapSyncPushItem, expected: number | null) =>
    post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
      replica_id: R1,
      item,
      expected_content_rev: expected,
    });

  const inserted = await send(pushItem({ id: "card-date-known", content_updated_at: D1 }), null);
  expect(inserted.status).toBe(200);
  expect(inserted.body.item.content_updated_at, "a new card carries the pushed date").toBe(D1);

  const withoutKey = await send(pushItem({ id: "card-date-absent" }), null);
  expect(withoutKey.body.item.content_updated_at, "an older replica sends no date: unknown, never now").toBeNull();
  const nullDate = await send(pushItem({ id: "card-date-null", content_updated_at: null }), null);
  expect(nullDate.body.item.content_updated_at).toBeNull();
  const garbage = await send(pushItem({ id: "card-date-garbage", content_updated_at: "yesterday" }), null);
  expect(garbage.status).toBe(200);
  expect(garbage.body.item.content_updated_at).toBeNull();

  const edited = await send(pushItem({ id: "card-date-known", description: "v2", content_updated_at: D2 }), inserted.body.content_rev);
  expect(edited.body.item.content_updated_at, "adopted content brings its own date").toBe(D2);

  const undated = await send(pushItem({ id: "card-date-known", description: "v3" }), edited.body.content_rev);
  expect(undated.body.item.content_updated_at, "adopted content without a date is unknown, not the previous date").toBeNull();

  const redated = await send(pushItem({ id: "card-date-known", description: "v4", content_updated_at: D2 }), undated.body.content_rev);
  expect(redated.body.item.content_updated_at).toBe(D2);

  const identical = await send(
    pushItem({ id: "card-date-known", description: "v4", content_updated_at: D3 }),
    redated.body.content_rev
  );
  expect(identical.status).toBe(200);
  expect(identical.body.item.content_updated_at, "identical content keeps the receiver's date whatever the wire says").toBe(D2);

  const queueOnly = await send(
    pushItem({ id: "card-date-known", description: "v4", queue: 4 }),
    identical.body.content_rev
  );
  expect(queueOnly.body.item.queue).toBe(4);
  expect(queueOnly.body.item.content_updated_at, "a queue-only push fabricates nothing").toBe(D2);
}, 20_000);

test("push is refused on a card the upstream work-locks for a holder this replica does not relay", async () => {
  const b = shared;
  const reg = await post<RegisterResponse>(`${b.url}/register`, {
    pid: livePid(),
    cwd: "/work/sync-push-lock",
    git_root: null,
    tty: null,
    summary: "",
    host: "sync-host",
    client_pid: livePid(),
    project_key: PK,
    group_id: "default",
    group_secret_hash: null,
  });
  const held = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
    project_key: PK,
    by: reg.body.peer_id,
    instance_token: reg.body.instance_token,
    title: "held by a native peer",
    status: "in_progress",
  });
  const heldRow = (await pull(b, 0)).body.items.find((i) => i.id === held.body.item.id)!;

  // The base is exactly what the upstream holds, so the ONLY thing refusing
  // this push is the work-lock -- the same answer a direct upsert gets.
  const refused = await post<RoadmapSyncPushConflict>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: held.body.item.id, title: "edited on the replica" }),
    expected_content_rev: heldRow.content_rev,
  });
  expect([
    "a card locked upstream by someone else refuses a replicated write, naming why",
    refused.status,
    refused.body.error,
    refused.body.reason,
    refused.body.item?.title,
  ]).toEqual([
    "a card locked upstream by someone else refuses a replicated write, naming why",
    409,
    "conflict",
    "locked_upstream",
    "held by a native peer",
  ]);
  const afterRefusal = (await pull(b, 0)).body.items.find((i) => i.id === held.body.item.id)!;
  const db = openBrokerDb(b.dbPath);
  const heldToken = (
    db.query("SELECT locked_by_token FROM roadmap_items WHERE id = ?").get(held.body.item.id) as {
      locked_by_token: string | null;
    }
  ).locked_by_token;
  db.close();
  expect([
    "a refused push writes nothing at all, the holder's own credential included",
    afterRefusal.title,
    afterRefusal.content_rev,
    heldToken !== null,
  ]).toEqual([
    "a refused push writes nothing at all, the holder's own credential included",
    "held by a native peer",
    heldRow.content_rev,
    true,
  ]);
  expect(
    JSON.stringify([refused.body, afterRefusal]),
    "neither the refused push reply nor the pulled row holds the holder's token value"
  ).not.toContain(heldToken!);

  const contested = await post<RoadmapSyncLockClaimResponse>(`${b.url}/roadmap/sync/lock`, {
    replica_id: R1,
    id: held.body.item.id,
    action: "claim",
    owner: { peer_id: "agent-remote", group_id: "default" },
  });
  const foreignRelease = await post<RoadmapSyncLockReleaseResponse>(`${b.url}/roadmap/sync/lock`, {
    replica_id: R1,
    id: held.body.item.id,
    action: "release",
    owner: { peer_id: "agent-remote", group_id: "default" },
  });
  expect(heldToken, "the premise: the row holds a token to look for").toBeTruthy();
  expect([contested.status, contested.body.item.id, foreignRelease.body.item?.id], "both replies render the held card").toEqual([
    409,
    held.body.item.id,
    held.body.item.id,
  ]);
  expect(
    JSON.stringify([contested.body, foreignRelease.body]),
    "neither sync/lock reply holds the holder's token value"
  ).not.toContain(heldToken!);
  const misdirected = await post(`${b.url}/roadmap/sync/lock`, {
    replica_id: R1,
    id: held.body.item.id,
    action: "claim",
    owner: { peer_id: "agent-remote", group_id: "default" },
    expected_broker_id: "broker-somebody-else",
  });
  const ownId = (misdirected.body as { broker_id: string }).broker_id;
  const named = await post(`${b.url}/roadmap/sync/lock`, {
    replica_id: R1,
    id: held.body.item.id,
    action: "claim",
    owner: { peer_id: "agent-remote", group_id: "default" },
    expected_broker_id: ownId,
  });
  expect([misdirected.status, named.status]).toEqual([409, 409]);
  expect(
    JSON.stringify([misdirected.body, named.body]),
    "neither a refusal for another broker nor a named reply holds the holder's token value"
  ).not.toContain(heldToken!);

  // The lock THIS replica relays is not somebody else's: its own agent's
  // edits keep flowing while it holds the card.
  const relayed = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
    project_key: PK,
    by: "agent-seed",
    title: "relayed by this replica",
  });
  const claim = await post<RoadmapSyncLockClaimResponse>(`${b.url}/roadmap/sync/lock`, {
    replica_id: R1,
    id: relayed.body.item.id,
    action: "claim",
    owner: { peer_id: "agent-remote", group_id: "default" },
  });
  expect(claim.status).toBe(200);
  const relayedPush = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: relayed.body.item.id, title: "edited behind our own lock" }),
    expected_content_rev: claim.body.item.content_rev,
  });
  expect([
    "the holder this replica relays is the replica itself: its push goes through",
    relayedPush.status,
    relayedPush.body.item?.title,
  ]).toEqual([
    "the holder this replica relays is the replica itself: its push goes through",
    200,
    "edited behind our own lock",
  ]);

  // ...and another replica's push on that same relayed lock is refused.
  const otherReplica = await post<RoadmapSyncPushConflict>(`${b.url}/roadmap/sync/push`, {
    replica_id: R2,
    item: pushItem({ id: relayed.body.item.id, title: "edited from elsewhere" }),
    expected_content_rev: relayedPush.body.content_rev,
  });
  expect([
    "a relay belongs to ONE replica: another one is refused like any third party",
    otherReplica.status,
    otherReplica.body.reason,
  ]).toEqual([
    "a relay belongs to ONE replica: another one is refused like any third party",
    409,
    "locked_upstream",
  ]);
}, 30_000);

test("push writes the queue but never the lock columns or operator_id", async () => {
  const b = shared;
  // Signed by the operator so the row carries an operator_id: a column a
  // push must leave alone. Its lock is the one this replica relays, the
  // only kind a push may land behind at all.
  const signed = await post<UpsertRes>(
    `${b.url}/roadmap/upsert`,
    deckAuthored({ project_key: PK, title: "queued and signed upstream", queue: 3 }, "/roadmap/upsert")
  );
  expect(signed.status).toBe(200);
  const id = signed.body.item.id;
  const claim = await post<RoadmapSyncLockClaimResponse>(`${b.url}/roadmap/sync/lock`, {
    replica_id: R1,
    id,
    action: "claim",
    owner: { peer_id: "agent-remote", group_id: "default" },
  });
  expect(claim.status).toBe(200);

  const pushed = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id, title: "edited on the replica", queue: 99 } as Partial<RoadmapSyncPushItem> & { id: string }),
    expected_content_rev: claim.body.item.content_rev,
  });
  expect(pushed.status).toBe(200);
  expect(pushed.body.item.title).toBe("edited on the replica");

  const db = openBrokerDb(b.dbPath);
  const stored = db
    .query(
      "SELECT queue, locked, locked_by, locked_by_token, lock_relay, operator_id FROM roadmap_items WHERE id = ?"
    )
    .get(id) as {
    queue: number | null;
    locked: number;
    locked_by: string | null;
    locked_by_token: string | null;
    lock_relay: string | null;
    operator_id: string | null;
  };
  db.close();
  expect([
    "a push carries the rank it sent; the lock and the operator proof stay as the upstream had them",
    stored.queue,
    stored.locked,
    stored.locked_by,
    stored.lock_relay,
    stored.locked_by_token,
    stored.operator_id,
  ]).toEqual([
    "a push carries the rank it sent; the lock and the operator proof stay as the upstream had them",
    99,
    1,
    "agent-remote",
    R1,
    null,
    FIXTURE_OPERATOR_ID,
  ]);
}, 20_000);

test("a push omitting queue entirely leaves the upstream rank untouched", async () => {
  const b = shared;
  const signed = await post<UpsertRes>(
    `${b.url}/roadmap/upsert`,
    deckAuthored({ project_key: PK, title: "already ranked upstream", queue: 5 }, "/roadmap/upsert")
  );
  expect(signed.status).toBe(200);
  const id = signed.body.item.id;
  const preDb = openBrokerDb(b.dbPath);
  const contentRev = (
    preDb.query("SELECT content_rev FROM roadmap_items WHERE id = ?").get(id) as { content_rev: number }
  ).content_rev;
  preDb.close();

  // An older replica's push body simply never had this key: build one the
  // same way as every other test here, then drop it before sending.
  const item = pushItem({ id, title: "edited without touching the rank" } as Partial<RoadmapSyncPushItem> & {
    id: string;
  });
  delete item.queue;

  const pushed = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item,
    expected_content_rev: contentRev,
  });
  expect(pushed.status).toBe(200);

  const db = openBrokerDb(b.dbPath);
  const stored = db.query("SELECT queue FROM roadmap_items WHERE id = ?").get(id) as { queue: number | null };
  db.close();
  expect([
    "an omitted queue key never clears the upstream rank",
    stored.queue,
  ]).toEqual(["an omitted queue key never clears the upstream rank", 5]);
}, 20_000);

test("a push with queue: null explicitly clears the upstream rank", async () => {
  const b = shared;
  const signed = await post<UpsertRes>(
    `${b.url}/roadmap/upsert`,
    deckAuthored({ project_key: PK, title: "already ranked upstream", queue: 5 }, "/roadmap/upsert")
  );
  expect(signed.status).toBe(200);
  const id = signed.body.item.id;
  const preDb = openBrokerDb(b.dbPath);
  const contentRev = (
    preDb.query("SELECT content_rev FROM roadmap_items WHERE id = ?").get(id) as { content_rev: number }
  ).content_rev;
  preDb.close();

  const pushed = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id, title: "unranked on the replica", queue: null } as Partial<RoadmapSyncPushItem> & {
      id: string;
    }),
    expected_content_rev: contentRev,
  });
  expect(pushed.status).toBe(200);

  const db = openBrokerDb(b.dbPath);
  const stored = db.query("SELECT queue FROM roadmap_items WHERE id = ?").get(id) as { queue: number | null };
  db.close();
  expect([
    "an explicit null clears the upstream rank, unlike a merely absent key",
    stored.queue,
  ]).toEqual(["an explicit null clears the upstream rank, unlike a merely absent key", null]);
}, 20_000);

test.each([true, false])(
  "a push turning a ranked card done clears the upstream rank (queue key present: %p)",
  async (carriesKey) => {
    const b = shared;
    const signed = await post<UpsertRes>(
      `${b.url}/roadmap/upsert`,
      deckAuthored({ project_key: PK, title: "ranked, closed on the replica", queue: 5 }, "/roadmap/upsert")
    );
    expect(signed.status).toBe(200);
    const id = signed.body.item.id;
    expect(signed.body.item.queue, "non-vacuity: the upstream row starts ranked").toBe(5);
    const preDb = openBrokerDb(b.dbPath);
    const contentRev = (
      preDb.query("SELECT content_rev FROM roadmap_items WHERE id = ?").get(id) as { content_rev: number }
    ).content_rev;
    preDb.close();

    const item = pushItem({ id, title: "closed on the replica", status: "done", queue: 9 } as Partial<RoadmapSyncPushItem> & {
      id: string;
    });
    if (!carriesKey) delete item.queue;
    const pushed = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
      replica_id: R1,
      item,
      expected_content_rev: contentRev,
    });
    expect(pushed.status).toBe(200);

    const db = openBrokerDb(b.dbPath);
    const stored = db.query("SELECT status, queue FROM roadmap_items WHERE id = ?").get(id);
    db.close();
    expect(stored, "a done card holds no rank, whatever the push carried").toEqual({ status: "done", queue: null });
  },
  20_000
);

test("a push inserting a card already done with a rank stores it unranked", async () => {
  const b = shared;
  const id = crypto.randomUUID();
  const pushed = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id, title: "born done on the replica", status: "done", queue: 4 } as Partial<RoadmapSyncPushItem> & {
      id: string;
    }),
    expected_content_rev: null,
  });
  expect(pushed.status).toBe(200);

  const db = openBrokerDb(b.dbPath);
  const stored = db.query("SELECT status, queue FROM roadmap_items WHERE id = ?").get(id);
  db.close();
  expect(stored, "the INSERT drops the rank of a terminal card").toEqual({ status: "done", queue: null });
}, 20_000);

test.each([0, -1, 1.5, "3"])("push refuses an invalid queue rank: %p", async (badQueue) => {
  const b = shared;
  const item = {
    ...pushItem({ id: "11111111-1111-4111-8111-111111111111", title: "invalid rank probe" } as Partial<RoadmapSyncPushItem> & {
      id: string;
    }),
    queue: badQueue,
  } as unknown as RoadmapSyncPushItem;
  const pushed = await post<{ error: string }>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item,
    expected_content_rev: null,
  });
  expect([badQueue, pushed.status]).toEqual([badQueue, 400]);
});

test("push never stores an author this upstream reads as one of its own: it stamps the relay instead", async () => {
  const b = shared;
  const reg = await post<RegisterResponse>(`${b.url}/register`, {
    pid: livePid(),
    cwd: "/work/sync-author",
    git_root: null,
    tty: null,
    summary: "",
    host: "sync-host",
    client_pid: livePid(),
    project_key: PK,
    group_id: "default",
    group_secret_hash: null,
  });
  const relay = `via:${R1.slice(0, 8)}:`;

  // 'deck' names the OPERATOR of the broker reading it, and an upsert claiming
  // it must be signed. Relayed, it names the operator of the OTHER machine.
  const reserved = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: "card-author-deck", created_by: "deck", updated_by: "deck" }),
    expected_content_rev: null,
  });
  expect([
    "a reserved identity crossing the boundary is prefixed with the replica that relayed it",
    reserved.status,
    reserved.body.item?.created_by,
    reserved.body.item?.updated_by,
  ]).toEqual([
    "a reserved identity crossing the boundary is prefixed with the replica that relayed it",
    200,
    `${relay}deck`,
    `${relay}deck`,
  ]);

  // A name that belongs to a peer registered HERE: kept as-is it would credit
  // this upstream's own agent for a write it never made.
  const homonym = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({
      id: "card-author-homonym",
      created_by: reg.body.peer_id,
      updated_by: reg.body.peer_id,
    }),
    expected_content_rev: null,
  });
  expect([
    "a name this upstream already knows as a peer is prefixed too",
    homonym.status,
    homonym.body.item?.updated_by,
  ]).toEqual([
    "a name this upstream already knows as a peer is prefixed too",
    200,
    `${relay}${reg.body.peer_id}`,
  ]);

  // A plain name nobody here answers to means exactly what it says.
  const plain = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: "card-author-plain", created_by: "agent-elsewhere", updated_by: "agent-elsewhere" }),
    expected_content_rev: null,
  });
  expect([
    "an author unknown here is carried verbatim: the relay adds provenance, it does not rename",
    plain.status,
    plain.body.item?.created_by,
    plain.body.item?.updated_by,
  ]).toEqual([
    "an author unknown here is carried verbatim: the relay adds provenance, it does not rename",
    200,
    "agent-elsewhere",
    "agent-elsewhere",
  ]);
}, 20_000);

test("push refuses an unchecked enum, an unparsable timestamp or an author outside the identity charset", async () => {
  const b = shared;
  for (const item of [
    pushItem({ id: "card-bad-1", status: "wat" as never }),
    pushItem({ id: "card-bad-2", updated_at: "not a date" }),
    pushItem({ id: "card-bad-3", created_by: "Agent Smith" }),
    pushItem({ id: "card-bad-4", created_by: "" }),
    pushItem({ id: "card-bad-5", title: "   " }),
    pushItem({ id: "card-bad-6", project_key: "" }),
    pushItem({ id: "card-bad-7", kind: "directive" }),
  ]) {
    const res = await post<{ error?: string }>(`${b.url}/roadmap/sync/push`, {
      replica_id: R1,
      item,
      expected_content_rev: null,
    });
    expect([item.id, res.status]).toEqual([item.id, 400]);
  }
  // JSON has no NaN (it serializes to null, a legitimate "no base"), so the
  // wire-reachable malformed bases are the float and the string; the
  // integer check refuses NaN too, for any in-process caller.
  for (const expected_content_rev of [1.5, "3", -1]) {
    const badRev = await post<{ error?: string }>(`${b.url}/roadmap/sync/push`, {
      replica_id: R1,
      item: pushItem({ id: "card-bad-rev" }),
      expected_content_rev,
    });
    expect([String(expected_content_rev), badRev.status]).toEqual([
      String(expected_content_rev),
      400,
    ]);
  }
}, 20_000);

test("push refuses a miscased project_key with 400 naming the lowercase form, nothing stored", async () => {
  const b = shared;
  const res = await post<{ error?: string }>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: "card-miscased-key", project_key: "github.com/VOCSAP/sync-routes-repo" }),
    expected_content_rev: null,
  });
  expect(res.status).toBe(400);
  expect(res.body.error).toContain("github.com/vocsap/sync-routes-repo");

  const db = openBrokerDb(b.dbPath, { readonly: true });
  try {
    const row = db.query("SELECT COUNT(*) AS n FROM roadmap_items WHERE id = ?").get("card-miscased-key") as { n: number };
    expect(row.n).toBe(0);
  } finally {
    db.close();
  }

  const control = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: "card-lowercase-key" }),
    expected_content_rev: null,
  });
  expect(control.status).toBe(200);
}, 20_000);

test("push refuses a title over the roadmap bound with 400, and stores one at the bound", async () => {
  const b = shared;
  const over = await post<{ error?: string }>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: "card-title-over", title: "t".repeat(ROADMAP_TITLE_MAX + 1) }),
    expected_content_rev: null,
  });
  expect(over.status).toBe(400);
  expect(over.body.error).toContain(String(ROADMAP_TITLE_MAX));

  const atBound = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: "card-title-at-bound", title: "t".repeat(ROADMAP_TITLE_MAX) }),
    expected_content_rev: null,
  });
  expect(atBound.status).toBe(200);

  const db = openBrokerDb(b.dbPath, { readonly: true });
  try {
    const rows = db.query("SELECT id FROM roadmap_items WHERE id IN ('card-title-over', 'card-title-at-bound')").all() as { id: string }[];
    expect(rows.map((r) => r.id)).toEqual(["card-title-at-bound"]);
  } finally {
    db.close();
  }
}, 20_000);

test("a replicated write carries content and never locks; a relayed claim still obeys the inactive rule", async () => {
  const b = shared;
  const created = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
    project_key: PK,
    by: "agent-seed",
    title: "set aside by the operator",
  });
  const id = created.body.item.id;
  const setAside = await post<UpsertRes>(
    `${b.url}/roadmap/upsert`,
    deckAuthored({ project_key: PK, id, inactive: true }, "/roadmap/upsert")
  );
  expect(setAside.body.item.inactive).toBe(true);

  const before = await pull(b, 0);
  const row = before.body.items.find((i) => i.id === id)!;
  const pushed = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id, status: "in_progress", inactive: true, title: row.title }),
    expected_content_rev: row.content_rev,
  });
  // This is why the replication write handlers are exempt from the
  // inactive-claim guard: they cannot claim anything. The status travels,
  // the lock does not.
  expect([
    "a replicated content write never locks the card",
    pushed.status,
    pushed.body.item.status,
    pushed.body.item.locked,
  ]).toEqual(["a replicated content write never locks the card", 200, "in_progress", false]);

  const claim = await post<{ error?: string; scope?: string }>(`${b.url}/roadmap/sync/lock`, {
    replica_id: R1,
    id,
    action: "claim",
    owner: { peer_id: "agent-a", group_id: "default" },
  });
  // Same status as a contested claim, and a body that says which of the two
  // it is: 'contested' means another holder has the card and the replica must
  // say so on its own cards; 'inactive' means nobody holds it at all.
  expect([
    "a relayed claim on a card the operator set aside is refused, and names the reason",
    claim.status,
    claim.body.error,
    claim.body.scope,
  ]).toEqual([
    "a relayed claim on a card the operator set aside is refused, and names the reason",
    409,
    "inactive",
    undefined,
  ]);
}, 20_000);

test("a sync request naming a broker is judged on that name before anything else, and answered with this one's", async () => {
  const b = shared;
  const db = openBrokerDb(b.dbPath, { readonly: true });
  const ownId = (db.query("SELECT value FROM roadmap_sync_meta WHERE key = 'broker_id'").get() as { value: string }).value;
  const OTHER = "broker-somebody-else";
  const created = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
    project_key: PK,
    by: "agent-seed",
    title: "named broker",
  });
  const id = created.body.item.id;
  type Named = { error?: string; code?: string; broker_id?: string; scope?: string; released?: boolean; replayed?: boolean };
  const lock = (action: "claim" | "release", extra: Record<string, unknown> = {}, card = id) =>
    post<Named>(`${b.url}/roadmap/sync/lock`, {
      replica_id: R1,
      id: card,
      action,
      owner: { peer_id: "agent-a", group_id: "default" },
      ...extra,
    });
  const columns = () =>
    db.query("SELECT locked, locked_by, lock_relay, lock_contested_by, rev, queue FROM roadmap_items WHERE id = ?").get(id);
  const receipts = (mutation: string) =>
    db.query("SELECT 1 FROM roadmap_queue_receipts WHERE mutation_id = ?").all(mutation).length;
  const mismatch = (res: { status: number; body: Named }) => [res.status, res.body.code, res.body.broker_id];
  const refused = [409, "lot_broker_mismatch", ownId];

  const before = columns();
  expect(mismatch(await lock("claim", { expected_broker_id: OTHER }))).toEqual(refused);
  expect(mismatch(await lock("release", { expected_broker_id: OTHER }, "no-such-card"))).toEqual(refused);
  expect(mismatch(await lock("claim", { expected_broker_id: null }))).toEqual(refused);
  // Judged ahead of the request's own shape.
  expect(mismatch(await lock("claim", { expected_broker_id: OTHER, replica_id: "!" }))).toEqual(refused);
  expect(columns()).toEqual(before);

  const claimed = await lock("claim", { expected_broker_id: ownId });
  expect([claimed.status, claimed.body.scope, claimed.body.broker_id]).toEqual([200, "global", ownId]);
  const held = columns();
  expect(mismatch(await lock("release", { expected_broker_id: OTHER }))).toEqual(refused);
  expect(columns()).toEqual(held);
  const unnamed = await lock("claim");
  expect([unnamed.status, Object.keys(unnamed.body)]).toEqual([200, ["scope", "item"]]);
  const contested = await lock("claim", { expected_broker_id: ownId, replica_id: R2 });
  expect([contested.status, contested.body.scope, contested.body.broker_id]).toEqual([409, "contested", ownId]);
  const unknown = await lock("claim", { expected_broker_id: ownId }, "no-such-card");
  expect([unknown.status, unknown.body.broker_id]).toEqual([404, ownId]);
  expect(Object.keys((await lock("claim", {}, "no-such-card")).body)).toEqual(["error"]);
  expect((await lock("release", { expected_broker_id: ownId })).body.released).toBe(true);

  const quoted =
    (
      db.query("SELECT rev FROM roadmap_queue_state WHERE project_key = ? AND lot_id = 'default'").get(PK) as {
        rev: number;
      } | null
    )?.rev ?? 0;
  const delta = (mutation_id: string, extra: Record<string, unknown>) =>
    post<Named>(`${b.url}/roadmap/sync/queue-delta`, {
      replica_id: R1,
      project_key: PK,
      mutation_id,
      expected_queue_rev: quoted,
      ops: [{ op: "place", ids: [id], at: "end" }],
      ...extra,
    });
  const unqueued = columns();
  expect(mismatch(await delta("named-delta-0001", { expected_broker_id: OTHER }))).toEqual(refused);
  expect(mismatch(await delta("named-delta-0001", { expected_broker_id: OTHER, version: 2, lots: [] }))).toEqual(refused);
  expect([columns(), receipts("named-delta-0001")]).toEqual([unqueued, 0]);

  const first = await delta("named-delta-0002", {});
  expect([first.status, "broker_id" in first.body]).toEqual([200, false]);
  const retried = await delta("named-delta-0002", { expected_broker_id: ownId });
  expect([retried.status, retried.body.replayed, retried.body.broker_id]).toEqual([200, true, ownId]);
  expect(mismatch(await delta("named-delta-0002", { expected_broker_id: OTHER }))).toEqual(refused);
  const stale = await delta("named-delta-0003", { expected_broker_id: ownId });
  expect([stale.status, stale.body.broker_id]).toEqual([409, ownId]);
  db.close();
}, 20_000);

test("lock relay: claim, re-assert, contested annotation, and who may release", async () => {
  const b = shared;
  const created = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
    project_key: PK,
    by: "agent-seed",
    title: "relayed lock",
  });
  const id = created.body.item.id;
  const PINNED = "2020-01-01T00:00:00.000Z";
  const pinDb = openBrokerDb(b.dbPath);
  pinDb.run("UPDATE roadmap_items SET content_updated_at = ? WHERE id = ?", [PINNED, id]);
  const dateNow = () =>
    (pinDb.query("SELECT content_updated_at FROM roadmap_items WHERE id = ?").get(id) as { content_updated_at: string | null })
      .content_updated_at;

  const claim = await post<RoadmapSyncLockClaimResponse>(`${b.url}/roadmap/sync/lock`, {
    replica_id: R1,
    id,
    action: "claim",
    owner: { peer_id: "agent-a", group_id: "default" },
  });
  expect([claim.status, claim.body.scope]).toEqual([200, "global"]);
  expect(claim.body.item.locked).toBe(true);
  expect(claim.body.item.locked_by).toBe("agent-a");
  expect(dateNow(), "a relayed claim dates nothing").toBe(PINNED);

  const db = openBrokerDb(b.dbPath);
  const relayRow = db
    .query("SELECT lock_relay, lock_relay_seen, locked_by_token FROM roadmap_items WHERE id = ?")
    .get(id) as { lock_relay: string; lock_relay_seen: string; locked_by_token: string | null };
  expect([
    "the relaying replica is recorded and the agent's own token never is",
    relayRow.lock_relay,
    relayRow.locked_by_token,
  ]).toEqual(["the relaying replica is recorded and the agent's own token never is", R1, null]);

  // A second replica wanting the same card is refused and annotated.
  const contested = await post<RoadmapSyncLockClaimResponse>(`${b.url}/roadmap/sync/lock`, {
    replica_id: R2,
    id,
    action: "claim",
    owner: { peer_id: "agent-b", group_id: "default" },
  });
  expect([contested.status, contested.body.scope]).toEqual([409, "contested"]);
  expect(contested.body.item.lock_contested_by).toEqual([`agent-b@${R2}`]);
  expect(contested.body.item.locked_by).toBe("agent-a");
  expect(dateNow(), "a contest annotation dates nothing").toBe(PINNED);

  // Re-asserting the same lock is a heartbeat: it stays global, drops no
  // annotation of anybody else, and does not re-publish the row.
  const beforeReassert = db.query("SELECT rev FROM roadmap_items WHERE id = ?").get(id) as {
    rev: number;
  };
  const reassert = await post<RoadmapSyncLockClaimResponse>(`${b.url}/roadmap/sync/lock`, {
    replica_id: R1,
    id,
    action: "claim",
    owner: { peer_id: "agent-a", group_id: "default" },
  });
  expect([reassert.status, reassert.body.scope]).toEqual([200, "global"]);
  const afterReassert = db.query("SELECT rev FROM roadmap_items WHERE id = ?").get(id) as {
    rev: number;
  };
  expect([
    "a heartbeat re-assertion does not bump the row's revision",
    afterReassert.rev,
  ]).toEqual(["a heartbeat re-assertion does not bump the row's revision", beforeReassert.rev]);
  expect(dateNow(), "a lease heartbeat dates nothing").toBe(PINNED);

  // A release from anyone but the holder withdraws only its own annotation.
  const foreignRelease = await post<RoadmapSyncLockReleaseResponse>(`${b.url}/roadmap/sync/lock`, {
    replica_id: R2,
    id,
    action: "release",
    owner: { peer_id: "agent-b", group_id: "default" },
  });
  expect([
    "a non-holder releases nothing but its own contested claim",
    foreignRelease.status,
    foreignRelease.body.released,
    foreignRelease.body.item?.locked,
    foreignRelease.body.item?.lock_contested_by,
  ]).toEqual([
    "a non-holder releases nothing but its own contested claim",
    200,
    false,
    true,
    [],
  ]);

  const release = await post<RoadmapSyncLockReleaseResponse>(`${b.url}/roadmap/sync/lock`, {
    replica_id: R1,
    id,
    action: "release",
    owner: { peer_id: "agent-a", group_id: "default" },
  });
  expect([release.status, release.body.released]).toEqual([200, true]);
  expect(release.body.item?.locked).toBe(false);
  const cleared = db
    .query("SELECT lock_relay, lock_relay_seen FROM roadmap_items WHERE id = ?")
    .get(id) as { lock_relay: string | null; lock_relay_seen: string | null };
  expect([cleared.lock_relay, cleared.lock_relay_seen]).toEqual([null, null]);
  expect(dateNow(), "a relayed release dates nothing").toBe(PINNED);
  db.close();
  pinDb.close();

  // The card must exist to be claimed; a release for a card the upstream
  // never had is a no-op the replica can retire.
  const unknownClaim = await post<{ error?: string }>(`${b.url}/roadmap/sync/lock`, {
    replica_id: R1,
    id: "no-such-card",
    action: "claim",
    owner: { peer_id: "agent-a", group_id: null },
  });
  expect(unknownClaim.status).toBe(404);
  const unknownRelease = await post<RoadmapSyncLockReleaseResponse>(`${b.url}/roadmap/sync/lock`, {
    replica_id: R1,
    id: "no-such-card",
    action: "release",
    owner: { peer_id: "agent-a", group_id: null },
  });
  expect([unknownRelease.status, unknownRelease.body.released, unknownRelease.body.item]).toEqual([
    200,
    false,
    null,
  ]);
}, 20_000);

test("the three replication routes are refused outright on a broker with no configured token", async () => {
  // Without a broker_token every route is unauthenticated, and /roadmap/sync/push
  // writes content on any card under any author while walking past the work-lock
  // guard. The routes exist only where a credential gates them.
  // serve_replicas ON and no token: the role is granted, so the refusal this
  // probe reads back is the CREDENTIAL one and not the role one that precedes it.
  const open = openUpstream;
  const closed = shared;
  const seeded = await post<UpsertRes>(`${closed.url}/roadmap/upsert`, {
    project_key: PK,
    by: "agent-seed",
    title: "reachable with the bearer",
  });
  expect(seeded.status).toBe(200);

  for (const [route, body] of [
    ["/roadmap/sync/pull", { replica_id: R1, since_rev: 0 }],
    [
      "/roadmap/sync/push",
      { replica_id: R1, item: pushItem({ id: "card-tokenless" }), expected_content_rev: null },
    ],
    [
      "/roadmap/sync/lock",
      { replica_id: R1, id: seeded.body.item.id, action: "claim", owner: { peer_id: "agent-remote", group_id: null } },
    ],
  ] as const) {
    const res = await fetch(`${open.url}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const parsed = (await res.json()) as { error?: string };
    expect([route, res.status]).toEqual([route, 403]);
    expect([route, (parsed.error ?? "").includes("broker_token")]).toEqual([route, true]);
  }

  // The same three calls, on a broker that HAS a token, with the Bearer.
  const pulled = await pull(closed, 0);
  expect(["pull answers a token-bearing replica", pulled.status]).toEqual([
    "pull answers a token-bearing replica",
    200,
  ]);
  const pushed = await post<RoadmapSyncPushResponse>(`${closed.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: "card-with-token", title: "pushed with a bearer" }),
    expected_content_rev: null,
  });
  expect(["push answers a token-bearing replica", pushed.status]).toEqual([
    "push answers a token-bearing replica",
    200,
  ]);
  const claimed = await post<RoadmapSyncLockClaimResponse>(`${closed.url}/roadmap/sync/lock`, {
    replica_id: R1,
    id: seeded.body.item.id,
    action: "claim",
    owner: { peer_id: "agent-remote", group_id: null },
  });
  expect(["lock answers a token-bearing replica", claimed.status]).toEqual([
    "lock answers a token-bearing replica",
    200,
  ]);
}, 30_000);

test("releasing a natively-held card drops the contest annotation, relayed or not", async () => {
  // Contestation is defined against a HOLDER: once the lock is gone the list has
  // nothing left to be about. The clear used to be conditional on the card
  // carrying a `lock_relay`, which a natively-held card never does -- so a
  // contest raised against a local agent's lock outlived the lock forever, and
  // every replica of this broker mirrored that stale entry on every pull.
  const b = shared;
  const native = await post<RegisterResponse>(`${b.url}/register`, {
    pid: livePid(),
    cwd: "/work/native-holder",
    git_root: null,
    tty: null,
    summary: "",
    host: "native-host",
    client_pid: livePid(),
    project_key: PK,
    group_id: "default",
    group_secret_hash: null,
  });
  const held = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
    project_key: PK,
    by: native.body.peer_id,
    instance_token: native.body.instance_token,
    title: "held by a local agent, wanted by a replica",
    status: "in_progress",
  });
  expect(held.status).toBe(200);
  expect(["the native peer really holds it", held.body.item.locked]).toEqual([
    "the native peer really holds it",
    true,
  ]);
  // No relay anywhere on this card: the holder is one of this broker's own
  // agents, which is exactly the shape the old condition skipped.
  const db = openBrokerDb(b.dbPath);
  const relayed = db
    .query("SELECT lock_relay FROM roadmap_items WHERE id = ?")
    .get(held.body.item.id) as { lock_relay: string | null };
  expect(["a natively-held card carries no relay", relayed.lock_relay]).toEqual([
    "a natively-held card carries no relay",
    null,
  ]);

  const contest = await post<{ item?: RoadmapSyncRow }>(`${b.url}/roadmap/sync/lock`, {
    replica_id: R2,
    id: held.body.item.id,
    action: "claim",
    owner: { peer_id: "agent-beta", group_id: null },
  });
  expect(["a replica's claim on a held card is contested", contest.status]).toEqual([
    "a replica's claim on a held card is contested",
    409,
  ]);
  expect([
    "the contest is recorded against the holder",
    contest.body.item?.lock_contested_by,
  ]).toEqual(["the contest is recorded against the holder", [`agent-beta@${R2}`]]);

  const released = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
    project_key: PK,
    id: held.body.item.id,
    by: native.body.peer_id,
    instance_token: native.body.instance_token,
    locked: false,
  });
  expect(["the holder releases its own lock", released.status, released.body.item.locked]).toEqual([
    "the holder releases its own lock",
    200,
    false,
  ]);
  const after = db
    .query("SELECT lock_contested_by, lock_relay FROM roadmap_items WHERE id = ?")
    .get(held.body.item.id) as { lock_contested_by: string; lock_relay: string | null };
  expect([
    "a released card keeps no contest for a holder that is gone",
    after.lock_contested_by,
    after.lock_relay,
  ]).toEqual(["a released card keeps no contest for a holder that is gone", "[]", null]);

  // The sibling native release paths clear the same set unconditionally in
  // their own single UPDATE (archive here; the operator lock-release and the
  // stale-lock sweep share that statement shape). Green before this change as
  // well as after: it is here so a future edit that makes one of them
  // conditional the way upsert's was is caught by a test rather than by a
  // replica mirroring a dead contest.
  const archived = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
    project_key: PK,
    by: native.body.peer_id,
    instance_token: native.body.instance_token,
    title: "contested, then archived",
    status: "in_progress",
  });
  const archivedContest = await post<{ item?: RoadmapSyncRow }>(`${b.url}/roadmap/sync/lock`, {
    replica_id: R2,
    id: archived.body.item.id,
    action: "claim",
    owner: { peer_id: "agent-beta", group_id: null },
  });
  expect(["the second card is contested too", archivedContest.status]).toEqual([
    "the second card is contested too",
    409,
  ]);
  const archiveRes = await post(`${b.url}/roadmap/archive`, {
    id: archived.body.item.id,
    by: native.body.peer_id,
    instance_token: native.body.instance_token,
  });
  expect(["the holder archives its own card", archiveRes.status]).toEqual([
    "the holder archives its own card",
    200,
  ]);
  const afterArchive = db
    .query("SELECT lock_contested_by FROM roadmap_items WHERE id = ?")
    .get(archived.body.item.id) as { lock_contested_by: string };
  expect([
    "archiving releases the lock and the contest with it",
    afterArchive.lock_contested_by,
  ]).toEqual(["archiving releases the lock and the contest with it", "[]"]);

  // The other half of the same decision: a card with nothing to clear must not
  // pay a second row version for the check. `rev` is the pull cursor, so an
  // extra bump per ordinary edit would republish every card to every replica.
  const plain = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
    project_key: PK,
    by: native.body.peer_id,
    instance_token: native.body.instance_token,
    title: "never locked, never contested",
  });
  const revOf = (id: string) =>
    (db.query("SELECT rev FROM roadmap_items WHERE id = ?").get(id) as { rev: number }).rev;
  const ordinaryEdit = {
    project_key: PK,
    id: plain.body.item.id,
    by: native.body.peer_id,
    instance_token: native.body.instance_token,
    description: "an ordinary edit",
  };
  // Sent twice, and MEASURED on the second: an edit that changes the content
  // versions the row through the content trigger as well, so only a repeat of
  // the same values isolates the one bump the main UPDATE owes. A guard that
  // fired here would add a second.
  await post<UpsertRes>(`${b.url}/roadmap/upsert`, ordinaryEdit);
  const before = revOf(plain.body.item.id);
  await post<UpsertRes>(`${b.url}/roadmap/upsert`, ordinaryEdit);
  expect([
    "an edit with no lock state to clear versions the row exactly once",
    revOf(plain.body.item.id) - before,
  ]).toEqual(["an edit with no lock state to clear versions the row exactly once", 1]);
  db.close();
}, 30_000);

test("the three replication routes are refused on a token-bearing broker that does not serve replicas", async () => {
  // A broker_token is what a broker gives its own agents and Decks; it is not a
  // declaration that this broker is somebody's upstream. Without serve_replicas
  // the three routes are refused even to a caller holding the right Bearer --
  // and the refusal NAMES the flag, so the operator does not go hunting for a
  // credential he already has.
  const upstream = shared;
  const seeded = await post<UpsertRes>(`${noRole.url}/roadmap/upsert`, {
    project_key: PK,
    by: "agent-seed",
    title: "reachable, and not replicable",
  });
  expect(seeded.status).toBe(200);

  for (const [route, body] of [
    ["/roadmap/sync/pull", { replica_id: R1, since_rev: 0 }],
    [
      "/roadmap/sync/push",
      { replica_id: R1, item: pushItem({ id: "card-no-role" }), expected_content_rev: null },
    ],
    [
      "/roadmap/sync/lock",
      {
        replica_id: R1,
        id: seeded.body.item.id,
        action: "claim",
        owner: { peer_id: "agent-remote", group_id: null },
      },
    ],
  ] as const) {
    const res = await post<{ error?: string }>(`${noRole.url}${route}`, body);
    expect([`${route} is refused without serve_replicas`, res.status]).toEqual([
      `${route} is refused without serve_replicas`,
      403,
    ]);
    expect([
      `${route}: the refusal names serve_replicas so the operator can act on it`,
      (res.body.error ?? "").includes("serve_replicas"),
    ]).toEqual([
      `${route}: the refusal names serve_replicas so the operator can act on it`,
      true,
    ]);
    if (route === "/roadmap/sync/pull") {
      // Pinned verbatim once: this string is what an operator greps for and
      // what the replica half matches on to raise its own hint.
      expect(res.body.error).toBe(
        "/roadmap/sync/pull is not served here: replication routes require serve_replicas to be enabled on this broker"
      );
    }
    // Distinct from the credential refusal: a broker that HAS the token must
    // never be told to go configure one.
    expect([
      `${route}: the role refusal is not the broker_token refusal`,
      (res.body.error ?? "").includes("broker_token"),
    ]).toEqual([`${route}: the role refusal is not the broker_token refusal`, false]);
  }

  // Same three calls, same token, on a broker that DID take the role.
  const pulled = await pull(upstream, 0);
  expect(["pull answers once serve_replicas is on", pulled.status]).toEqual([
    "pull answers once serve_replicas is on",
    200,
  ]);
  const served = await post<UpsertRes>(`${upstream.url}/roadmap/upsert`, {
    project_key: PK,
    by: "agent-seed",
    title: "replicable",
  });
  const pushed = await post<RoadmapSyncPushResponse>(`${upstream.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: "card-with-role", title: "pushed to a real upstream" }),
    expected_content_rev: null,
  });
  expect(["push answers once serve_replicas is on", pushed.status]).toEqual([
    "push answers once serve_replicas is on",
    200,
  ]);
  const claimed = await post<RoadmapSyncLockClaimResponse>(`${upstream.url}/roadmap/sync/lock`, {
    replica_id: R1,
    id: served.body.item.id,
    action: "claim",
    owner: { peer_id: "agent-remote", group_id: null },
  });
  expect(["lock answers once serve_replicas is on", claimed.status]).toEqual([
    "lock answers once serve_replicas is on",
    200,
  ]);
}, 30_000);

test("with NEITHER the role nor a token, the role refusal is the one answered", async () => {
  // Both guards fire on this deployment, so only their ORDER decides what the
  // operator reads. It is pinned here rather than left to whichever guard the
  // handler happens to call first: taking the role first means the answer names
  // the decision to make (be an upstream at all) before the credential that
  // decision would need, and an operator told to configure a token for routes
  // he never meant to serve would be following the wrong instruction.
  for (const [route, body] of [
    ["/roadmap/sync/pull", { replica_id: R1, since_rev: 0 }],
    [
      "/roadmap/sync/push",
      { replica_id: R1, item: pushItem({ id: "card-bare" }), expected_content_rev: null },
    ],
    [
      "/roadmap/sync/lock",
      { replica_id: R1, id: "card-bare", action: "claim", owner: { peer_id: "agent-x", group_id: null } },
    ],
  ] as const) {
    const res = await fetch(`${bare.url}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const parsed = (await res.json()) as { error?: string };
    expect([`${route}: refused`, res.status]).toEqual([`${route}: refused`, 403]);
    expect([
      `${route}: the role refusal comes first, the credential one is not what is said`,
      (parsed.error ?? "").includes("serve_replicas"),
      (parsed.error ?? "").includes("broker_token"),
    ]).toEqual([
      `${route}: the role refusal comes first, the credential one is not what is said`,
      true,
      false,
    ]);
  }
}, 30_000);

test("a replica cannot sign a write with another replica's provenance, nor with the sweep's", async () => {
  // The relay prefix is what a reader trusts to answer "whose operator wrote
  // this": a replica free to send `via:<someone else>:deck` writes as the
  // OTHER machine's operator, and the victim replica -- which strips its own
  // prefix on the way in -- displays it as its own operator's work. The sweep's
  // name is the same kind of claim: it is what unlocks the one auto-resolution
  // a replica performs without asking.
  const b = shared;
  const own = `via:${R1.slice(0, 8)}:`;
  for (const [field, value] of [
    ["updated_by", "via:aaaaaaaa:deck"],
    ["created_by", "via:aaaaaaaa:deck"],
  ] as const) {
    const forged = await post<{ error?: string }>(`${b.url}/roadmap/sync/push`, {
      replica_id: R1,
      item: pushItem({ id: `card-forged-${field}`, [field]: value }),
      expected_content_rev: null,
    });
    expect([
      `a ${field} claiming another replica's relay is refused, not stored`,
      forged.status,
    ]).toEqual([`a ${field} claiming another replica's relay is refused, not stored`, 400]);
  }

  // Its OWN prefix is not a claim about anyone else: a row it already relayed
  // is pushed back unchanged, and stays as it is.
  const mine = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: "card-own-prefix", created_by: `${own}deck`, updated_by: `${own}deck` }),
    expected_content_rev: null,
  });
  expect([
    "a replica re-pushing its own relayed authorship is idempotent, never prefixed twice",
    mine.status,
    mine.body.item?.created_by,
    mine.body.item?.updated_by,
  ]).toEqual([
    "a replica re-pushing its own relayed authorship is idempotent, never prefixed twice",
    200,
    `${own}deck`,
    `${own}deck`,
  ]);

  // The sweep is this broker's own voice. A replica's local sweep is a real
  // event that has to travel, so it is relabelled rather than refused.
  const swept = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: "card-swept-elsewhere", created_by: "agent-b", updated_by: "lock-sweep" }),
    expected_content_rev: null,
  });
  expect([
    "another broker's sweep is stamped as that broker's, so it unlocks nobody's auto-resolution here",
    swept.status,
    swept.body.item?.updated_by,
  ]).toEqual([
    "another broker's sweep is stamped as that broker's, so it unlocks nobody's auto-resolution here",
    200,
    `${own}lock-sweep`,
  ]);

  // A card this upstream already attributes to another replica's relay: the
  // field is immutable here and the push does not write it, so carrying it
  // back unchanged is not a claim and must not block the content.
  const foreign = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
    project_key: PK,
    by: "via:aaaaaaaa:deck",
    title: "created through another replica",
  });
  expect(foreign.body.item.created_by).toBe("via:aaaaaaaa:deck");
  const row = (await pull(b, 0)).body.items.find((i) => i.id === foreign.body.item.id)!;
  const carried = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({
      id: foreign.body.item.id,
      title: "edited on a second replica",
      created_by: "via:aaaaaaaa:deck",
      updated_by: "agent-b",
    }),
    expected_content_rev: row.content_rev,
  });
  expect([
    "an existing card's creator is not written by a push, so carrying it back is not a claim",
    carried.status,
    carried.body.item?.created_by,
    carried.body.item?.title,
  ]).toEqual([
    "an existing card's creator is not written by a push, so carrying it back is not a claim",
    200,
    "via:aaaaaaaa:deck",
    "edited on a second replica",
  ]);
}, 30_000);

test("a replica broker refuses to serve the upstream sync routes, and answers status in every mode", async () => {
  const upstream = shared;
  const replica = deadReplica;
  for (const [route, body] of [
    ["/roadmap/sync/pull", { replica_id: R1, since_rev: 0 }],
    ["/roadmap/sync/push", { replica_id: R1, item: pushItem({ id: "x" }), expected_content_rev: null }],
    [
      "/roadmap/sync/lock",
      { replica_id: R1, id: "x", action: "claim", owner: { peer_id: "agent-a", group_id: null } },
    ],
  ] as const) {
    const res = await post<{ error?: string }>(`${replica.url}${route}`, body);
    expect([route, res.status]).toEqual([route, 403]);
  }

  const local = await post<RoadmapSyncStatus>(`${upstream.url}/roadmap/sync/status`, {});
  expect(local.body.mode).toBe("local");
  const replicaStatus = await post<RoadmapSyncStatus>(`${replica.url}/roadmap/sync/status`, {});
  expect([
    "a replica reports its upstream, its cursor and its backlog",
    replicaStatus.body.mode,
    replicaStatus.body.upstream_url,
    replicaStatus.body.conflicts,
    replicaStatus.body.pending_push,
  ]).toEqual([
    "a replica reports its upstream, its cursor and its backlog",
    "replica",
    "http://127.0.0.1:9",
    0,
    0,
  ]);

  // The two replica-only routes refuse elsewhere, with the state-conflict
  // status that keeps them apart from the 403 above.
  const conflicts = await post<{ error?: string }>(`${upstream.url}/roadmap/sync/conflicts`, {
    project_key: PK,
  });
  expect(conflicts.status).toBe(409);
  const resolve = await post<{ error?: string }>(
    `${upstream.url}/roadmap/sync/resolve`,
    deckAuthored({ id: "x", choice: "local" }, "/roadmap/sync/resolve")
  );
  expect(resolve.status).toBe(409);

  const health = await fetch(`${replica.url}/health`);
  const healthBody = (await health.json()) as { mode: string; upstream_online: boolean };
  expect([healthBody.mode, healthBody.upstream_online]).toEqual(["replica", false]);
  const upstreamHealth = (await (await fetch(`${upstream.url}/health`)).json()) as {
    mode: string;
    upstream_online?: boolean;
  };
  expect([upstreamHealth.mode, "upstream_online" in upstreamHealth]).toEqual(["local", false]);
}, 30_000);

test("context document sync routes require the upstream serving role", async () => {
  const b = noRole;
  const document = syncDocument("document-sync-role", [{
    id: "unit-sync-role",
    source_target: "body",
    raw: "role guard",
    deported_at: "2026-09-23T14:00:00.000Z",
    position: 0,
  }]);
  const pullResponse = await post<{ error?: string }>(`${b.url}/roadmap/context-document/sync/pull`, {
    replica_id: R1,
    since_rev: 0,
  });
  const pushResponse = await post<{ error?: string }>(`${b.url}/roadmap/context-document/sync/push`, {
    replica_id: R1,
    document,
  });
  expect([pullResponse.status, pushResponse.status]).toEqual([403, 403]);
}, 30_000);

test("a replicated document arriving for a card does not date it", async () => {
  const b = shared;
  const dated = "2026-03-01T00:00:00.000Z";
  const pushed = await post<RoadmapSyncPushResponse>(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: "card-document-undated", content_updated_at: dated }),
    expected_content_rev: null,
  });
  expect(pushed.status).toBe(200);
  const document = syncDocument("document-for-dated-card", documentUnits("dated-card", 1, "replicated unit"));
  const arrival = await post<RoadmapContextDocumentSyncPushResponse>(`${b.url}/roadmap/context-document/sync/push`, {
    replica_id: R1,
    document: { ...document, roadmap_item_id: "card-document-undated" },
  });
  expect(arrival.status).toBe(200);
  const list = await post<{ items: RoadmapItem[] }>(`${b.url}/roadmap/list`, { project_key: PK });
  expect(list.body.items.find((i) => i.id === "card-document-undated")!.content_updated_at).toBe(dated);
}, 20_000);

test("context document sync accepts only an exact immutable repeat", async () => {
  const b = shared;
  const firstUnit = {
    id: "unit-sync-first",
    source_target: "body",
    raw: "first immutable unit",
    deported_at: "2026-09-23T14:00:00.000Z",
    position: 0,
  };
  const document = syncDocument("document-sync-direct", [firstUnit]);
  const inserted = await post<RoadmapContextDocumentSyncPushResponse>(
    `${b.url}/roadmap/context-document/sync/push`,
    { replica_id: R1, document },
  );
  expect([
    "the document insert keeps an unknown CLI author unchanged",
    inserted.status,
    inserted.body.document.created_by,
    inserted.body.document.units.map((unit) => unit.id),
  ]).toEqual([
    "the document insert keeps an unknown CLI author unchanged",
    200,
    "cli:document-host:document-user",
    ["unit-sync-first"],
  ]);

  const secondUnit = {
    id: "unit-sync-second",
    source_target: "2026-09-23T14:00:01.000Z",
    raw: "second immutable unit",
    deported_at: "2026-09-23T14:00:00.000Z",
    position: 1,
  };
  const repeated = await post<RoadmapContextDocumentSyncPushResponse>(
    `${b.url}/roadmap/context-document/sync/push`,
    { replica_id: R1, document },
  );
  const expanded = { ...document, units: [firstUnit, secondUnit] };
  const updated = await post<{ error?: string }>(
    `${b.url}/roadmap/context-document/sync/push`,
    { replica_id: R1, document: expanded },
  );
  expect([
    "exact duplicate delivery succeeds but an existing document refuses a new unit",
    repeated.status,
    repeated.body.document.units.map((unit) => unit.id),
    updated.status,
  ]).toEqual([
    "exact duplicate delivery succeeds but an existing document refuses a new unit",
    200,
    ["unit-sync-first"],
    409,
  ]);

  const conflict = await post<{ error?: string }>(`${b.url}/roadmap/context-document/sync/push`, {
    replica_id: R1,
    document: { ...document, units: [{ ...firstUnit, raw: "forged replacement" }] },
  });
  expect([
    "an existing unit id with different immutable text is rejected",
    conflict.status,
    conflict.body.error?.includes("different immutable unit set"),
  ]).toEqual(["an existing unit id with different immutable text is rejected", 409, true]);

  const pulled = await post<RoadmapContextDocumentSyncPullResponse>(
    `${b.url}/roadmap/context-document/sync/pull`,
    { replica_id: R2, since_rev: 0 },
  );
  expect([
    "pull returns the original immutable unit set",
    pulled.status,
    pulled.body.documents.find((candidate) => candidate.id === document.id)?.units.map((unit) => unit.id),
  ]).toEqual([
    "pull returns the original immutable unit set",
    200,
    ["unit-sync-first"],
  ]);
}, 30_000);

test("context document sync relays a deck author and refuses a foreign relay", async () => {
  const b = shared;
  const document = syncDocument("document-sync-author", [{
    id: "unit-sync-author",
    source_target: "body",
    raw: "author provenance",
    deported_at: "2026-09-23T14:00:00.000Z",
    position: 0,
  }]);
  const deck = await post<RoadmapContextDocumentSyncPushResponse>(
    `${b.url}/roadmap/context-document/sync/push`,
    { replica_id: R1, document: { ...document, created_by: "deck" } },
  );
  const foreign = await post<{ error?: string }>(
    `${b.url}/roadmap/context-document/sync/push`,
    { replica_id: R1, document: { ...document, id: "document-sync-foreign", created_by: "via:otherrep:x" } },
  );
  expect([deck.status, deck.body.document.created_by, foreign.status]).toEqual([200, "via:replica-:deck", 400]);
}, 30_000);

test("context document sync push refuses a miscased project_key, ASCII or not, and stores the lowercase one", async () => {
  const b = shared;
  const unit = {
    id: "unit-sync-case",
    source_target: "body",
    raw: "case guard",
    deported_at: "2026-09-23T14:00:00.000Z",
    position: 0,
  };
  for (const [miscased, lower] of [
    ["github.com/VOCSAP/sync-routes-repo", "github.com/vocsap/sync-routes-repo"],
    ["github.com/acme/Élan", "github.com/acme/élan"],
  ]) {
    const refused = await post<{ error?: string }>(`${b.url}/roadmap/context-document/sync/push`, {
      replica_id: R1,
      document: { ...syncDocument(`document-case-${lower!.length}`, [unit]), project_key: miscased },
    });
    expect([miscased, refused.status]).toEqual([miscased, 400]);
    expect(refused.body.error).toContain(lower!);
  }
  const db = openBrokerDb(b.dbPath, { readonly: true });
  try {
    const row = db
      .query("SELECT COUNT(*) AS n FROM roadmap_context_documents WHERE id LIKE 'document-case-%'")
      .get() as { n: number };
    expect(row.n, "no document stored under a miscased key").toBe(0);
  } finally {
    db.close();
  }
  const stored = await post<RoadmapContextDocumentSyncPushResponse>(`${b.url}/roadmap/context-document/sync/push`, {
    replica_id: R1,
    document: syncDocument("document-case-lower", [unit]),
  });
  expect(stored.status).toBe(200);
}, 30_000);

test("context document sync rejects malformed immutable unit shape", async () => {
  const b = shared;
  const unit = {
    id: "unit-sync-shape",
    source_target: "body",
    raw: "valid",
    deported_at: "2026-09-23T14:00:00.000Z",
    position: 0,
  };
  const rawNul = await post<{ error?: string }>(
    `${b.url}/roadmap/context-document/sync/push`,
    { replica_id: R1, document: syncDocument("document-sync-nul", [{ ...unit, raw: `bad${String.fromCharCode(0)}text` }]) },
  );
  const sourceTarget = await post<{ error?: string }>(
    `${b.url}/roadmap/context-document/sync/push`,
    { replica_id: R1, document: syncDocument("document-sync-target", [{ ...unit, id: "unit-sync-target", source_target: "not-a-timestamp" }]) },
  );
  const positions = await post<{ error?: string }>(
    `${b.url}/roadmap/context-document/sync/push`,
    { replica_id: R1, document: syncDocument("document-sync-position", [{ ...unit, id: "unit-sync-position", position: 1 }]) },
  );
  expect([rawNul.status, sourceTarget.status, positions.status]).toEqual([400, 400, 400]);
}, 30_000);

test("context document sync rejects more than 64 immutable units", async () => {
  const b = shared;
  const response = await post<{ error?: string }>(
    `${b.url}/roadmap/context-document/sync/push`,
    {
      replica_id: R1,
      document: syncDocument("document-sync-unit-count", documentUnits("unit-count", 65, "x")),
    },
  );
  expect([response.status, response.body.error?.includes("64")]).toEqual([400, true]);
}, 30_000);

test("context document sync rejects immutable units whose total raw text exceeds 65536 characters", async () => {
  const b = shared;
  const response = await post<{ error?: string }>(
    `${b.url}/roadmap/context-document/sync/push`,
    {
      replica_id: R1,
      document: syncDocument("document-sync-total-size", documentUnits("total-size", 5, "x".repeat(15_000))),
    },
  );
  expect([response.status, response.body.error?.includes("65536")]).toEqual([400, true]);
}, 30_000);

test("local deportation refuses more than 64 selected units without changing the context", async () => {
  const b = shared;
  const source = documentableContext(65, "x");
  const created = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
    project_key: PK,
    by: "agent-local",
    title: "local unit count cap",
    context: source.context,
  });
  const refused = await post<{ error?: string }>(`${b.url}/roadmap/context-document/deport`, {
    id: created.body.item.id,
    project_key: PK,
    by: "agent-local",
    targets: source.targets,
  });
  const db = openBrokerDb(b.dbPath, { readonly: true });
  try {
    const stored = db.query("SELECT context FROM roadmap_items WHERE id = ?").get(created.body.item.id) as { context: string };
    const documents = db.query("SELECT COUNT(*) AS n FROM roadmap_context_documents WHERE roadmap_item_id = ?")
      .get(created.body.item.id) as { n: number };
    expect([refused.status, refused.body.error?.includes("64"), stored.context, documents.n]).toEqual([
      400,
      true,
      source.context,
      0,
    ]);
  } finally {
    db.close();
  }
}, 30_000);

test("local deportation refuses raw document text above 65536 characters without changing the context", async () => {
  const b = shared;
  const source = documentableContext(5, "x".repeat(15_000));
  const created = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
    project_key: PK,
    by: "agent-local",
    title: "local total size cap",
    context: source.context,
  });
  const refused = await post<{ error?: string }>(`${b.url}/roadmap/context-document/deport`, {
    id: created.body.item.id,
    project_key: PK,
    by: "agent-local",
    targets: source.targets,
  });
  const db = openBrokerDb(b.dbPath, { readonly: true });
  try {
    const stored = db.query("SELECT context FROM roadmap_items WHERE id = ?").get(created.body.item.id) as { context: string };
    const documents = db.query("SELECT COUNT(*) AS n FROM roadmap_context_documents WHERE roadmap_item_id = ?")
      .get(created.body.item.id) as { n: number };
    expect([refused.status, refused.body.error?.includes("65536"), stored.context, documents.n]).toEqual([
      400,
      true,
      source.context,
      0,
    ]);
  } finally {
    db.close();
  }
}, 30_000);

test("context document sync accepts a unit wider than the roadmap context cap and stores its text whole", async () => {
  const b = shared;
  const raw = "x".repeat(16_001);
  const response = await post<RoadmapContextDocumentSyncPushResponse>(
    `${b.url}/roadmap/context-document/sync/push`,
    {
      replica_id: R1,
      document: syncDocument("document-sync-cap", [{
        id: "unit-sync-cap",
        source_target: "body",
        raw,
        deported_at: "2026-09-23T14:00:00.000Z",
        position: 0,
      }]),
    },
  );
  expect([response.status, response.body.document.units.map((unit) => unit.raw === raw)]).toEqual([200, [true]]);
}, 30_000);

test("context document sync rejects every valid immutable-field divergence", async () => {
  const b = shared;
  const [bodyUnit, appendUnit] = documentUnits("immutable-field", 2, "original");
  const document = syncDocument("document-sync-immutable-fields", [bodyUnit!, appendUnit!]);
  const inserted = await post<RoadmapContextDocumentSyncPushResponse>(
    `${b.url}/roadmap/context-document/sync/push`,
    { replica_id: R1, document },
  );
  expect(inserted.status).toBe(200);

  const cases: readonly [string, RoadmapContextDocument][] = [
    ["roadmap_item_id", { ...document, roadmap_item_id: "card-document-sync-other" }],
    ["project_key", { ...document, project_key: "github.com/vocsap/other-sync-routes-repo" }],
    ["created_by", { ...document, created_by: "cli:other-host:other-user" }],
    ["created_at", { ...document, created_at: "2026-09-23T14:00:01.000Z" }],
    [
      "source_target",
      { ...document, units: [{ ...bodyUnit!, source_target: "2026-09-23T14:00:02.000Z" }, appendUnit!] },
    ],
    [
      "deported_at",
      { ...document, units: [{ ...bodyUnit!, deported_at: "2026-09-23T14:00:01.000Z" }, appendUnit!] },
    ],
    [
      "position",
      { ...document, units: [{ ...bodyUnit!, position: 1 }, { ...appendUnit!, position: 0 }] },
    ],
  ];
  for (const [field, divergent] of cases) {
    const refused = await post<{ error?: string }>(`${b.url}/roadmap/context-document/sync/push`, {
      replica_id: R1,
      document: divergent,
    });
    expect([field, refused.status]).toEqual([field, 409]);
  }
}, 30_000);

test("resolve requires the same author proof as any other Deck roadmap write", async () => {
  const replica = deadReplica;
  const unsigned = await post<{ error?: string }>(`${replica.url}/roadmap/sync/resolve`, {
    id: "whatever",
    choice: "local",
    by: "deck",
  });
  expect([
    "an unsigned write claiming the operator identity is refused before anything else",
    unsigned.status,
  ]).toEqual(["an unsigned write claiming the operator identity is refused before anything else", 401]);

  const signedUnknown = await post<{ error?: string }>(
    `${replica.url}/roadmap/sync/resolve`,
    deckAuthored({ id: "whatever", choice: "local" }, "/roadmap/sync/resolve")
  );
  expect(signedUnknown.status).toBe(404);

  const badChoice = await post<{ error?: string }>(
    `${replica.url}/roadmap/sync/resolve`,
    deckAuthored({ id: "whatever", choice: "take-mine" }, "/roadmap/sync/resolve")
  );
  expect(badChoice.status).toBe(400);
}, 20_000);

// ----- /roadmap/sync/queue-delta -----

type DeltaBody = Partial<RoadmapQueueDeltaResponse> &
  Partial<RoadmapQueueDeltaConflict> & { error?: string; op_index?: number; item_id?: string };
type QueueRows = Array<[string, number]>;

/** One project per test: the queue revision is per project, so tests on the shared upstream never meet. */
function queueProject(name: string): string {
  return `${PK}-qd-${name}`;
}

async function seedQueue(b: TestBroker, project: string, cards: Array<[string, number | null]>): Promise<void> {
  for (const [id, queue] of cards) {
    const res = await post(`${b.url}/roadmap/sync/push`, {
      replica_id: R1,
      item: pushItem({ id, project_key: project, queue }),
      expected_content_rev: null,
    });
    expect([id, res.status]).toEqual([id, 200]);
  }
}

async function queueRevOf(b: TestBroker, project: string): Promise<number> {
  const page = await pull(b, 0, 1);
  return page.body.queue_revs?.[project] ?? 0;
}

function storedQueue(b: TestBroker, project: string): QueueRows {
  const db = openBrokerDb(b.dbPath, { readonly: true });
  try {
    return (
      db
        .query("SELECT id, queue FROM roadmap_items WHERE project_key = ? AND queue IS NOT NULL ORDER BY queue, id")
        .all(project) as { id: string; queue: number }[]
    ).map((row) => [row.id, row.queue]);
  } finally {
    db.close();
  }
}

function receiptCount(b: TestBroker, project: string): number {
  const db = openBrokerDb(b.dbPath, { readonly: true });
  try {
    return (
      db.query("SELECT COUNT(*) AS n FROM roadmap_queue_receipts WHERE project_key = ?").get(project) as { n: number }
    ).n;
  } finally {
    db.close();
  }
}

function sendDelta(
  b: TestBroker,
  project: string,
  expected: number,
  ops: unknown,
  over: { mutation_id?: string; replica_id?: string } = {}
) {
  return post<DeltaBody>(`${b.url}/roadmap/sync/queue-delta`, {
    replica_id: over.replica_id ?? R1,
    project_key: project,
    mutation_id: over.mutation_id ?? crypto.randomUUID(),
    expected_queue_rev: expected,
    ops,
  });
}

test("queue-delta: a rank move depends on the queue revision alone, not on the content revision of the cards it moves", async () => {
  const b = shared;
  const project = queueProject("content");
  const [a, c, d] = ["qd-content-a", "qd-content-c", "qd-content-d"];
  await seedQueue(b, project, [[a, 1], [c, 2], [d, 3]]);
  const edited = await post<UpsertRes>(
    `${b.url}/roadmap/upsert`,
    deckAuthored({ project_key: project, id: d, title: "edited upstream after the replica read it" }, "/roadmap/upsert")
  );
  expect(edited.status).toBe(200);
  const before = await queueRevOf(b, project);
  const queueBefore = storedQueue(b, project);
  expect(queueBefore.map(([id]) => id).sort()).toEqual([a, c, d]);

  const res = await sendDelta(b, project, before, [{ op: "place", ids: [d], at: "start" }]);

  expect(res.status).toBe(200);
  expect(res.body.replayed).toBe(false);
  expect(storedQueue(b, project)).toEqual([[d, 1], [a, 2], [c, 3]]);
  expect(res.body.queue_rev).toBeGreaterThan(before);
  expect(res.body.queue_rev).toBe(await queueRevOf(b, project));
  expect(res.body.items?.map((row) => [row.id, row.queue]).sort()).toEqual([[a, 2], [c, 3], [d, 1]]);
  expect(res.body.items?.map((row) => row.updated_by)).toEqual(Array(3).fill(`via:${R1.slice(0, 8)}:deck`));
}, 20_000);

test("queue-delta: a retry after a lost response returns the stored receipt and applies nothing twice", async () => {
  const b = shared;
  const project = queueProject("retry");
  const [a, c] = ["qd-retry-a", "qd-retry-c"];
  await seedQueue(b, project, [[a, 1], [c, 2]]);
  const base = await queueRevOf(b, project);
  const mutation_id = crypto.randomUUID();
  const ops = [{ op: "remove", ids: [a] }];

  const first = await sendDelta(b, project, base, ops, { mutation_id });
  expect(first.status).toBe(200);
  expect(first.body.replayed).toBe(false);
  const settled = await queueRevOf(b, project);
  expect(settled).toBe(first.body.queue_rev!);

  // The base this request names is stale now (its own commit moved it), and the
  // operation could not apply a second time: only the receipt can answer.
  const retry = await sendDelta(b, project, base, ops, { mutation_id });
  expect(retry.status).toBe(200);
  expect(retry.body.replayed).toBe(true);
  expect(retry.body.payload_hash).toBe(first.body.payload_hash);
  expect(retry.body.queue_rev).toBe(first.body.queue_rev);
  expect(retry.body.items?.map((row) => row.id)).toEqual(first.body.items?.map((row) => row.id));
  expect(await queueRevOf(b, project)).toBe(settled);
  expect(storedQueue(b, project)).toEqual([[c, 1]]);
  expect(receiptCount(b, project)).toBe(1);
}, 20_000);

test("queue-delta: a receipt belongs to its replica and project: the same mutation id elsewhere is a new mutation", async () => {
  const b = shared;
  const project = queueProject("scope");
  const [a, c] = ["qd-scope-a", "qd-scope-c"];
  await seedQueue(b, project, [[a, 1], [c, 2]]);
  const mutation_id = crypto.randomUUID();

  const first = await sendDelta(b, project, await queueRevOf(b, project), [{ op: "remove", ids: [a] }], { mutation_id });
  expect(first.status).toBe(200);
  const other = await sendDelta(b, project, await queueRevOf(b, project), [{ op: "remove", ids: [c] }], {
    mutation_id,
    replica_id: R2,
  });

  expect([other.status, other.body.replayed]).toEqual([200, false]);
  expect(storedQueue(b, project)).toEqual([]);
}, 20_000);

test("queue-delta: the same mutation id with another payload is refused and changes nothing", async () => {
  const b = shared;
  const project = queueProject("reuse");
  const [a, c] = ["qd-reuse-a", "qd-reuse-c"];
  await seedQueue(b, project, [[a, 1], [c, 2]]);
  const base = await queueRevOf(b, project);
  const mutation_id = crypto.randomUUID();
  const first = await sendDelta(b, project, base, [{ op: "place", ids: [a], at: "end" }], { mutation_id });
  expect(first.status).toBe(200);
  const queueAfterFirst = storedQueue(b, project);
  const revAfterFirst = await queueRevOf(b, project);

  const reused = await sendDelta(b, project, base, [{ op: "place", ids: [c], at: "end" }], { mutation_id });

  expect(reused.status).toBe(409);
  expect(reused.body.reason).toBe("mutation_reused");
  expect(storedQueue(b, project)).toEqual(queueAfterFirst);
  expect(await queueRevOf(b, project)).toBe(revAfterFirst);
  expect(receiptCount(b, project)).toBe(1);
}, 20_000);

test("queue-delta: a stale base is refused with the current revision, writes no receipt, and the mutation can be sent again on the new base", async () => {
  const b = shared;
  const project = queueProject("stale");
  const [a, c, d] = ["qd-stale-a", "qd-stale-c", "qd-stale-d"];
  await seedQueue(b, project, [[a, 1], [c, 2]]);
  const stale = await queueRevOf(b, project);
  const third = await post(`${b.url}/roadmap/sync/push`, {
    replica_id: R2,
    item: pushItem({ id: d, project_key: project, queue: 3 }),
    expected_content_rev: null,
  });
  expect(third.status).toBe(200);
  const current = await queueRevOf(b, project);
  expect(current).toBeGreaterThan(stale);
  const queueBefore = storedQueue(b, project);
  const mutation_id = crypto.randomUUID();

  const refused = await sendDelta(b, project, stale, [{ op: "place", ids: [a], at: "end" }], { mutation_id });

  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({ error: "conflict", reason: "queue_rev", queue_rev: current });
  expect(storedQueue(b, project)).toEqual(queueBefore);
  expect(receiptCount(b, project)).toBe(0);
  const again = await sendDelta(b, project, current, [{ op: "place", ids: [a], at: "end" }], { mutation_id });
  expect([again.status, again.body.replayed]).toEqual([200, false]);
  expect(storedQueue(b, project)).toEqual([[c, 1], [d, 2], [a, 3]]);
}, 20_000);

test("queue-delta: a card the project does not have is a 404 naming it, and nothing is written or receipted", async () => {
  const b = shared;
  const project = queueProject("atomic");
  const [a, c, d] = ["qd-atomic-a", "qd-atomic-c", "qd-atomic-d"];
  await seedQueue(b, project, [[a, 1], [c, 2], [d, 3]]);
  const base = await queueRevOf(b, project);
  const queueBefore = storedQueue(b, project);

  const refused = await sendDelta(b, project, base, [
    { op: "place", ids: [a], at: "end" },
    { op: "join", ids: [c], anchor: "qd-atomic-not-a-card" },
  ]);
  const unknown = await sendDelta(b, project, base, [{ op: "remove", ids: [a, "qd-atomic-no-such-card"] }]);

  expect([refused.status, refused.body.item_id]).toEqual([404, "qd-atomic-not-a-card"]);
  expect([unknown.status, unknown.body.item_id]).toEqual([404, "qd-atomic-no-such-card"]);
  expect(storedQueue(b, project)).toEqual(queueBefore);
  expect(await queueRevOf(b, project)).toBe(base);
  expect(receiptCount(b, project)).toBe(0);
}, 20_000);

test("queue-delta: an anchor that exists but is not queued is refused with the operation index, whole delta unapplied", async () => {
  const b = shared;
  const project = queueProject("anchor");
  const [a, c, off] = ["qd-anchor-a", "qd-anchor-c", "qd-anchor-off"];
  await seedQueue(b, project, [[a, 1], [c, 2], [off, null]]);
  const base = await queueRevOf(b, project);
  const queueBefore = storedQueue(b, project);

  const refused = await sendDelta(b, project, base, [
    { op: "place", ids: [a], at: "end" },
    { op: "place", ids: [c], before: off },
  ]);

  expect(refused.status).toBe(400);
  expect([refused.body.op_index, refused.body.item_id]).toEqual([1, off]);
  expect(storedQueue(b, project)).toEqual(queueBefore);
  expect(await queueRevOf(b, project)).toBe(base);
}, 20_000);

test("queue-delta: a directive cannot share a wave, a done card cannot be queued, an inactive one is a 403", async () => {
  const b = shared;
  const project = queueProject("rules");
  const [a, dir, done, off] = ["qd-rules-a", "qd-rules-dir", "qd-rules-done", "qd-rules-off"];
  await seedQueue(b, project, [[a, 1]]);
  for (const extra of [
    pushItem({ id: dir, project_key: project, kind: "directive", directive: "clear", queue: 2 }),
    pushItem({ id: done, project_key: project, status: "done", queue: null }),
    pushItem({ id: off, project_key: project, inactive: true, queue: null }),
  ]) {
    const res = await post(`${b.url}/roadmap/sync/push`, { replica_id: R1, item: extra, expected_content_rev: null });
    expect([extra.id, res.status]).toEqual([extra.id, 200]);
  }
  const base = await queueRevOf(b, project);
  const queueBefore = storedQueue(b, project);

  const joined = await sendDelta(b, project, base, [{ op: "join", ids: [a], anchor: dir }]);
  const finished = await sendDelta(b, project, base, [{ op: "place", ids: [done], at: "end" }]);
  const inactive = await sendDelta(b, project, base, [{ op: "place", ids: [off], at: "end" }]);

  expect([joined.status, joined.body.item_id]).toEqual([400, dir]);
  expect([finished.status, finished.body.item_id]).toEqual([400, done]);
  expect([inactive.status, inactive.body.item_id]).toEqual([403, off]);
  expect(storedQueue(b, project)).toEqual(queueBefore);
}, 30_000);

test("queue-delta: a fault while the receipt is written rolls the whole mutation back, then the retry applies it", async () => {
  const b = shared;
  const project = queueProject("fault");
  const [a, c] = ["qd-fault-a", "qd-fault-c"];
  await seedQueue(b, project, [[a, 1], [c, 2]]);
  const base = await queueRevOf(b, project);
  const queueBefore = storedQueue(b, project);
  const mutation_id = crypto.randomUUID();
  const ops = [{ op: "place", ids: [c], at: "start" }];
  const trigger = `zz_fault_${project.replace(/[^a-z0-9]/g, "_")}`;
  const db = openBrokerDb(b.dbPath);
  db.run(
    `CREATE TRIGGER ${trigger} BEFORE INSERT ON roadmap_queue_receipts WHEN new.project_key = '${project}'
     BEGIN SELECT RAISE(ABORT, 'receipt fault'); END`
  );
  try {
    const failed = await sendDelta(b, project, base, ops, { mutation_id });

    expect(failed.status).toBe(500);
    expect(storedQueue(b, project)).toEqual(queueBefore);
    expect(await queueRevOf(b, project)).toBe(base);
  } finally {
    db.run(`DROP TRIGGER IF EXISTS ${trigger}`);
    db.close();
  }

  const retried = await sendDelta(b, project, base, ops, { mutation_id });
  expect([retried.status, retried.body.replayed]).toEqual([200, false]);
  expect(storedQueue(b, project)).toEqual([[c, 1], [a, 2]]);
}, 30_000);

test("queue-delta: a queue of 520 cards is rearranged in one transaction, with no cap on the queue", async () => {
  const b = shared;
  const project = queueProject("big");
  const ids = Array.from({ length: 520 }, (_, i) => `qd-big-${String(i).padStart(3, "0")}`);
  const db = openBrokerDb(b.dbPath);
  try {
    db.transaction(() => {
      ids.forEach((id, i) => {
        db.run(
          "INSERT INTO roadmap_items (id, project_key, kind, title, created_at, updated_at, queue, lot_id) VALUES (?, ?, 'feature', 'big', 'x', 'x', ?, 'default')",
          [id, project, i + 1]
        );
      });
    })();
  } finally {
    db.close();
  }
  const base = await queueRevOf(b, project);
  expect(base).toBeGreaterThanOrEqual(520);

  const res = await sendDelta(b, project, base, [{ op: "place", ids: [ids[519]!], at: "start" }]);

  expect(res.status).toBe(200);
  const queue = storedQueue(b, project);
  expect(queue).toHaveLength(520);
  expect(queue[0]).toEqual([ids[519]!, 1]);
  expect(queue[1]).toEqual([ids[0]!, 2]);
  expect(queue[519]).toEqual([ids[518]!, 520]);
  expect(res.body.items).toHaveLength(520);

  const cleared = await sendDelta(b, project, res.body.queue_rev!, [{ op: "clear" }]);
  expect(cleared.status).toBe(200);
  expect(storedQueue(b, project)).toEqual([]);
  expect(cleared.body.items).toHaveLength(520);
}, 60_000);

test("queue-delta: a card work-locked by another relay refuses the whole delta, a card that only takes a new number does not", async () => {
  const b = shared;
  const project = queueProject("lock");
  const [a, c, d] = ["qd-lock-a", "qd-lock-c", "qd-lock-d"];
  await seedQueue(b, project, [[a, 1], [c, 2], [d, 3]]);
  const claim = await post<RoadmapSyncLockClaimResponse>(`${b.url}/roadmap/sync/lock`, {
    replica_id: R2,
    id: c,
    action: "claim",
    owner: { peer_id: "agent-lock-owner", group_id: null },
  });
  expect(claim.status).toBe(200);
  const base = await queueRevOf(b, project);
  const queueBefore = storedQueue(b, project);

  const refused = await sendDelta(b, project, base, [
    { op: "place", ids: [d], at: "start" },
    { op: "remove", ids: [c] },
  ]);

  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({ reason: "locked_upstream", item_id: c, queue_rev: base });
  expect(storedQueue(b, project)).toEqual(queueBefore);
  expect(receiptCount(b, project)).toBe(0);

  const renumbered = await sendDelta(b, project, base, [{ op: "place", ids: [d], at: "start" }]);
  expect(renumbered.status).toBe(200);
  expect(storedQueue(b, project)).toEqual([[d, 1], [a, 2], [c, 3]]);

  const holder = await sendDelta(b, project, renumbered.body.queue_rev!, [{ op: "remove", ids: [c] }], { replica_id: R2 });
  expect(holder.status).toBe(200);
  expect(storedQueue(b, project)).toEqual([[d, 1], [a, 2]]);

  const requeued = await sendDelta(b, project, holder.body.queue_rev!, [{ op: "place", ids: [c], at: "end" }]);
  expect([requeued.status, requeued.body.item_id]).toEqual([409, c]);
}, 30_000);

test("queue-delta: a clear that would unqueue a card locked by another relay is refused", async () => {
  const b = shared;
  const project = queueProject("lockclear");
  const [a, c] = ["qd-lockclear-a", "qd-lockclear-c"];
  await seedQueue(b, project, [[a, 1], [c, 2]]);
  const claim = await post(`${b.url}/roadmap/sync/lock`, {
    replica_id: R2,
    id: a,
    action: "claim",
    owner: { peer_id: "agent-lockclear-owner", group_id: null },
  });
  expect(claim.status).toBe(200);
  const base = await queueRevOf(b, project);

  const refused = await sendDelta(b, project, base, [{ op: "clear" }]);

  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({ reason: "locked_upstream", item_id: a });
  expect(storedQueue(b, project)).toHaveLength(2);
}, 20_000);

test("queue-delta: a done card that kept a rank is outside the queue: never renumbered, rewritten, receipted or removable", async () => {
  const b = shared;
  const project = queueProject("done");
  const [a, dir, done] = ["qd-done-a", "qd-done-dir", "qd-done-x"];
  await seedQueue(b, project, [[a, 1]]);
  for (const item of [
    pushItem({ id: dir, project_key: project, kind: "directive", directive: "clear", queue: 2 }),
    pushItem({ id: done, project_key: project, queue: 2 }),
  ]) {
    const res = await post(`${b.url}/roadmap/sync/push`, { replica_id: R1, item, expected_content_rev: null });
    expect([item.id, res.status]).toEqual([item.id, 200]);
  }
  // A card finished through a direct write keeps its rank, sharing wave 2 with the directive.
  const direct = openBrokerDb(b.dbPath);
  try {
    direct.run("UPDATE roadmap_items SET status = 'done' WHERE id = ?", [done]);
  } finally {
    direct.close();
  }
  const doneRow = (): unknown => {
    const db = openBrokerDb(b.dbPath, { readonly: true });
    try {
      return db.query("SELECT queue, rev, updated_by, updated_at, status FROM roadmap_items WHERE id = ?").get(done);
    } finally {
      db.close();
    }
  };
  const untouched = doneRow();
  expect(untouched).toMatchObject({ queue: 2, status: "done" });
  const base = await queueRevOf(b, project);

  const moved = await sendDelta(b, project, base, [{ op: "place", ids: [dir], at: "start" }]);

  expect(moved.status).toBe(200);
  expect(moved.body.items?.map((row) => row.id).sort()).toEqual([a, dir]);
  expect(storedQueue(b, project)).toEqual([[dir, 1], [a, 2], [done, 2]]);
  expect(doneRow()).toEqual(untouched);

  const removal = await sendDelta(b, project, moved.body.queue_rev!, [{ op: "remove", ids: [done] }]);
  expect([removal.status, removal.body.item_id, removal.body.op_index]).toEqual([400, done, 0]);
  expect(doneRow()).toEqual(untouched);
}, 30_000);

test("queue-delta: a receipt keeps which cards moved, never their rows, and a replay answers with the current rows", async () => {
  const b = shared;
  const project = queueProject("receipt");
  const [a, c] = ["qd-receipt-a", "qd-receipt-c"];
  for (const [id, queue] of [[a, 1], [c, 2]] as const) {
    const res = await post(`${b.url}/roadmap/sync/push`, {
      replica_id: R1,
      item: pushItem({ id, project_key: project, queue, description: `RECEIPT-BODY-${"x".repeat(3000)}`, context: "y".repeat(3000) }),
      expected_content_rev: null,
    });
    expect([id, res.status]).toEqual([id, 200]);
  }
  const base = await queueRevOf(b, project);
  const mutation_id = crypto.randomUUID();
  const ops = [{ op: "place", ids: [c], at: "start" }];

  const first = await sendDelta(b, project, base, ops, { mutation_id });

  expect(first.status).toBe(200);
  expect(first.body.items?.map((row) => row.description.slice(0, 12))).toEqual(["RECEIPT-BODY", "RECEIPT-BODY"]);
  const db = openBrokerDb(b.dbPath, { readonly: true });
  let stored: string;
  try {
    stored = (
      db.query("SELECT response FROM roadmap_queue_receipts WHERE project_key = ?").get(project) as { response: string }
    ).response;
  } finally {
    db.close();
  }
  const receipt = JSON.parse(stored) as { changes: Record<string, unknown>[] };
  expect(Object.keys(receipt).sort()).toEqual(["changes", "mutation_id", "payload_hash", "queue_rev"]);
  expect(receipt.changes.map((change) => Object.keys(change).sort().join(","))).toEqual(["id,queue,rev", "id,queue,rev"]);
  expect(stored).not.toContain("RECEIPT-BODY");
  expect(stored.length).toBeLessThan(600);

  const edited = await post<UpsertRes>(
    `${b.url}/roadmap/upsert`,
    deckAuthored({ project_key: project, id: a, title: "edited after the receipt was written" }, "/roadmap/upsert")
  );
  expect(edited.status).toBe(200);
  const replay = await sendDelta(b, project, base, ops, { mutation_id });

  expect([replay.status, replay.body.replayed, replay.body.queue_rev]).toEqual([200, true, first.body.queue_rev]);
  expect(replay.body.items?.find((row) => row.id === a)?.title).toBe("edited after the receipt was written");
}, 30_000);

test("queue revision: every writer of the rank moves the project's revision and only the project's", async () => {
  const b = shared;
  const bystander = queueProject("bystander");
  await seedQueue(b, bystander, [["qd-bystander-a", 1]]);
  const bystanderRev = await queueRevOf(b, bystander);
  expect(bystanderRev).toBeGreaterThan(0);

  const sql = (run: (db: ReturnType<typeof openBrokerDb>) => void) => async () => {
    const db = openBrokerDb(b.dbPath);
    try {
      run(db);
    } finally {
      db.close();
    }
  };
  const writers: Array<[string, (project: string, id: string) => Promise<unknown>]> = [
    ["an upsert creating a queued card", (p) => post(`${b.url}/roadmap/upsert`, deckAuthored({ project_key: p, title: "queued", queue: 7 }, "/roadmap/upsert"))],
    ["an upsert changing the rank", (p, id) => post(`${b.url}/roadmap/upsert`, deckAuthored({ project_key: p, id, queue: 4 }, "/roadmap/upsert"))],
    ["an upsert to a terminal status", (p, id) => post(`${b.url}/roadmap/upsert`, deckAuthored({ project_key: p, id, status: "done" }, "/roadmap/upsert"))],
    ["an archive", (_p, id) => post(`${b.url}/roadmap/archive`, deckAuthored({ id }, "/roadmap/archive"))],
    ["a reorder", (p, id) => post(`${b.url}/roadmap/reorder`, deckAuthored({ project_key: p, ids: [id], waves: [[id]] }, "/roadmap/reorder"))],
    ["a clearing reorder", (p) => post(`${b.url}/roadmap/reorder`, deckAuthored({ project_key: p, ids: [], waves: [] }, "/roadmap/reorder"))],
    [
      "a replica push carrying a rank",
      (p) =>
        post(`${b.url}/roadmap/sync/push`, {
          replica_id: R1,
          item: pushItem({ id: `qd-writers-pushed-${crypto.randomUUID().slice(0, 8)}`, project_key: p, queue: 9 }),
          expected_content_rev: null,
        }),
    ],
    ["a direct UPDATE of the column", (_p, id) => sql((db) => db.run("UPDATE roadmap_items SET queue = 5 WHERE id = ?", [id]))()],
    // The revision a pull serves is the default lot's: leaving it is a change of that queue.
    ["a direct move to another lot", (_p, id) => sql((db) => db.run("UPDATE roadmap_items SET lot_id = 'qd-other-lot' WHERE id = ?", [id]))()],
    ["a direct UPDATE to NULL", (_p, id) => sql((db) => db.run("UPDATE roadmap_items SET queue = NULL WHERE id = ?", [id]))()],
    [
      "an INSERT OR REPLACE dropping a queued card's rank",
      (p, id) =>
        sql((db) =>
          db.run("INSERT OR REPLACE INTO roadmap_items (id, project_key, kind, title, created_at, updated_at) VALUES (?, ?, 'feature', 'replaced', 'x', 'x')", [id, p])
        )(),
    ],
    ["a DELETE of a queued card", (_p, id) => sql((db) => db.run("DELETE FROM roadmap_items WHERE id = ?", [id]))()],
  ];
  for (const [name, write] of writers) {
    const project = queueProject(`writers-${name.replace(/[^a-z]+/g, "-").slice(0, 24)}`);
    const id = `qd-writers-${crypto.randomUUID().slice(0, 12)}`;
    await seedQueue(b, project, [[id, 1]]);
    const before = await queueRevOf(b, project);

    await write(project, id);

    expect([name, (await queueRevOf(b, project)) > before]).toEqual([name, true]);
    expect([name, await queueRevOf(b, bystander)]).toEqual([name, bystanderRev]);
  }
}, 60_000);

test("queue revision: a write that leaves the rank as it was moves nothing, and a refused insert leaves no trace", async () => {
  const b = shared;
  const project = queueProject("noop");
  const id = "qd-noop-a";
  await seedQueue(b, project, [[id, 1], ["qd-noop-b", null]]);
  const before = await queueRevOf(b, project);
  const db = openBrokerDb(b.dbPath);
  try {
    db.run("UPDATE roadmap_items SET queue = 1 WHERE id = ?", [id]);
    db.run("UPDATE roadmap_items SET title = 'renamed' WHERE id = ?", [id]);
    db.run("UPDATE roadmap_items SET queue = NULL WHERE id = 'qd-noop-b'");
    expect(() =>
      db.run("INSERT INTO roadmap_items (id, project_key, kind, title, created_at, updated_at) VALUES (?, ?, 'feature', 'dup', 'x', 'x')", [id, project])
    ).toThrow();
  } finally {
    db.close();
  }

  expect(await queueRevOf(b, project)).toBe(before);
}, 20_000);

test("queue revision: pull reports a revision for a project that has a queue and none for one that never had", async () => {
  const b = shared;
  const queued = queueProject("pulled");
  const never = queueProject("never");
  await seedQueue(b, queued, [["qd-pulled-a", 1]]);
  await seedQueue(b, never, [["qd-never-a", null]]);

  const page = await pull(b, 0, 1);

  expect(page.body.queue_revs?.[queued]).toBeGreaterThan(0);
  expect(Object.keys(page.body.queue_revs ?? {})).not.toContain(never);
}, 20_000);

test("queue-delta: the route is gated like the other replication routes, and malformed envelopes are refused before anything is read", async () => {
  const project = queueProject("gates");
  const body = {
    replica_id: R1,
    project_key: project,
    mutation_id: crypto.randomUUID(),
    expected_queue_rev: 0,
    ops: [{ op: "clear" }],
  };
  const probe = (b: TestBroker, withToken: boolean, payload: unknown) =>
    fetch(`${b.url}/roadmap/sync/queue-delta`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(withToken ? { authorization: `Bearer ${TOKEN}` } : {}) },
      body: JSON.stringify(payload),
    });

  const tokenless = await probe(openUpstream, false, body);
  expect([tokenless.status, ((await tokenless.json()) as { error: string }).error.includes("broker_token")]).toEqual([403, true]);
  const noRoleRes = await probe(noRole, true, body);
  expect([noRoleRes.status, ((await noRoleRes.json()) as { error: string }).error.includes("serve_replicas")]).toEqual([403, true]);
  expect((await probe(deadReplica, true, body)).status).toBe(403);
  expect((await probe(bare, true, body)).status).toBe(403);

  for (const [name, payload] of [
    ["a miscased project", { ...body, project_key: project.toUpperCase() }],
    ["a bad mutation id", { ...body, mutation_id: "short" }],
    ["a float revision", { ...body, expected_queue_rev: 1.5 }],
    ["a negative revision", { ...body, expected_queue_rev: -1 }],
    ["no operations", { ...body, ops: [] }],
    ["a malformed card id", { ...body, ops: [{ op: "remove", ids: ["bad id!"] }] }],
    ["a bad replica id", { ...body, replica_id: "X" }],
  ] as const) {
    const res = await probe(shared, true, payload);
    expect([name, res.status]).toEqual([name, 400]);
  }
  expect(receiptCount(shared, project)).toBe(0);
}, 30_000);

function lotSql(b: TestBroker, statement: string, ...params: (string | number | null)[]): void {
  const db = openBrokerDb(b.dbPath);
  try {
    db.run(statement, params);
  } finally {
    db.close();
  }
}

function placeIn(b: TestBroker, id: string) {
  const db = openBrokerDb(b.dbPath, { readonly: true });
  try {
    return db.query("SELECT title, lot_id, queue FROM roadmap_items WHERE id = ?").get(id);
  } finally {
    db.close();
  }
}

test("queue-delta and pull see the default lot alone: a named lot's card is refused, kept by a clear, and its revision is not served", async () => {
  const b = shared;
  const project = queueProject("named");
  const [plain, first, last, lotless] = ["qd-named-default", "qd-named-first", "qd-named-last", "qd-named-lotless"];
  await seedQueue(b, project, [[plain, 1], [first, null], [last, null], [lotless, null]]);
  // One lot id sorts before 'default' and one after, each at its own revision:
  // an unfiltered revision read picks one of them.
  lotSql(b, "UPDATE roadmap_items SET lot_id = 'aa-lot', queue = 1 WHERE id = ?", first);
  lotSql(b, "UPDATE roadmap_items SET lot_id = 'zz-lot', queue = 1 WHERE id = ?", last);
  for (const rank of [2, 3, 4]) {
    lotSql(b, "UPDATE roadmap_items SET queue = ? WHERE id = ?", rank, first);
    lotSql(b, "UPDATE roadmap_items SET queue = ? WHERE id = ?", rank, last);
  }
  lotSql(b, "UPDATE roadmap_items SET queue = 5 WHERE id = ?", last);
  const db = openBrokerDb(b.dbPath, { readonly: true });
  const defaultRev = (
    db.query("SELECT rev FROM roadmap_queue_state WHERE project_key = ? AND lot_id = 'default'").get(project) as {
      rev: number;
    }
  ).rev;
  db.close();
  expect(await queueRevOf(b, project)).toBe(defaultRev);

  const named = await sendDelta(b, project, defaultRev, [{ op: "place", ids: [first], at: "end" }]);
  expect([named.status, named.body.item_id]).toEqual([400, first]);
  const cleared = await sendDelta(b, project, defaultRev, [{ op: "clear" }]);

  expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
  expect([plain, first, last].map((id) => placeIn(b, id))).toMatchObject([
    { lot_id: "default", queue: null },
    { lot_id: "aa-lot", queue: 4 },
    { lot_id: "zz-lot", queue: 5 },
  ]);
  const placed = await sendDelta(b, project, await queueRevOf(b, project), [{ op: "place", ids: [lotless], at: "end" }]);
  expect(placed.status, JSON.stringify(placed.body)).toBe(200);
  expect(placeIn(b, lotless)).toMatchObject({ lot_id: "default", queue: 1 });
}, 30_000);

test("a push carrying a rank for a card of a named lot lands the content and not the rank", async () => {
  const b = shared;
  const project = queueProject("named-push");
  const id = "qd-named-push";
  await seedQueue(b, project, [[id, null]]);
  lotSql(b, "UPDATE roadmap_items SET lot_id = 'lot-p' WHERE id = ?", id);
  const db = openBrokerDb(b.dbPath, { readonly: true });
  const { content_rev } = db.query("SELECT content_rev FROM roadmap_items WHERE id = ?").get(id) as { content_rev: number };
  db.close();

  const pushed = await post(`${b.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id, project_key: project, title: "edited on the replica", queue: 3 }),
    expected_content_rev: content_rev,
  });

  expect(pushed.status, JSON.stringify(pushed.body)).toBe(200);
  expect(placeIn(b, id)).toEqual({ title: "edited on the replica", lot_id: "lot-p", queue: null });
}, 30_000);

test("a push with queue: null keeps a named lot card's stored rank and lands the content", async () => {
  const b = shared;
  const project = queueProject("named-push-null");
  const id = "qd-named-push-null";
  await seedQueue(b, project, [[id, null]]);
  lotSql(b, "UPDATE roadmap_items SET lot_id = 'lot-p', queue = 5 WHERE id = ?", id);
  const push = async (title: string, status: "planned" | "done") => {
    const db = openBrokerDb(b.dbPath, { readonly: true });
    const { content_rev } = db.query("SELECT content_rev FROM roadmap_items WHERE id = ?").get(id) as { content_rev: number };
    db.close();
    return post(`${b.url}/roadmap/sync/push`, {
      replica_id: R1,
      item: pushItem({ id, project_key: project, title, status, queue: null }),
      expected_content_rev: content_rev,
    });
  };

  const log = () => Bun.file(join(b.tmpDir, "logs", "broker.log")).text();
  const liveStart = (await log()).length;

  const live = await push("edited by an older replica", "planned");

  expect(live.status, JSON.stringify(live.body)).toBe(200);
  expect(placeIn(b, id)).toEqual({ title: "edited by an older replica", lot_id: "lot-p", queue: 5 });
  expect((await log()).slice(liveStart)).toContain(`'${id}' belongs to a named lot -- a rank cannot be written there, rank ignored`);
  const closingStart = (await log()).length;
  expect((await push("closed by an older replica", "done")).status).toBe(200);
  expect(placeIn(b, id)).toEqual({ title: "closed by an older replica", lot_id: "lot-p", queue: null });
  expect((await log()).slice(closingStart), "nothing was ignored").not.toContain("rank ignored");
}, 30_000);

test("pull, push replies and a replayed delta serve a named lot's card without its rank", async () => {
  const b = shared;
  const project = queueProject("masked");
  const [id, mate] = ["qd-masked-a", "qd-masked-b"];
  await seedQueue(b, project, [[id, 1], [mate, 2]]);
  const mutation = crypto.randomUUID();
  const expected = await queueRevOf(b, project);
  const ops = [{ op: "place", ids: [mate], before: id }];
  expect((await sendDelta(b, project, expected, ops, { mutation_id: mutation })).status).toBe(200);
  lotSql(b, "UPDATE roadmap_items SET lot_id = 'lot-m', queue = 7 WHERE id = ?", id);

  const pulled = (await pull(b, 0, 500)).body;
  let cursor = pulled.next_rev;
  let seen = pulled.items.find((item) => item.id === id);
  while (seen === undefined) {
    const page = (await pull(b, cursor, 500)).body;
    expect(page.items.length, "the card is on some page").toBeGreaterThan(0);
    cursor = page.next_rev;
    seen = page.items.find((item) => item.id === id);
  }
  expect([seen.lot_id, seen.queue, seen.lot_rank]).toEqual(["lot-m", null, 7]);

  const push = (expected_content_rev: number | null, title: string) =>
    post<{ item: { queue: number | null; lot_rank?: number | null } }>(`${b.url}/roadmap/sync/push`, {
      replica_id: R1,
      item: pushItem({ id, project_key: project, title, queue: undefined }),
      expected_content_rev,
    });
  const refused = await push(null, "stale base");
  const accepted = await push(seen.content_rev, "accepted");
  expect([refused.status, refused.body.item.queue, refused.body.item.lot_rank]).toEqual([409, null, 7]);
  expect([accepted.status, accepted.body.item.queue, accepted.body.item.lot_rank]).toEqual([200, null, 7]);

  const replayed = await sendDelta(b, project, expected, ops, { mutation_id: mutation });
  expect(replayed.body.replayed).toBe(true);
  const replayedCard = replayed.body.items?.find((item) => item.id === id);
  expect([replayedCard?.queue, replayedCard?.lot_rank]).toEqual([null, 7]);
  expect(placeIn(b, id)).toMatchObject({ lot_id: "lot-m", queue: 7 });
}, 30_000);

test("a pull announces every project's lots and lot revisions, and a rank travels beside a masked queue", async () => {
  const b = shared;
  const projects = { open: queueProject("announce-open"), closed: queueProject("announce-closed") };
  const createdAt = "2026-01-01T00:00:00.000Z";
  const lotRow = (project: string, name: string, closed_at: string | null, color: number | null) =>
    lotSql(
      b,
      "INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at, color) VALUES (?, 'announce-lot', ?, 'deck', ?, ?, ?)",
      project, name, createdAt, closed_at, color
    );
  lotRow(projects.open, "open one", null, 3);
  lotRow(projects.closed, "closed one", createdAt, null);
  const [ranked, queued, loose, unranked] = ["an-ranked", "an-default", "an-loose", "an-unranked"];
  await seedQueue(b, projects.open, [[queued, 1], [ranked, null], [loose, null]]);
  await seedQueue(b, projects.closed, [[unranked, null]]);
  // A different number of writes per queue, so that no two revisions can be mistaken for each other.
  for (const rank of [1, 2, 5, 4, 3]) lotSql(b, "UPDATE roadmap_items SET lot_id = 'announce-lot', queue = ? WHERE id = ?", rank, ranked);
  for (const rank of [2, 1]) lotSql(b, "UPDATE roadmap_items SET queue = ? WHERE id = ?", rank, queued);
  lotSql(b, "UPDATE roadmap_items SET lot_id = 'announce-lot' WHERE id = ?", unranked);

  const wanted = new Set([ranked, queued, loose, unranked]);
  const rows = new Map<string, RoadmapSyncRow>();
  let page = (await pull(b, 0, 500)).body;
  for (;;) {
    for (const item of page.items) if (wanted.has(item.id)) rows.set(item.id, item);
    if (rows.size === wanted.size) break;
    expect(page.items.length, "every seeded card is on some page").toBeGreaterThan(0);
    page = (await pull(b, page.next_rev, 500)).body;
  }

  expect(page.lot_protocol).toBe(2);
  const revs = [lotRev(b, projects.open, "announce-lot"), lotRev(b, projects.closed, "announce-lot"), lotRev(b, projects.open, "default")];
  expect(new Set(revs).size, "non-vacuity: the three revisions differ").toBe(3);
  expect(page.lot_queue_revs?.[projects.open]).toEqual({ "announce-lot": revs[0]!, default: revs[2]! });
  expect(page.lot_queue_revs?.[projects.closed]).toEqual({ "announce-lot": revs[1]! });
  expect([page.queue_revs?.[projects.open], page.queue_revs?.[projects.closed]]).toEqual([revs[2]!, undefined]);
  expect(Object.values(page.queue_revs ?? {}).every((rev) => typeof rev === "number")).toBe(true);
  expect(page.lots?.filter((lot) => lot.id === "announce-lot")).toEqual([
    { project_key: projects.closed, id: "announce-lot", name: "closed one", created_by: "deck", created_at: createdAt, closed_at: createdAt, color: null },
    { project_key: projects.open, id: "announce-lot", name: "open one", created_by: "deck", created_at: createdAt, closed_at: null, color: 3 },
  ]);
  const place = (id: string) => {
    const row = rows.get(id)!;
    return [row.queue, "lot_rank" in row ? row.lot_rank : "absent"];
  };
  expect([place(ranked), place(unranked), place(queued), place(loose)]).toEqual([
    [null, 3],
    [null, null],
    [1, "absent"],
    [null, "absent"],
  ]);
}, 30_000);

// ----- /roadmap/sync/queue-delta, version 2 -----

type LotDeltaBody = Partial<RoadmapLotQueueDeltaResponse> &
  Partial<RoadmapLotQueueDeltaConflict> & { error?: string; op_index?: number; code?: string };
type Places = Array<[string, string | null, number | null]>;

async function lotProject(name: string, cards: Array<[string, "a" | "b" | "default" | null, number | null]>) {
  const b = shared;
  const project = queueProject(`v2-${name}`);
  const lot = { a: `${name}-lot-a`, b: `${name}-lot-b`, closed: `${name}-lot-closed` };
  const card = (n: string) => `qd2-${name}-${n}`;
  for (const [key, closedAt] of [["a", null], ["b", null], ["closed", "2026-01-01T00:00:00.000Z"]] as const) {
    lotSql(
      b,
      "INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at, color) VALUES (?, ?, 'lot', 'deck', '2026-01-01T00:00:00.000Z', ?, NULL)",
      project, lot[key], closedAt
    );
  }
  await seedQueue(b, project, cards.map(([n]) => [card(n), null] as [string, null]));
  for (const [n, where, rank] of cards) {
    const lotId = where === null || where === "default" ? where : lot[where];
    lotSql(b, "UPDATE roadmap_items SET lot_id = ?, queue = ? WHERE id = ?", lotId, rank, card(n));
  }
  return { b, project, lot, card };
}

function placesOf(b: TestBroker, project: string): Places {
  const db = openBrokerDb(b.dbPath, { readonly: true });
  try {
    return (
      db.query("SELECT id, lot_id, queue FROM roadmap_items WHERE project_key = ? ORDER BY id").all(project) as {
        id: string;
        lot_id: string | null;
        queue: number | null;
      }[]
    ).map((row) => [row.id, row.lot_id, row.queue]);
  } finally {
    db.close();
  }
}

function lotRev(b: TestBroker, project: string, lotId: string): number {
  const db = openBrokerDb(b.dbPath, { readonly: true });
  try {
    const row = db.query("SELECT rev FROM roadmap_queue_state WHERE project_key = ? AND lot_id = ?").get(project, lotId) as
      | { rev: number }
      | null;
    return row?.rev ?? 0;
  } finally {
    db.close();
  }
}

const currentLots = (b: TestBroker, project: string, ids: string[]) =>
  ids.map((lot_id) => ({ lot_id, expected_queue_rev: lotRev(b, project, lot_id) }));

function sendLotDelta(
  b: TestBroker,
  project: string,
  lots: unknown,
  ops: unknown,
  over: Record<string, unknown> = {}
) {
  return post<LotDeltaBody>(`${b.url}/roadmap/sync/queue-delta`, {
    replica_id: R1,
    project_key: project,
    mutation_id: crypto.randomUUID(),
    version: 2,
    lots,
    ops,
    ...over,
  });
}

test("queue-delta v2: each lot is judged on its own revision, and a stale one moves no other", async () => {
  const { b, project, lot, card } = await lotProject("two", [["a1", "a", 1], ["a2", "a", 2], ["b1", "b", 1], ["b2", "b", 2]]);
  const writtenAgainst = { a: currentLots(b, project, [lot.a]), b: currentLots(b, project, [lot.b]) };
  const defaultRev = lotRev(b, project, "default");

  const onA = await sendLotDelta(b, project, writtenAgainst.a, [{ op: "place", lot_id: lot.a, ids: [card("a2")], at: "start" }]);

  expect(onA.status, JSON.stringify(onA.body)).toBe(200);
  expect(onA.body.lot_revs).toEqual({ [lot.a]: lotRev(b, project, lot.a) });
  expect(lotRev(b, project, lot.b), "a write on one lot leaves the other's revision").toBe(writtenAgainst.b[0]!.expected_queue_rev);
  const stale = await sendLotDelta(b, project, writtenAgainst.a, [{ op: "remove", lot_id: lot.a, ids: [card("a1")] }]);
  expect([stale.status, stale.body.reason, stale.body.lot_id]).toEqual([409, "queue_rev", lot.a]);
  expect(stale.body.lot_revs).toEqual({ [lot.a]: lotRev(b, project, lot.a) });
  const onB = await sendLotDelta(b, project, writtenAgainst.b, [{ op: "join", lot_id: lot.b, ids: [card("b2")], anchor: card("b1") }]);

  expect(onB.status, JSON.stringify(onB.body)).toBe(200);
  expect(onB.body.items?.map((row) => [row.id, row.updated_by])).toEqual([[card("b2"), `via:${R1.slice(0, 8)}:deck`]]);
  expect(placesOf(b, project)).toEqual([
    [card("a1"), lot.a, 2],
    [card("a2"), lot.a, 1],
    [card("b1"), lot.b, 1],
    [card("b2"), lot.b, 1],
  ]);
  expect(lotRev(b, project, "default")).toBe(defaultRev);
}, 30_000);

test("queue-delta v2: a transfer writes lot and rank together, or neither", async () => {
  const { b, project, lot, card } = await lotProject("move", [["x", "a", 1], ["y", "a", 2], ["z", "b", 1]]);
  const before = placesOf(b, project);
  const transfer = [
    { op: "move_members", ids: [card("x")], from: lot.a, to: lot.b },
    { op: "place", lot_id: lot.b, ids: [card("x")], at: "end" },
  ];
  const both = [lot.a, lot.b];

  const stale = await sendLotDelta(b, project, [{ lot_id: lot.a, expected_queue_rev: lotRev(b, project, lot.a) }, { lot_id: lot.b, expected_queue_rev: 99 }], transfer);
  expect([stale.status, stale.body.lot_id]).toEqual([409, lot.b]);
  const trigger = "zz_fault_v2_receipt";
  lotSql(b, `CREATE TRIGGER ${trigger} BEFORE INSERT ON roadmap_queue_receipts WHEN new.project_key = '${project}' BEGIN SELECT RAISE(ABORT, 'receipt fault'); END`);
  try {
    expect((await sendLotDelta(b, project, currentLots(b, project, both), transfer)).status).toBe(500);
  } finally {
    lotSql(b, `DROP TRIGGER IF EXISTS ${trigger}`);
  }
  expect(placesOf(b, project), "a refused or failed transfer writes nothing").toEqual(before);
  expect(receiptCount(b, project)).toBe(0);

  const moved = await sendLotDelta(b, project, currentLots(b, project, both), transfer);

  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  expect(placesOf(b, project)).toEqual([
    [card("x"), lot.b, 2],
    [card("y"), lot.a, 1],
    [card("z"), lot.b, 1],
  ]);
  expect(moved.body.items?.map((row) => [row.id, row.lot_id, row.queue, row.lot_rank]).sort()).toEqual([
    [card("x"), lot.b, null, 2],
    [card("y"), lot.a, null, 1],
  ]);
}, 30_000);

test("queue-delta v2: a retry after a lost response answers the receipt, whose columns carry the default lot's revision", async () => {
  const { b, project, lot, card } = await lotProject("retry", [["d", "default", 1], ["x", "a", 1], ["y", "a", 2]]);
  const lots = currentLots(b, project, [lot.a]);
  const ops = [{ op: "remove", lot_id: lot.a, ids: [card("x")] }];
  const mutation_id = crypto.randomUUID();
  const defaultRev = lotRev(b, project, "default");
  expect(defaultRev, "non-vacuity: the default lot has a revision of its own").toBeGreaterThan(0);

  const first = await sendLotDelta(b, project, lots, ops, { mutation_id });
  const later = await sendLotDelta(b, project, currentLots(b, project, [lot.a]), [{ op: "remove", lot_id: lot.a, ids: [card("y")] }]);
  const settled = lotRev(b, project, lot.a);
  const retry = await sendLotDelta(b, project, lots, ops, { mutation_id });

  expect([first.status, first.body.replayed, later.status]).toEqual([200, false, 200]);
  expect([retry.status, retry.body.replayed]).toEqual([200, true]);
  // The receipt answers with the revisions of the first attempt, not the current ones.
  expect([retry.body.payload_hash, retry.body.lot_revs]).toEqual([first.body.payload_hash, first.body.lot_revs]);
  expect(retry.body.items?.map((row) => row.id)).toEqual(first.body.items?.map((row) => row.id));
  expect(lotRev(b, project, lot.a)).toBe(settled);
  const db = openBrokerDb(b.dbPath, { readonly: true });
  const receipt = db
    .query("SELECT queue_rev_before, queue_rev_after FROM roadmap_queue_receipts WHERE project_key = ? AND mutation_id = ?")
    .get(project, mutation_id);
  db.close();
  expect(receipt).toEqual({ queue_rev_before: defaultRev, queue_rev_after: defaultRev });
}, 30_000);

test("queue-delta v2: a mutation id receipted for another payload is refused, a v1 receipt included", async () => {
  const { b, project, lot, card } = await lotProject("reuse", [["d", "default", 1], ["e", "default", 2], ["x", "a", 1]]);
  const v1Id = crypto.randomUUID();
  const v2Id = crypto.randomUUID();
  const swap = [{ op: "place", ids: [card("e")], at: "start" }];
  expect((await sendDelta(b, project, await queueRevOf(b, project), swap, { mutation_id: v1Id })).status).toBe(200);
  const lots = currentLots(b, project, [lot.a]);
  expect((await sendLotDelta(b, project, lots, [{ op: "clear", lot_id: lot.a }], { mutation_id: v2Id })).status).toBe(200);
  const after = placesOf(b, project);

  const asV2 = await sendLotDelta(b, project, currentLots(b, project, ["default"]), [{ op: "clear", lot_id: "default" }], { mutation_id: v1Id });
  const otherPayload = await sendLotDelta(b, project, lots, [{ op: "remove", lot_id: lot.a, ids: [card("x")] }], { mutation_id: v2Id });
  const asV1 = await sendDelta(b, project, await queueRevOf(b, project), swap, { mutation_id: v2Id });

  expect([asV2, otherPayload, asV1].map((res) => [res.status, res.body.reason])).toEqual(Array(3).fill([409, "mutation_reused"]));
  expect(placesOf(b, project)).toEqual(after);
  expect(receiptCount(b, project)).toBe(2);
}, 30_000);

test("queue-delta v2: a receipt belongs to its replica and project: the same mutation id elsewhere is a new mutation", async () => {
  const here = await lotProject("scope", [["x", "a", 1], ["y", "a", 2]]);
  const there = await lotProject("scope-other", [["x", "a", 1]]);
  const mutation_id = crypto.randomUUID();
  const remove = (p: typeof here, n: string, replica_id: string) =>
    sendLotDelta(p.b, p.project, currentLots(p.b, p.project, [p.lot.a]), [{ op: "remove", lot_id: p.lot.a, ids: [p.card(n)] }], {
      mutation_id,
      replica_id,
    });

  const sent = [await remove(here, "x", R1), await remove(here, "y", R2), await remove(there, "x", R1)];

  expect(sent.map((res) => [res.status, res.body.replayed, res.body.reason])).toEqual(Array(3).fill([200, false, undefined]));
  expect([receiptCount(here.b, here.project), receiptCount(there.b, there.project)]).toEqual([2, 1]);
  expect([...placesOf(here.b, here.project), ...placesOf(there.b, there.project)].map((place) => place[2])).toEqual([null, null, null]);
}, 30_000);

test("queue-delta v2: one lot id in two projects is judged and written in the envelope's project alone", async () => {
  const b = shared;
  const states = ["open", "closed", "absent"] as const;
  const projects: Record<string, { project: string; cards: string[] }> = {};
  for (const state of states) {
    const project = queueProject(`v2-twin-${state}`);
    const cards = [`qd2-twin-${state}-1`, `qd2-twin-${state}-2`];
    if (state !== "absent") {
      lotSql(
        b,
        "INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at, color) VALUES (?, 'twin-lot', 'lot', 'deck', '2026-01-01T00:00:00.000Z', ?, NULL)",
        project, state === "closed" ? "2026-01-01T00:00:00.000Z" : null
      );
    }
    await seedQueue(b, project, cards.map((id) => [id, null] as [string, null]));
    cards.forEach((id, i) => lotSql(b, "UPDATE roadmap_items SET lot_id = 'twin-lot', queue = ? WHERE id = ?", i + 1, id));
    projects[state] = { project, cards };
  }
  const open = projects.open!;
  const untouched = () => [placesOf(b, projects.closed!.project), placesOf(b, projects.absent!.project)];
  const others = untouched();
  const swap = (state: string) => {
    const { project, cards } = projects[state]!;
    return sendLotDelta(b, project, currentLots(b, project, ["twin-lot"]), [
      { op: "place", lot_id: "twin-lot", ids: [cards[1]], at: "start" },
    ]);
  };

  const answers = [await swap("open"), await swap("closed"), await swap("absent")];

  expect(answers.map((res) => [res.status, res.body.reason])).toEqual([
    [200, undefined],
    [409, "lot_closed"],
    [404, undefined],
  ]);
  expect(answers[0]!.body.items?.map((row) => row.id).sort()).toEqual(open.cards);
  expect(placesOf(b, open.project)).toEqual([
    [open.cards[0]!, "twin-lot", 2],
    [open.cards[1]!, "twin-lot", 1],
  ]);
  expect(untouched()).toEqual(others);
}, 30_000);

test("queue-delta v2: a done or archived card changes lot and drops its rank", async () => {
  const { b, project, lot, card } = await lotProject("finished", [["done", "a", null], ["archived", "a", null]]);
  for (const status of ["done", "archived"]) {
    lotSql(b, "UPDATE roadmap_items SET status = ?, queue = 4 WHERE id = ?", status, card(status));
    const moved = await sendLotDelta(b, project, currentLots(b, project, [lot.a, lot.b]), [
      { op: "move_members", ids: [card(status)], from: lot.a, to: lot.b },
    ]);
    expect([status, moved.status]).toEqual([status, 200]);
  }
  expect(placesOf(b, project)).toEqual([
    [card("archived"), lot.b, null],
    [card("done"), lot.b, null],
  ]);
}, 30_000);

test("queue-delta v2: an unknown lot is a 404 and a closed one takes no card and no rank, though cards may leave it", async () => {
  const { b, project, lot, card } = await lotProject("closed", [["x", "a", 1], ["old", null, null]]);
  lotSql(b, "UPDATE roadmap_items SET lot_id = ? WHERE id = ?", lot.closed, card("old"));
  const before = placesOf(b, project);
  const send = (ids: string[], ops: unknown) => sendLotDelta(b, project, currentLots(b, project, ids), ops);

  const unknown = await send([lot.a, "no-such-lot"], [{ op: "move_members", ids: [card("x")], from: lot.a, to: "no-such-lot" }]);
  const unknownQueue = await send(["no-such-lot"], [{ op: "clear", lot_id: "no-such-lot" }]);
  const into = await send([lot.a, lot.closed], [{ op: "move_members", ids: [card("x")], from: lot.a, to: lot.closed }]);
  const ranked = await send([lot.closed], [{ op: "place", lot_id: lot.closed, ids: [card("old")], at: "end" }]);

  expect([unknown.status, unknown.body.lot_id, unknownQueue.status]).toEqual([404, "no-such-lot", 404]);
  expect([into, ranked].map((res) => [res.status, res.body.reason, res.body.lot_id])).toEqual(
    Array(2).fill([409, "lot_closed", lot.closed])
  );
  expect(placesOf(b, project)).toEqual(before);
  const out = await send([lot.closed], [{ op: "move_members", ids: [card("old")], from: lot.closed, to: null }]);
  expect(out.status, JSON.stringify(out.body)).toBe(200);
  expect(placesOf(b, project)).toContainEqual([card("old"), null, null]);
}, 30_000);

test("queue-delta v2: card rules hold inside a named lot, and a refusal writes and receipts nothing", async () => {
  const { b, project, lot, card } = await lotProject("rules", [
    ["x", "a", 1], ["dir", "a", 2], ["done", "a", null], ["off", "a", null], ["idle", "a", null], ["far", "b", 1],
  ]);
  lotSql(b, "UPDATE roadmap_items SET kind = 'directive', directive = 'clear' WHERE id = ?", card("dir"));
  lotSql(b, "UPDATE roadmap_items SET status = 'done' WHERE id = ?", card("done"));
  lotSql(b, "UPDATE roadmap_items SET inactive = 1 WHERE id = ?", card("off"));
  const before = placesOf(b, project);
  const send = (ops: unknown, ids = [lot.a]) => sendLotDelta(b, project, currentLots(b, project, ids), ops);
  const place = (n: string) => [{ op: "place", lot_id: lot.a, ids: [card(n)], at: "end" }];

  const joined = await send([{ op: "join", lot_id: lot.a, ids: [card("x")], anchor: card("dir") }]);
  const finished = await send(place("done"));
  const inactive = await send(place("off"));
  const stranger = await send(place("nobody"));
  const foreign = await send(place("far"));
  const wrongSource = await send([{ op: "move_members", ids: [card("far")], from: lot.a, to: null }]);
  const unqueued = await send([{ op: "place", lot_id: lot.a, ids: [card("x")], before: card("idle") }]);

  expect(
    [joined, finished, inactive, stranger, foreign, wrongSource, unqueued].map((res) => [res.status, res.body.item_id])
  ).toEqual([
    [400, card("dir")],
    [400, card("done")],
    [403, card("off")],
    [404, card("nobody")],
    [409, card("far")],
    [409, card("far")],
    [400, card("idle")],
  ]);
  expect([foreign.body.reason, unqueued.body.op_index]).toEqual(["lot_mismatch", 0]);
  expect(placesOf(b, project)).toEqual(before);
  expect(receiptCount(b, project)).toBe(0);

  // A wave already mixed stays editable elsewhere, and a done card's leftover rank is outside the queue.
  lotSql(b, "UPDATE roadmap_items SET kind = 'directive', directive = 'clear', lot_id = ?, queue = 1 WHERE id = ?", lot.b, card("idle"));
  lotSql(b, "UPDATE roadmap_items SET lot_id = ?, queue = 9 WHERE id = ?", lot.b, card("done"));
  lotSql(b, "UPDATE roadmap_items SET lot_id = ?, queue = 2 WHERE id = ?", lot.b, card("x"));
  const elsewhere = await send([{ op: "remove", lot_id: lot.b, ids: [card("x")] }], [lot.b]);
  expect(elsewhere.status, JSON.stringify(elsewhere.body)).toBe(200);
  expect(elsewhere.body.items?.map((row) => row.id)).toEqual([card("x")]);
  expect(placesOf(b, project)).toContainEqual([card("done"), lot.b, 9]);
}, 30_000);

test("queue-delta v2: no directive enters or is queued in a named lot, and one stored there can still leave it", async () => {
  const { b, project, lot, card } = await lotProject("directive", [
    ["x", "a", 1], ["stuck", "a", 2], ["idle", "a", null],
    ["free", "default", 1], ["dir", "default", 2], ["loose", null, null],
  ]);
  for (const n of ["stuck", "idle", "dir", "loose"]) {
    lotSql(b, "UPDATE roadmap_items SET kind = 'directive', directive = 'clear' WHERE id = ?", card(n));
  }
  const before = placesOf(b, project);
  const revs = () => ["default", lot.a, lot.b].map((id) => lotRev(b, project, id));
  const revsBefore = revs();
  const send = (ids: string[], ops: unknown, over: Record<string, unknown> = {}) =>
    sendLotDelta(b, project, currentLots(b, project, ids), ops, over);
  const move = (n: string, from: string | null, to: string | null) => ({ op: "move_members", ids: [card(n)], from, to });

  const batch = await send(["default", lot.a], [move("free", "default", lot.a), move("dir", "default", lot.a)]);
  const alone = await send(["default", lot.b], [move("dir", "default", lot.b)]);
  const fromNoLot = await send([lot.b], [move("loose", null, lot.b)]);
  const across = await send([lot.a, lot.b], [move("stuck", lot.a, lot.b)]);
  const queued = await send([lot.a], [{ op: "place", lot_id: lot.a, ids: [card("idle")], at: "end" }]);
  const reranked = await send([lot.a], [{ op: "place", lot_id: lot.a, ids: [card("stuck")], at: "start" }]);
  const joined = await send([lot.a], [{ op: "join", lot_id: lot.a, ids: [card("idle")], anchor: card("x") }]);

  expect(
    [batch, alone, fromNoLot, across, queued, reranked, joined].map((res) => [
      res.status, res.body.code, res.body.item_id, res.body.op_index,
    ])
  ).toEqual(
    [["dir", 1], ["dir", 0], ["loose", 0], ["stuck", 0], ["idle", 0], ["stuck", 0], ["idle", 0]].map(
      ([n, index]) => [400, "lot_directive", card(n as string), index]
    )
  );
  expect(placesOf(b, project)).toEqual(before);
  expect(revs()).toEqual(revsBefore);
  expect(receiptCount(b, project)).toBe(0);

  const legitimate = [{ op: "place", lot_id: lot.a, ids: [card("x")], after: card("stuck") }];
  const writtenOn = currentLots(b, project, [lot.a]);
  const mutation_id = crypto.randomUUID();
  const anchored = await sendLotDelta(b, project, writtenOn, legitimate, { mutation_id });
  expect(anchored.status, JSON.stringify(anchored.body)).toBe(200);
  lotSql(b, "UPDATE roadmap_items SET kind = 'directive', directive = 'clear' WHERE id = ?", card("x"));
  const replayed = await sendLotDelta(b, project, writtenOn, legitimate, { mutation_id });
  expect([replayed.status, replayed.body.replayed]).toEqual([200, true]);

  const cleared = await send([lot.a], [{ op: "clear", lot_id: lot.a }]);
  lotSql(b, "UPDATE roadmap_items SET queue = 1 WHERE id = ?", card("stuck"));
  const removed = await send([lot.a], [{ op: "remove", lot_id: lot.a, ids: [card("stuck")] }]);
  const toDefault = await send(["default", lot.a], [move("stuck", lot.a, "default")]);
  const toNoLot = await send([lot.a], [move("idle", lot.a, null)]);
  expect([cleared, removed, toDefault, toNoLot].map((res) => [res.status, res.body.code])).toEqual(
    Array(4).fill([200, undefined])
  );
  expect(placesOf(b, project)).toContainEqual([card("stuck"), "default", null]);
  expect(placesOf(b, project)).toContainEqual([card("idle"), null, null]);
}, 30_000);

test("queue-delta v2: a card another relay holds is neither moved nor unqueued, one that only takes a new number is", async () => {
  const { b, project, lot, card } = await lotProject("lock", [["x", "a", 1], ["held", null, null], ["idle", null, null]]);
  // A relay takes a card only outside a named lot; the card joins the lot with its lock.
  for (const [name, rank] of [["held", 2], ["idle", null]] as const) {
    const claim = await post(`${b.url}/roadmap/sync/lock`, {
      replica_id: R2,
      id: card(name),
      action: "claim",
      owner: { peer_id: `agent-v2-lock-${name}`, group_id: null },
    });
    expect(claim.status).toBe(200);
    lotSql(b, "UPDATE roadmap_items SET lot_id = ?, queue = ? WHERE id = ?", lot.a, rank, card(name));
  }
  const before = placesOf(b, project);
  const send = (ops: unknown, ids = [lot.a]) => sendLotDelta(b, project, currentLots(b, project, ids), ops);

  const unqueued = await send([{ op: "clear", lot_id: lot.a }]);
  const placed = await send([{ op: "place", lot_id: lot.a, ids: [card("held")], at: "start" }]);
  const transferred = await send([{ op: "move_members", ids: [card("idle")], from: lot.a, to: lot.b }], [lot.a, lot.b]);

  expect([unqueued, placed, transferred].map((res) => [res.status, res.body.reason, res.body.item_id])).toEqual([
    [409, "locked_upstream", card("held")],
    [409, "locked_upstream", card("held")],
    [409, "locked_upstream", card("idle")],
  ]);
  expect(placesOf(b, project)).toEqual(before);
  const renumbered = await send([{ op: "remove", lot_id: lot.a, ids: [card("x")] }]);
  expect(renumbered.status, JSON.stringify(renumbered.body)).toBe(200);
  expect(placesOf(b, project)).toContainEqual([card("held"), lot.a, 1]);
}, 30_000);

test("queue-delta v2: a malformed envelope is refused before anything is read", async () => {
  const { b, project, lot, card } = await lotProject("shape", [["x", "a", 1]]);
  const lots = currentLots(b, project, [lot.a]);
  const ops = [{ op: "remove", lot_id: lot.a, ids: [card("x")] }];
  const before = placesOf(b, project);

  const refused = [
    await sendLotDelta(b, project, lots, ops, { version: 3 }),
    await sendLotDelta(b, project, lots, ops, { expected_queue_rev: 0 }),
    await sendLotDelta(b, project, [], ops),
    await sendLotDelta(b, project, lots, [{ op: "remove", lot_id: lot.a, ids: ["bad id"] }]),
  ];

  expect(refused.map((res) => res.status)).toEqual([400, 400, 400, 400]);
  expect(refused[0]!.body.error).toContain("version");
  expect(refused[1]!.body.error).toContain("expected_queue_rev");
  expect(refused[3]!.body.item_id).toBe("bad id");
  expect(placesOf(b, project)).toEqual(before);
}, 30_000);

test("queue-delta v2: every refusal is logged with its status and reason", async () => {
  const { b, project, lot, card } = await lotProject("trace", [["x", "a", 1]]);
  const log = () => Bun.file(join(b.tmpDir, "logs", "broker.log")).text();
  const start = (await log()).length;
  const ops = [{ op: "remove", lot_id: lot.a, ids: [card("x")] }];
  const lots = currentLots(b, project, [lot.a]);

  await sendLotDelta(b, project, lots, ops, { version: 3 });
  await sendLotDelta(b, project, [{ lot_id: lot.a, expected_queue_rev: 99 }], ops);
  await sendLotDelta(b, project, currentLots(b, project, ["no-such-lot"]), [{ op: "clear", lot_id: "no-such-lot" }]);

  const traces = (await log()).slice(start).split("\n").filter((line) => line.includes("v2 queue delta refused"));
  expect(traces).toHaveLength(3);
  expect(traces[0]).toContain("version");
  expect(traces[1]).toContain("queue_rev");
  expect(traces[2]).toContain("no-such-lot");
}, 30_000);

test("queue-delta v2: a card with an open send keeps its lot, and still takes a new rank in it", async () => {
  const { b, project, lot, card } = await lotProject("sent", [["x", "a", 1], ["y", "a", 2], ["free", "default", 1]]);
  for (const [name, lotId] of [["x", lot.a], ["free", "default"]] as const) {
    lotSql(
      b,
      `INSERT INTO roadmap_lot_dispatched
         (project_key, lot_id, epoch, card_id, operator_id, operation_id, mode, target_peer_id, sent_at)
       VALUES (?, ?, 1, ?, 'operator', ?, 'wave', 'lead', '2026-01-01T00:00:00.000Z')`,
      project, lotId, card(name), `op-${name}`
    );
  }
  const before = placesOf(b, project);
  const send = (ids: string[], ops: unknown) => sendLotDelta(b, project, currentLots(b, project, ids), ops);

  const named = await send([lot.a, lot.b], [{ op: "move_members", ids: [card("x")], from: lot.a, to: lot.b }]);
  const plain = await send(["default", lot.b], [{ op: "move_members", ids: [card("free")], from: "default", to: lot.b }]);

  expect([named, plain].map((res) => [res.status, res.body.reason, res.body.item_id])).toEqual([
    [409, "locked_upstream", card("x")],
    [409, "locked_upstream", card("free")],
  ]);
  expect(placesOf(b, project)).toEqual(before);
  const reranked = await send([lot.a], [{ op: "place", lot_id: lot.a, ids: [card("y")], at: "start" }]);
  expect(reranked.status, JSON.stringify(reranked.body)).toBe(200);
  expect(placesOf(b, project)).toContainEqual([card("x"), lot.a, 2]);
}, 30_000);

// ----- a lot under execution on the upstream, where a replica proves no holder -----

function holdLot(b: TestBroker, project: string, lotId: string): void {
  seedLotExecution(b, { projectKey: project, lotId }, {
    run: { group: "upstream-holder-group", run: crypto.randomUUID() },
    controller: { instance_token: crypto.randomUUID(), peer_id: "upstream-holder" },
  });
}

test("queue-delta v2: a lot under execution takes no rank and neither gains nor loses a card", async () => {
  const { b, project, lot, card } = await lotProject("executed", [
    ["a1", "a", 1], ["a2", "a", 2], ["b1", "b", 1], ["b2", "b", 2],
  ]);
  const earlier = crypto.randomUUID();
  const reorder = [{ op: "place", lot_id: lot.a, ids: [card("a2")], at: "start" }];
  const writtenBefore = currentLots(b, project, [lot.a]);
  expect((await sendLotDelta(b, project, writtenBefore, reorder, { mutation_id: earlier })).status).toBe(200);
  holdLot(b, project, lot.a);
  const before = placesOf(b, project);
  const send = (ids: string[], ops: unknown) => sendLotDelta(b, project, currentLots(b, project, ids), ops);

  const ranked = await send([lot.a], [{ op: "place", lot_id: lot.a, ids: [card("a1")], at: "start" }]);
  const cleared = await send([lot.a], [{ op: "clear", lot_id: lot.a }]);
  const out = await send([lot.a, lot.b], [{ op: "move_members", ids: [card("a1")], from: lot.a, to: lot.b }]);
  const into = await send([lot.a, lot.b], [{ op: "move_members", ids: [card("b1")], from: lot.b, to: lot.a }]);

  expect([ranked, cleared, out, into].map((res) => [res.status, res.body.reason])).toEqual(
    Array(4).fill([409, "locked_upstream"])
  );
  expect([out.body.item_id, into.body.item_id]).toEqual([card("a1"), card("b1")]);
  expect(placesOf(b, project)).toEqual(before);
  const elsewhere = await send([lot.b], [{ op: "place", lot_id: lot.b, ids: [card("b2")], at: "start" }]);
  expect(elsewhere.status, JSON.stringify(elsewhere.body)).toBe(200);
  const replayed = await sendLotDelta(b, project, writtenBefore, reorder, { mutation_id: earlier });
  expect([replayed.status, replayed.body.replayed]).toEqual([200, true]);
}, 30_000);

test("push: a card of a lot under execution takes text from a replica, and no change of work", async () => {
  const b = shared;
  const project = queueProject("executed-push");
  const [held, prepared] = ["ex-push-held", "ex-push-prepared"];
  await seedQueue(b, project, [[held, null], [prepared, null]]);
  lotSql(b, "UPDATE roadmap_items SET lot_id = 'ex-held' WHERE id = ?", held);
  lotSql(b, "UPDATE roadmap_items SET lot_id = 'ex-prepared' WHERE id = ?", prepared);
  holdLot(b, project, "ex-held");
  const push = (id: string, fields: Partial<RoadmapSyncPushItem>) => {
    const db = openBrokerDb(b.dbPath, { readonly: true });
    const { content_rev } = db.query("SELECT content_rev FROM roadmap_items WHERE id = ?").get(id) as { content_rev: number };
    db.close();
    return post<Partial<RoadmapSyncPushConflict>>(`${b.url}/roadmap/sync/push`, {
      replica_id: R1,
      item: pushItem({ id, project_key: project, ...fields }),
      expected_content_rev: content_rev,
    });
  };

  for (const fields of [
    { status: "done" },
    { status: "in_progress" },
    { kind: "bug" },
    { inactive: true },
    { deleted_at: "2026-01-02T00:00:00.000Z" },
  ] as const) {
    const refused = await push(held, fields);
    expect([fields, refused.status, refused.body.reason]).toEqual([fields, 409, "locked_upstream"]);
  }
  expect((await push(held, { title: "edited while held" })).status).toBe(200);
  expect(placeIn(b, held)).toMatchObject({ title: "edited while held", lot_id: "ex-held" });

  const stored: Partial<RoadmapSyncPushItem> = { kind: "directive", directive: "clear", target_peer_ids: ["peer-a"] };
  lotSql(
    b,
    "UPDATE roadmap_items SET kind = 'directive', directive = 'clear', target_peer_ids = '[\"peer-a\"]' WHERE id = ?",
    held
  );
  const changes: Partial<RoadmapSyncPushItem>[] = [
    { directive: "compact" },
    { target_peer_ids: ["peer-b"] },
    { depends_on: [prepared] },
  ];
  for (const change of changes) {
    const refused = await push(held, { ...stored, title: "edited while held", ...change });
    expect([change, refused.status, refused.body.reason]).toEqual([change, 409, "locked_upstream"]);
  }
  expect((await push(held, { ...stored, title: "directive retitled" })).status).toBe(200);

  const taken = await push(prepared, { status: "in_progress" });
  expect([taken.status, taken.body.reason]).toEqual([409, "locked_upstream"]);
  expect((await push(prepared, { status: "done" })).status).toBe(200);
}, 30_000);

test("push: a card of a named lot never becomes a directive, and one already stored as a directive keeps flowing", async () => {
  const b = shared;
  const project = queueProject("directive-push");
  const [member, held, stored, loose, ranked] = ["dp-member", "dp-held", "dp-stored", "dp-loose", "dp-default"];
  await seedQueue(b, project, [[member, null], [held, null], [stored, null], [loose, null], [ranked, 1]]);
  lotSql(b, "UPDATE roadmap_items SET lot_id = 'dp-lot' WHERE id = ?", member);
  lotSql(b, "UPDATE roadmap_items SET lot_id = 'dp-held-lot' WHERE id = ?", held);
  lotSql(b, "UPDATE roadmap_items SET lot_id = 'dp-lot', kind = 'directive', directive = 'clear' WHERE id = ?", stored);
  holdLot(b, project, "dp-held-lot");
  const rowOf = (id: string) => {
    const db = openBrokerDb(b.dbPath, { readonly: true });
    try {
      return db.query("SELECT * FROM roadmap_items WHERE id = ?").get(id) as { content_rev: number };
    } finally {
      db.close();
    }
  };
  const directive: Partial<RoadmapSyncPushItem> = { kind: "directive", directive: "clear" };
  const push = (id: string, fields: Partial<RoadmapSyncPushItem>, behind = 0) =>
    post<Partial<RoadmapSyncPushConflict> & { error?: string; code?: string }>(`${b.url}/roadmap/sync/push`, {
      replica_id: R1,
      item: pushItem({ id, project_key: project, ...fields }),
      expected_content_rev: rowOf(id).content_rev - behind,
    });

  for (const id of [member, held]) {
    const before = rowOf(id);
    const refused = await push(id, { ...directive, title: "turned into a directive" });
    expect([id, refused.status, refused.body.code]).toEqual([id, 400, "lot_directive"]);
    expect(refused.body.error).toContain(id);
    expect(rowOf(id)).toEqual(before);
  }
  const stale = await push(member, directive, 1);
  expect([stale.status, stale.body.reason]).toEqual([409, "content"]);

  expect((await push(stored, { ...directive, title: "stored directive retitled" })).status).toBe(200);
  expect(placeIn(b, stored)).toMatchObject({ title: "stored directive retitled", lot_id: "dp-lot" });
  expect((await push(loose, directive)).status).toBe(200);
  expect((await push(ranked, { ...directive, queue: 1 })).status).toBe(200);
}, 30_000);

// --- The structure a replica decided a card's work over, judged by a flagged principal ---

const LOT_CREATED_AT = "2026-01-01T00:00:00.000Z";

/** A named lot of three cards on the flagged upstream: a then b ranked, c an unranked member. */
async function coordinationLot(name: string) {
  const b = offline;
  const project = queueProject(`coord-${name}`);
  const lot = `coord-${name}-lot`;
  const [a, second, c] = [`coord-${name}-a`, `coord-${name}-b`, `coord-${name}-c`];
  await seedQueue(b, project, [[a, null], [second, null], [c, null]]);
  lotSql(
    b,
    "INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at) VALUES (?, ?, 'lot', 'deck', ?, NULL)",
    project,
    lot,
    LOT_CREATED_AT
  );
  for (const [id, rank] of [[a, 1], [second, 2], [c, null]] as const) {
    lotSql(b, "UPDATE roadmap_items SET lot_id = ?, queue = ? WHERE id = ?", lot, rank, id);
  }
  const base = (over: { lot_id?: string; closed_at?: string | null; members?: string[]; waves?: string[][] } = {}) => ({
    lot_id: over.lot_id ?? lot,
    base: {
      kind: "known",
      upstream_rev: 1,
      snapshot: {
        name: "lot",
        color: null,
        closed_at: over.closed_at ?? null,
        created_by: "deck",
        created_at: LOT_CREATED_AT,
        members: over.members ?? [a, second, c],
        waves: over.waves ?? [[a], [second]],
        execution_refs: [],
      },
    },
  });
  const push = (id: string, fields: Partial<RoadmapSyncPushItem>, lotBase?: unknown) => {
    const db = openBrokerDb(b.dbPath, { readonly: true });
    const { content_rev } = db.query("SELECT content_rev FROM roadmap_items WHERE id = ?").get(id) as { content_rev: number };
    db.close();
    return post<Partial<RoadmapSyncPushConflict> & Partial<RoadmapSyncPushResponse> & { error?: string }>(
      `${b.url}/roadmap/sync/push`,
      {
        replica_id: R1,
        item: pushItem({ id, project_key: project, ...fields }),
        expected_content_rev: content_rev,
        ...(lotBase === undefined ? {} : { lot_base: lotBase }),
      }
    );
  };
  const statusOf = (id: string) => {
    const db = openBrokerDb(b.dbPath, { readonly: true });
    try {
      return (db.query("SELECT status FROM roadmap_items WHERE id = ?").get(id) as { status: string }).status;
    } finally {
      db.close();
    }
  };
  return { b, project, lot, cards: { a, b: second, c }, base, push, statusOf };
}

test("push: a change of work over a lot structure that no longer holds is a card conflict, and writes nothing", async () => {
  const reordered = await coordinationLot("reordered");
  lotSql(reordered.b, "UPDATE roadmap_items SET queue = 3 WHERE id = ?", reordered.cards.a);
  const closed = await coordinationLot("closed");
  lotSql(closed.b, "UPDATE roadmap_lots SET closed_at = ? WHERE id = ?", "2026-02-01T00:00:00.000Z", closed.lot);
  const moved = await coordinationLot("moved");
  const joined = await coordinationLot("joined");
  const stray = "coord-joined-stray";
  await seedQueue(joined.b, joined.project, [[stray, null]]);
  lotSql(joined.b, "UPDATE roadmap_items SET lot_id = ? WHERE id = ?", joined.lot, stray);

  const cases: [string, Awaited<ReturnType<typeof coordinationLot>>, unknown][] = [
    ["waves reordered", reordered, reordered.base()],
    ["lot closed", closed, closed.base()],
    ["card of another lot", moved, moved.base({ lot_id: "coord-moved-elsewhere" })],
    ["a member joined", joined, joined.base()],
  ];
  for (const [name, world, lotBase] of cases) {
    const refused = await world.push(world.cards.a, { status: "done" }, lotBase);
    expect([name, refused.status, refused.body.reason, refused.body.item?.id]).toEqual([name, 409, "coordination", world.cards.a]);
    expect([name, world.statusOf(world.cards.a)]).toEqual([name, "planned"]);
  }
}, 30_000);

test("push: a change of work over a lot structure that holds is taken whatever moved besides, and answers the lot after the write", async () => {
  const world = await coordinationLot("holds");
  lotSql(world.b, "UPDATE roadmap_lots SET name = 'renamed', color = 3 WHERE id = ?", world.lot);
  lotSql(
    world.b,
    `INSERT INTO roadmap_lot_executions (project_key, lot_id, epoch, state, operator_id, group_id, run_ref,
       controller_ref, controller_peer_id, started_at, execution_ref)
     VALUES (?, ?, 1, 'closed', 'operator', 'group', 'run', 'controller', 'lead', datetime('now'), ?)`,
    world.project,
    world.lot,
    `run-${crypto.randomUUID()}`
  );

  const taken = await world.push(world.cards.a, { status: "done" }, world.base());
  expect([taken.status, taken.body.item?.status], JSON.stringify(taken.body)).toEqual([200, "done"]);
  const after = taken.body.lot_base as { lot_id: string; base: { kind: string; snapshot: { members: string[]; waves: string[][] } } };
  expect([after.lot_id, after.base.kind, after.base.snapshot.waves]).toEqual([world.lot, "known", [[world.cards.b]]]);
}, 30_000);

test("push: text alone needs no lot structure, a change of work without one is refused by a flagged principal, and a malformed one by any", async () => {
  const world = await coordinationLot("writers");
  const stale = world.base({ waves: [[world.cards.b], [world.cards.a]] });

  expect((await world.push(world.cards.a, { title: "retitled" }, stale)).status).toBe(200);
  expect((await world.push(world.cards.a, { title: "retitled again" })).status).toBe(200);
  const old = await world.push(world.cards.a, { status: "done" });
  expect([old.status, old.body.reason]).toEqual([409, "coordination"]);
  const malformed = await world.push(world.cards.a, { status: "done" }, { lot_id: world.lot, base: { kind: "known" } });
  expect(malformed.status, JSON.stringify(malformed.body)).toBe(400);
  expect(world.statusOf(world.cards.a)).toBe("planned");
}, 30_000);

test("push: the lot structure is asked of named lots on a flagged principal alone, bounded, and read on every broker", async () => {
  const world = await coordinationLot("gates");
  const created = world.base();
  const oversized = {
    ...created,
    base: {
      ...created.base,
      snapshot: {
        ...created.base.snapshot,
        members: Array.from({ length: QUEUE_DELTA_MAX_IDS + 1 }, (_, n) => `coord-gates-m${n}`),
        waves: [],
      },
    },
  };
  const tooLarge = await world.push(world.cards.a, { status: "done" }, oversized);
  expect([tooLarge.status, tooLarge.body.error ?? ""], "a base past the bound of the v3 door").toEqual([400, expect.stringContaining(String(QUEUE_DELTA_MAX_IDS))]);
  const unknown = await world.push(world.cards.a, { status: "done" }, { lot_id: world.lot, base: { kind: "new" } });
  expect([unknown.status, unknown.body.reason, world.statusOf(world.cards.a)]).toEqual([409, "coordination", "planned"]);

  const loose = "coord-gates-default";
  await seedQueue(world.b, world.project, [[loose, 1]]);
  expect((await world.push(loose, { status: "done" })).status, "a card of the default queue").toBe(200);

  const plain = shared;
  const project = queueProject("coord-unflagged");
  const member = "coord-unflagged-member";
  await seedQueue(plain, project, [[member, null]]);
  lotSql(plain, "UPDATE roadmap_items SET lot_id = 'coord-unflagged-lot' WHERE id = ?", member);
  const pushPlain = (lotBase?: unknown) => {
    const db = openBrokerDb(plain.dbPath, { readonly: true });
    const { content_rev } = db.query("SELECT content_rev FROM roadmap_items WHERE id = ?").get(member) as { content_rev: number };
    db.close();
    return post<{ error?: string }>(`${plain.url}/roadmap/sync/push`, {
      replica_id: R1,
      item: pushItem({ id: member, project_key: project, status: "done" }),
      expected_content_rev: content_rev,
      ...(lotBase === undefined ? {} : { lot_base: lotBase }),
    });
  };
  const malformedPlain = await pushPlain({ lot_id: "coord-unflagged-lot", base: { kind: "known" } });
  expect(malformedPlain.status, "an unflagged broker still reads the field").toBe(400);
  expect((await pushPlain()).status, "an unflagged principal asks no structure").toBe(200);
}, 30_000);

test("lock relay: no replica takes a card of a named lot or re-asserts on a held one, and still gives its lock back", async () => {
  const b = shared;
  const project = queueProject("executed-lock");
  const [relayed, free] = ["ex-lock-relayed", "ex-lock-free"];
  await seedQueue(b, project, [[relayed, null], [free, null]]);
  const relay = (id: string, action: "claim" | "release") =>
    post<{ scope?: string; released?: boolean }>(`${b.url}/roadmap/sync/lock`, {
      replica_id: R1,
      id,
      action,
      owner: { peer_id: "agent-executed", group_id: null },
    });
  expect((await relay(relayed, "claim")).status).toBe(200);
  for (const id of [relayed, free]) lotSql(b, "UPDATE roadmap_items SET lot_id = 'ex-lock' WHERE id = ?", id);
  const holder = () => {
    const db = openBrokerDb(b.dbPath, { readonly: true });
    try {
      return db.query("SELECT id, locked FROM roadmap_items WHERE project_key = ? ORDER BY id").all(project);
    } finally {
      db.close();
    }
  };

  const fresh = await relay(free, "claim");
  expect([fresh.status, fresh.body.scope]).toEqual([409, "contested"]);
  expect((await relay(relayed, "claim")).status, "a prepared lot keeps the relay it had").toBe(200);

  holdLot(b, project, "ex-lock");
  const reasserted = await relay(relayed, "claim");
  expect([reasserted.status, reasserted.body.scope]).toEqual([409, "contested"]);
  expect(holder()).toEqual([
    { id: free, locked: 0 },
    { id: relayed, locked: 1 },
  ]);
  const released = await relay(relayed, "release");
  expect([released.status, released.body.released]).toEqual([200, true]);
  expect(holder()).toEqual([
    { id: free, locked: 0 },
    { id: relayed, locked: 0 },
  ]);
  const retaken = await relay(relayed, "claim");
  expect([retaken.status, retaken.body.scope]).toEqual([409, "contested"]);
}, 30_000);

// ----- facts of lots processed offline, behind CLAUDE_PEERS_LOT_OFFLINE -----

const factIdentity = (project: string, id: string) => ({
  fact_id: id,
  origin_broker_id: "replica-broker-one",
  project_key: project,
  lot_id: "fact-lot",
  execution_ref: "fact-run",
  parents: [] as string[],
});

const sendFact = (project: string, id: string, card_id = "fact-card"): LotFact => ({
  ...factIdentity(project, id),
  kind: "send",
  payload: { operator_id: "operator", operation_id: "operation", card_id },
});

const pushFacts = (b: TestBroker, facts: unknown, over: Record<string, unknown> = {}) =>
  post<Partial<RoadmapSyncFactsResponse> & { error?: string; code?: string; fact_index?: number }>(
    `${b.url}/roadmap/sync/push`,
    { replica_id: R1, facts, ...over }
  );

const pullFacts = (b: TestBroker, facts_since?: number) =>
  post<RoadmapSyncPullResponse>(`${b.url}/roadmap/sync/pull`, {
    replica_id: R1,
    since_rev: 0,
    limit: 1,
    lot_offline_protocol: 1,
    ...(facts_since === undefined ? {} : { facts_since }),
  });

function offlineRows<T>(b: TestBroker, statement: string, ...params: (string | number)[]): T[] {
  const db = openBrokerDb(b.dbPath, { readonly: true });
  try {
    return db.query(statement).all(...params) as T[];
  } finally {
    db.close();
  }
}

const factCount = (b: TestBroker, project: string) =>
  offlineRows<{ n: number }>(b, "SELECT COUNT(*) AS n FROM roadmap_lot_facts WHERE project_key = ?", project)[0]!.n;

test("with the offline flag off, health, pull, push and queue-delta v2 answer as before and facts are refused", async () => {
  const project = queueProject("flag-off");
  await seedQueue(shared, project, [["off-card", null]]);
  const health = async (b: TestBroker) => (await (await fetch(`${b.url}/health`)).json()) as Record<string, unknown>;
  const [off, on] = [await health(shared), await health(offline)];
  expect(Object.keys(on).filter((key) => !(key in off))).toEqual(["lot_offline_protocol"]);
  expect([on.lot_offline_protocol, "lot_offline_protocol" in off]).toEqual([1, false]);

  expect((await post(`${shared.url}/roadmap/sync/status`, {})).body).toEqual({ mode: "local" });
  const page = await pullFacts(shared, 0);
  expect(Object.keys(page.body).sort()).toEqual(["items", "lot_protocol", "lot_queue_revs", "next_rev", "queue_revs"].sort());
  expect((await pull(shared, 0, 1)).body).toEqual(page.body);

  const refused = await pushFacts(shared, [sendFact(project, "off-fact")]);
  expect([refused.status, refused.body.code]).toEqual([400, "lot_offline_unsupported"]);
  expect(factCount(shared, project)).toBe(0);
  const misdirected = await pushFacts(shared, [sendFact(project, "off-fact")], { expected_broker_id: "broker-somebody-else" });
  expect([misdirected.status, misdirected.body.code, typeof (misdirected.body as { broker_id?: string }).broker_id]).toEqual([
    409,
    "lot_broker_mismatch",
    "string",
  ]);

  const content = await post<Record<string, unknown>>(`${shared.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: "off-content", project_key: project }),
    expected_content_rev: null,
    facts: [],
  });
  expect([content.status, Object.keys(content.body).sort()]).toEqual([200, ["content_rev", "item", "rev"]]);

  lotSql(
    shared,
    "INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at, color) VALUES (?, 'off-lot', 'lot', 'deck', '2026-01-01T00:00:00.000Z', NULL, 0)",
    project
  );
  const delta = await sendLotDelta(shared, project, currentLots(shared, project, ["off-lot"]), [
    { op: "move_members", ids: ["off-card"], from: null, to: "off-lot" },
  ]);
  expect([delta.status, Object.keys(delta.body).sort()]).toEqual([
    200,
    ["items", "lot_revs", "mutation_id", "payload_hash", "replayed"],
  ]);
}, 30_000);

test("facts are stored once, and a divergent copy opens one conflict that never rewrites the held fact", async () => {
  const project = queueProject("facts-diverge");
  const held = sendFact(project, "diverge-fact");
  const other = sendFact(project, "diverge-fact", "another-card");
  const third: LotFact = { ...sendFact(project, "diverge-fact", "third-card"), lot_id: "fact-lot-two" };
  const stored = () =>
    offlineRows<{ payload: string; fingerprint: string }>(
      offline,
      "SELECT payload, fingerprint FROM roadmap_lot_facts WHERE fact_id = 'diverge-fact'"
    );
  const conflicts = () =>
    offlineRows<{ conflict_id: string; revision: number; lot_ids: string; branches: string; reasons: string }>(
      offline,
      "SELECT conflict_id, revision, lot_ids, branches, reasons FROM roadmap_sync_conflicts WHERE project_key = ?",
      project
    );

  expect((await pushFacts(offline, [held])).body).toEqual({ accepted: ["diverge-fact"], replayed: [], diverged: [] });
  const before = stored();
  expect((await pushFacts(offline, [held])).body).toEqual({ accepted: [], replayed: ["diverge-fact"], diverged: [] });
  expect(conflicts()).toEqual([]);

  const first = await pushFacts(offline, [other]);
  expect(first.body.accepted).toEqual([]);
  expect(first.body.diverged).toEqual([{ fact_id: "diverge-fact", conflict_id: "fact:diverge-fact" }]);
  await pushFacts(offline, [other]);
  expect(conflicts().map((row) => [row.revision, row.reasons])).toEqual([[1, '["fact_provenance"]']]);

  const foreign: LotFact = { ...third, project_key: queueProject("facts-elsewhere"), lot_id: "foreign-lot" };
  await pushFacts(offline, [third]);
  await pushFacts(offline, [foreign]);

  expect(stored()).toEqual(before);
  const [conflict] = conflicts();
  expect([conflicts().length, conflict!.revision, JSON.parse(conflict!.lot_ids)]).toEqual([
    1,
    3,
    ["fact-lot", "fact-lot-two"],
  ]);
  expect((JSON.parse(conflict!.branches) as { fact: LotFact }[]).map((branch) => branch.fact)).toEqual([
    held,
    other,
    third,
    foreign,
  ]);

  expect(
    offlineRows<{ lot_id: string }>(
      offline,
      "SELECT lot_id FROM roadmap_sync_conflict_lots WHERE conflict_id = 'fact:diverge-fact' ORDER BY lot_id"
    ).map((row) => row.lot_id)
  ).toEqual(["fact-lot", "fact-lot-two"]);
  expect(
    offlineRows(
      offline,
      `SELECT branch_count, branch_bytes - length(CAST(branches AS BLOB)) AS drift, execution_refs
         FROM roadmap_sync_conflicts WHERE conflict_id = 'fact:diverge-fact'`
    )
  ).toEqual([{ branch_count: 4, drift: 0, execution_refs: '["fact-run"]' }]);

  const batched =await pushFacts(offline, [sendFact(project, "batch-fact"), sendFact(project, "batch-fact", "again")]);
  expect([batched.body.accepted, batched.body.diverged?.length]).toEqual([["batch-fact"], 1]);
}, 30_000);

test("a facts batch is refused whole on a closed-list, project, lot, identifier or origin fault", async () => {
  const project = queueProject("facts-refused");
  const good = sendFact(project, "refused-good");
  const [{ value: ownId } = { value: "" }] = offlineRows<{ value: string }>(
    offline,
    "SELECT value FROM roadmap_sync_meta WHERE key = 'broker_id'"
  );
  const bad = sendFact(project, "refused-bad");
  const faults: Array<[string, unknown, string]> = [
    ["a run reference", { ...bad, payload: { ...bad.payload, run_ref: "dummy" } }, "lot_fact_invalid"],
    ["a mixed-case project", { ...bad, project_key: "github.com/VOCSAP/facts" }, "lot_fact_invalid"],
    ["the default lot", { ...bad, lot_id: "default" }, "lot_fact_invalid"],
    ["a malformed parent", { ...bad, parents: ["no spaces allowed"] }, "lot_fact_invalid"],
    ["a fact that is no object", null, "lot_fact_invalid"],
    ["this broker's own origin", { ...bad, origin_broker_id: ownId }, "lot_fact_origin"],
    ["this broker's origin in another case", { ...bad, origin_broker_id: ownId.toUpperCase() }, "lot_fact_origin"],
  ];

  for (const [fault, fact, code] of faults) {
    const res = await pushFacts(offline, [good, fact]);
    expect([fault, res.status, res.body.code, res.body.fact_index]).toEqual([fault, 400, code, 1]);
  }
  const shapes = [
    await pushFacts(offline, []),
    await pushFacts(offline, Array.from({ length: 501 }, () => good)),
    await pushFacts(offline, [good], { item: pushItem({ id: "refused-item", project_key: project }) }),
  ];
  expect(shapes.map((res) => [res.status, res.body.code])).toEqual(Array(3).fill([400, "lot_fact_invalid"]));
  expect((await pushFacts(offline, [good], { replica_id: "x" })).status).toBe(400);
  for (const [b, status] of [[openUpstream, 403], [noRole, 403], [deadReplica, 403]] as const) {
    expect((await pushFacts(b, [good])).status).toBe(status);
  }
  expect(factCount(offline, project)).toBe(0);
}, 30_000);

test("facts are bounded by their size in UTF-8 bytes, not in characters", async () => {
  const project = queueProject("facts-size");
  const sized = (id: string, operator_id: string): LotFact => ({
    ...factIdentity(project, id),
    kind: "send",
    payload: { operator_id, operation_id: "operation", card_id: "fact-card" },
  });
  const bytes = (fact: LotFact) => Buffer.byteLength(canonicalLotFact(fact), "utf8");
  const atLimit = sized("size-ascii", "a".repeat(65_536 - bytes(sized("size-ascii", ""))));
  const over = sized("size-utf8", "界".repeat(30_000));
  expect([bytes(atLimit), bytes(over) > 65_536, canonicalLotFact(over).length < 65_536]).toEqual([65_536, true, true]);

  const refused = await pushFacts(offline, [over]);
  expect([refused.status, refused.body.code, refused.body.error]).toEqual([
    400,
    "lot_fact_invalid",
    "the fact is too large",
  ]);
  expect(factCount(offline, project)).toBe(0);
  expect((await pushFacts(offline, [atLimit])).body.accepted).toEqual(["size-ascii"]);
}, 30_000);

test("a fact is bounded by the JSON it would be stored as, duplicated ids included", async () => {
  const project = queueProject("facts-raw-size");
  // A list may hold LOT_FRONTIER_MAX ids: the repeats alone carry the text past the bound its canonical form stays under.
  const padded: LotFact = {
    ...sendFact(project, "size-raw", "c".repeat(55_000)),
    parents: Array<string>(LOT_FRONTIER_MAX).fill("p".repeat(63)),
  };
  expect([Buffer.byteLength(JSON.stringify(padded)) > 65_536, Buffer.byteLength(canonicalLotFact(padded)) < 65_536]).toEqual([
    true,
    true,
  ]);

  const refused = await pushFacts(offline, [sendFact(project, "size-raw-good"), padded]);

  expect([refused.status, refused.body.code, refused.body.error, refused.body.fact_index]).toEqual([
    400,
    "lot_fact_invalid",
    "the fact is too large",
    1,
  ]);
  expect(factCount(offline, project)).toBe(0);
}, 30_000);

const factConflict = (id: string) =>
  offlineRows<{ revision: number; branches: string; created_seq: number; merged_into: string | null }>(
    offline,
    "SELECT revision, branches, created_seq, merged_into FROM roadmap_sync_conflicts WHERE conflict_id = ?",
    `fact:${id}`
  )[0]!;

const branchCount = (id: string) => (JSON.parse(factConflict(id).branches) as unknown[]).length;

test("a fact conflict at its branch bound refuses the whole batch and still takes a replay", async () => {
  const project = queueProject("facts-bound-count");
  const copy = (n: number) => sendFact(project, "bound-count", `copy-${n}`);
  await pushFacts(offline, [copy(0)]);
  const filled = await pushFacts(offline, Array.from({ length: 15 }, (_, i) => copy(i + 1)));
  expect([filled.status, filled.body.diverged?.length, branchCount("bound-count")]).toEqual([200, 15, 16]);

  expect((await pushFacts(offline, [copy(3)])).body.diverged?.length).toBe(1);
  const refused = await pushFacts(offline, [sendFact(project, "bound-count-fresh"), copy(16)]);

  expect([refused.status, refused.body.code, refused.body.fact_index]).toEqual([409, "lot_conflict_full", 1]);
  expect([factCount(offline, project), factConflict("bound-count").revision, branchCount("bound-count")]).toEqual([1, 15, 16]);
}, 30_000);

test("a fact conflict at its byte bound refuses the whole batch before its branch bound", async () => {
  const project = queueProject("facts-bound-bytes");
  const sized = (operator_id: string, n: number): LotFact => ({
    ...factIdentity(project, "bound-bytes"),
    kind: "send",
    payload: { operator_id, operation_id: "operation", card_id: `copy-${String(n).padStart(2, "0")}` },
  });
  const room = 65_536 - Buffer.byteLength(canonicalLotFact(sized("", 0)), "utf8");
  const copy = (n: number) => sized("a".repeat(room), n);
  await pushFacts(offline, [copy(0)]);
  expect((await pushFacts(offline, Array.from({ length: 14 }, (_, i) => copy(i + 1)))).status).toBe(200);

  const refused = await pushFacts(offline, [sendFact(project, "bound-bytes-fresh"), copy(15)]);

  expect([refused.status, refused.body.code, refused.body.fact_index]).toEqual([409, "lot_conflict_full", 1]);
  expect([factCount(offline, project), factConflict("bound-bytes").revision, branchCount("bound-bytes")]).toEqual([1, 14, 15]);
  expect(Buffer.byteLength(factConflict("bound-bytes").branches, "utf8")).toBeLessThanOrEqual(1_048_576);
}, 30_000);

test("a stored fact keeps the replica that relayed it first, which no pull serves", async () => {
  const project = queueProject("facts-relayer");
  const fact = sendFact(project, "relayed-fact");
  await pushFacts(offline, [fact]);
  await pushFacts(offline, [fact], { replica_id: R2 });

  const rows = offlineRows<{ seq: number; replica_id: string | null }>(
    offline,
    "SELECT seq, replica_id FROM roadmap_lot_facts WHERE fact_id = 'relayed-fact'"
  );
  const page = await pullFacts(offline, rows[0]!.seq - 1);

  expect(rows.map((row) => row.replica_id)).toEqual([R1]);
  expect(page.body.facts).toEqual([fact]);
  expect(JSON.stringify(page.body.facts)).not.toContain(R1);
}, 30_000);

test("each new conflict records its creation order and starts unmerged", async () => {
  const project = queueProject("facts-order");
  for (const id of ["order-first", "order-second"]) {
    await pushFacts(offline, [sendFact(project, id)]);
    await pushFacts(offline, [sendFact(project, id, "another-card")]);
  }
  await pushFacts(offline, [sendFact(project, "order-first", "third-card")]);

  const [first, second] = [factConflict("order-first"), factConflict("order-second")];

  expect(first.created_seq).toBeGreaterThan(0);
  expect([second.created_seq - first.created_seq, first.merged_into, second.merged_into]).toEqual([1, null, null]);
}, 30_000);

/** Writes the lot tables as any writer would, and reads every lot's coordination revision after each step. */
async function coordinationWrites(b: TestBroker, name: string): Promise<Array<[string, Record<string, number>]>> {
  const project = queueProject(name);
  const created = await post<{ item: { id: string } }>(`${b.url}/roadmap/upsert`, {
    project_key: project,
    by: "agent-coordination",
    title: "coordination card",
  });
  const card = created.body.item.id;
  const db = openBrokerDb(b.dbPath);
  const seen: Array<[string, Record<string, number>]> = [];
  const step = (label: string, ...statements: string[]) => {
    for (const statement of statements) db.run(statement);
    const rows = db
      .query("SELECT lot_id, coordination_rev AS rev FROM roadmap_lot_sync_state WHERE project_key = ?")
      .all(project) as { lot_id: string; rev: number }[];
    seen.push([label, Object.fromEntries(rows.map((row) => [row.lot_id, row.rev]))]);
  };
  const lot = (set: string, id: string) => `UPDATE roadmap_lots SET ${set} WHERE project_key = '${project}' AND id = '${id}'`;
  const item = (set: string) => `UPDATE roadmap_items SET ${set} WHERE id = '${card}'`;
  try {
    step(
      "lots created",
      ...["a", "b"].map(
        (id) =>
          `INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at, color)
           VALUES ('${project}', '${id}', '${id}', 'deck', '2026-01-01T00:00:00.000Z', NULL, 0)`
      )
    );
    step("same name", lot("name = 'a'", "a"));
    step("rename", lot("name = 'renamed'", "a"));
    step("recolour", lot("color = 3", "a"));
    step("close", lot("closed_at = '2026-01-02T00:00:00.000Z'", "b"));
    step("card text", item("title = 'retitled'"));
    step("into a", item("lot_id = 'a'"));
    step("a to b", item("lot_id = 'b'"));
    step("ranked", item("queue = 1"));
    step("claimed", item("status = 'in_progress'"));
    step("done with its rank", item("status = 'done'"));
    step("archived", item("status = 'archived'"));
    step("unranked", item("queue = NULL"));
    step("reopened", item("status = 'planned'"));
    step("to default", item("lot_id = 'default'"));
    step("back into a", item("lot_id = 'a'"));
    step(
      "replaced into b",
      `CREATE TEMP TABLE replacement AS SELECT * FROM roadmap_items WHERE id = '${card}'`,
      "UPDATE replacement SET lot_id = 'b'",
      "INSERT OR REPLACE INTO roadmap_items SELECT * FROM replacement",
      "DROP TABLE replacement"
    );
    step("deleted", `DELETE FROM roadmap_items WHERE id = '${card}'`);
    step(
      "fact stored",
      `INSERT INTO roadmap_lot_facts (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload)
       VALUES ('${name}-fact', 'f', 'broker', '${project}', 'a', 'run', 'claim', '[]', '{}')`
    );
  } finally {
    db.close();
  }
  return seen;
}

test("every change of a named lot moves its coordination revision, with the offline flag off", async () => {
  expect(await coordinationWrites(shared, "coordination-upstream")).toEqual([
    ["lots created", { a: 1, b: 1 }],
    ["same name", { a: 1, b: 1 }],
    ["rename", { a: 2, b: 1 }],
    ["recolour", { a: 3, b: 1 }],
    ["close", { a: 3, b: 2 }],
    ["card text", { a: 3, b: 2 }],
    ["into a", { a: 4, b: 2 }],
    ["a to b", { a: 5, b: 3 }],
    ["ranked", { a: 5, b: 4 }],
    ["claimed", { a: 5, b: 4 }],
    ["done with its rank", { a: 5, b: 5 }],
    ["archived", { a: 5, b: 5 }],
    ["unranked", { a: 5, b: 6 }],
    ["reopened", { a: 5, b: 6 }],
    ["to default", { a: 5, b: 7 }],
    ["back into a", { a: 6, b: 7 }],
    ["replaced into b", { a: 7, b: 8 }],
    ["deleted", { a: 7, b: 9 }],
    ["fact stored", { a: 8, b: 9 }],
  ]);
}, 30_000);

test("a replica writes no coordination revision", async () => {
  const seen = await coordinationWrites(deadReplica, "coordination-replica");
  expect(seen.filter(([, revs]) => Object.keys(revs).length > 0)).toEqual([]);
  expect(seen).toHaveLength(19);
}, 30_000);

test("receiving facts writes no card, no execution, no participant, no send and no message", async () => {
  const project = queueProject("facts-authority");
  await seedQueue(offline, project, [["fact-card", null]]);
  const authority = () => [
    ...["roadmap_items", "roadmap_lot_executions", "roadmap_lot_participants", "roadmap_lot_dispatched", "roadmap_lots"].map(
      (table) => offlineRows(offline, `SELECT * FROM ${table} WHERE project_key = ?`, project)
    ),
    // A fact is an observation: no message is replayed from it, whatever its kind.
    offlineRows(offline, "SELECT id FROM messages ORDER BY id"),
  ];
  const before = authority();
  const identity = (id: string) => factIdentity(project, id);
  const facts: LotFact[] = [
    { ...identity("auth-start"), kind: "start", frontier: { seen_facts: [], accepted_closed_predecessors: [] }, payload: { epoch: 7 } },
    sendFact(project, "auth-send"),
    {
      ...identity("auth-claim"),
      kind: "claim",
      payload: { origin_broker_id: "replica-broker-one", operator_id: "operator", operation_id: "operation", card_id: "fact-card" },
    },
    {
      ...identity("auth-settle"),
      kind: "settle",
      payload: { sends: [{ origin_broker_id: "replica-broker-one", operator_id: "operator", operation_id: "operation", card_id: "fact-card" }] },
    },
    { ...identity("auth-interrupt"), kind: "interrupt", payload: { reason: "run-ended" } },
    { ...identity("auth-close"), kind: "close", payload: {} },
  ];

  const res = await pushFacts(offline, facts);

  expect([res.status, res.body.accepted?.length]).toEqual([200, 6]);
  for (const kind of ["claim", "interrupt"] as const) {
    const empty = await pushFacts(offline, [{ ...identity(`auth-empty-${kind}`), kind, payload: {} }]);
    expect([kind, empty.status, empty.body.code]).toEqual([kind, 400, "lot_fact_invalid"]);
  }
  expect(authority()).toEqual(before);
}, 30_000);

test("a batch that would leave a lot more heads than a fact may cite is refused whole, and each way of citing a head counts", async () => {
  const project = queueProject("facts-wide");
  const fill = (lot: string, n = LOT_FRONTIER_MAX): LotFact[] =>
    Array.from({ length: n }, (_, i) => ({ ...sendFact(project, `${lot}-${i}`, `${lot}-card-${i}`), lot_id: lot }));
  const start = (lot: string, frontier: { seen_facts: string[]; accepted_closed_predecessors: string[] }): LotFact => ({
    ...factIdentity(project, `${lot}-start`),
    lot_id: lot,
    execution_ref: `run-${lot}`,
    kind: "start",
    frontier,
    payload: { epoch: 1 },
  });
  const other: LotFact = { ...sendFact(project, "narrow-fact", "narrow-card"), lot_id: "fact-lot-two" };

  const full = await pushFacts(offline, fill("wide"));
  expect([full.status, full.body.accepted?.length]).toEqual([200, LOT_FRONTIER_MAX]);

  const over = await pushFacts(offline, [other, ...fill("wide-over", 1).map((fact) => ({ ...fact, lot_id: "wide" }))]);
  expect([over.status, over.body.code, over.body.fact_index]).toEqual([409, "lot_frontier_too_wide", 1]);
  expect(factCount(offline, project), "the batch wrote nothing, the narrow lot's fact included").toBe(LOT_FRONTIER_MAX);

  const replayed = await pushFacts(offline, fill("wide", 3));
  expect([replayed.status, replayed.body.replayed?.length]).toEqual([200, 3]);

  // A fact of another lot cites a head of this one: that head stays.
  const elsewhere: LotFact = { ...sendFact(project, "cites-elsewhere", "elsewhere-card"), lot_id: "fact-lot-two", parents: ["wide-1"] };
  expect((await pushFacts(offline, [elsewhere])).status).toBe(200);
  const stillOver = await pushFacts(offline, fill("wide-more", 1).map((fact) => ({ ...fact, lot_id: "wide" })));
  expect([stillOver.status, stillOver.body.code]).toEqual([409, "lot_frontier_too_wide"]);

  // A fact arriving after the one that cites it is no head.
  await pushFacts(offline, fill("late", LOT_FRONTIER_MAX - 1));
  const citer: LotFact = { ...sendFact(project, "late-citer", "late-citer-card"), lot_id: "late", parents: ["late-first"] };
  expect((await pushFacts(offline, [citer])).status).toBe(200);
  const first: LotFact = { ...sendFact(project, "late-first", "late-first-card"), lot_id: "late" };
  expect((await pushFacts(offline, [first])).status, "the cited fact arrives late").toBe(200);
  const lateOver = await pushFacts(offline, [{ ...sendFact(project, "late-extra", "late-extra-card"), lot_id: "late" }]);
  expect([lateOver.status, lateOver.body.code]).toEqual([409, "lot_frontier_too_wide"]);

  // The fact another lot cited before it arrived is a head of its own lot.
  await pushFacts(offline, fill("cross", LOT_FRONTIER_MAX - 1));
  const crossCiter: LotFact = { ...sendFact(project, "cross-citer", "cross-citer-card"), lot_id: "fact-lot-two", parents: ["cross-new"] };
  expect((await pushFacts(offline, [crossCiter])).status).toBe(200);
  const crossNew: LotFact = { ...sendFact(project, "cross-new", "cross-new-card"), lot_id: "cross" };
  expect((await pushFacts(offline, [crossNew])).status).toBe(200);
  const crossOver = await pushFacts(offline, [{ ...sendFact(project, "cross-extra", "cross-extra-card"), lot_id: "cross" }]);
  expect([crossOver.status, crossOver.body.code]).toEqual([409, "lot_frontier_too_wide"]);

  // A fact over a lot already at the bound is taken only by citing one of its heads.
  const ways: [string, (lot: string) => LotFact][] = [
    ["parents", (lot) => ({ ...sendFact(project, `${lot}-citing`, `${lot}-citing-card`), lot_id: lot, parents: [`${lot}-0`] })],
    ["seen facts", (lot) => start(lot, { seen_facts: [`${lot}-0`], accepted_closed_predecessors: [] })],
    ["accepted closures", (lot) => start(lot, { seen_facts: [], accepted_closed_predecessors: [`${lot}-0`] })],
  ];
  for (const [way, make] of ways) {
    const lot = `wide-${way.replace(" ", "-")}`;
    await pushFacts(offline, fill(lot));
    const more = await pushFacts(offline, [make(lot)]);
    expect([way, more.status, more.body.accepted?.length]).toEqual([way, 200, 1]);
    const extra = { ...sendFact(project, `${lot}-extra`, `${lot}-extra-card`), lot_id: lot };
    const again = await pushFacts(offline, [extra]);
    expect([way, again.status, again.body.code], "a head left over leaves the lot full").toEqual([way, 409, "lot_frontier_too_wide"]);
  }
}, 30_000);

test("the head bound counts a lot of its own project, though another project holds a lot of the same id", async () => {
  const [a, b] = [queueProject("facts-scope-a"), queueProject("facts-scope-b")];
  const fill = (project: string, n: number, prefix: string): LotFact[] =>
    Array.from({ length: n }, (_, i) => sendFact(project, `${prefix}-${i}`, `${prefix}-card-${i}`));
  expect((await pushFacts(offline, fill(a, LOT_FRONTIER_MAX, "scope-a"))).status).toBe(200);

  const refused = await pushFacts(offline, [...fill(a, 1, "over-a"), ...fill(b, 1, "scope-b")]);

  expect([refused.status, refused.body.code, refused.body.fact_index]).toEqual([409, "lot_frontier_too_wide", 0]);
  expect([factCount(offline, a), factCount(offline, b)]).toEqual([LOT_FRONTIER_MAX, 0]);
}, 30_000);

test("a pushed batch takes a lot to its bound of executions and no further, naming the first start past it", async () => {
  const project = queueProject("facts-executions");
  const max = LOT_DELTA_EXECUTIONS_MAX;
  /** Starts of one execution ref, each citing the one before: a single head however many. */
  const starts = (lot: string, from: number, n: number, owner = project, tag = lot): LotFact[] =>
    Array.from({ length: n }, (_, i) => from + i).map((k) => ({
      ...factIdentity(owner, `${tag}-start-${k}`),
      lot_id: lot,
      execution_ref: `${tag}-run`,
      parents: k === 0 ? [] : [`${tag}-start-${k - 1}`],
      kind: "start",
      frontier: { seen_facts: [], accepted_closed_predecessors: [] },
      payload: { epoch: k + 1 },
    }));
  const closure = (id: string, cited: number): LotFact => ({
    ...factIdentity(project, id),
    lot_id: "exec-full",
    execution_ref: "exec-full-run",
    parents: [`exec-full-start-${cited}`],
    kind: "close",
    payload: {},
  });
  const bystander: LotFact = { ...sendFact(project, "exec-bystander", "bystander-card"), lot_id: "exec-bystander" };
  const noise: LotFact = { ...sendFact(project, "exec-full-send", "full-card"), lot_id: "exec-full" };

  const filled = await pushFacts(offline, [...starts("exec-full", 0, max - 1), noise]);
  expect([filled.status, filled.body.accepted?.length]).toEqual([200, max]);

  // Between the lot's last start within the bound and the first past it: a fact of the lot and one of another.
  const between: LotFact = { ...sendFact(project, "exec-full-between", "between-card"), lot_id: "exec-full" };
  const aside: LotFact = { ...sendFact(project, "exec-bystander-between", "aside-card"), lot_id: "exec-bystander" };
  const over = await pushFacts(offline, [bystander, ...starts("exec-full", max - 1, 1), between, aside, ...starts("exec-full", max, 2)]);
  expect([over.status, over.body.code, over.body.fact_index]).toEqual([409, "lot_executions_full", 4]);
  expect(factCount(offline, project), "the batch wrote nothing, the other lot's facts included").toBe(max);

  const last = await pushFacts(offline, starts("exec-full", max - 1, 1));
  expect([last.status, last.body.accepted?.length]).toEqual([200, 1]);
  const one = await pushFacts(offline, starts("exec-full", max, 1));
  expect([one.status, one.body.code, one.body.fact_index]).toEqual([409, "lot_executions_full", 0]);

  const elsewhere = queueProject("facts-executions-elsewhere");
  const neighbours = [...starts("exec-other", 0, 1), ...starts("exec-full", 0, 1, elsewhere, "exec-abroad")];
  const beside = await pushFacts(offline, neighbours);
  expect([beside.status, beside.body.accepted?.length], "another lot and another project hold their own").toEqual([200, 2]);

  // A lot a database already holds past the bound: one more start, written past the door.
  const db = openBrokerDb(offline.dbPath);
  try {
    db.run(
      `INSERT INTO roadmap_lot_facts (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, frontier, payload)
       SELECT 'exec-legacy', fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, frontier, payload
         FROM roadmap_lot_facts WHERE fact_id = 'exec-full-start-0'`
    );
  } finally {
    db.close();
  }
  const ended = await pushFacts(offline, [closure("exec-full-close", max - 1), ...starts("exec-full", 0, 1)]);
  expect([ended.status, ended.body.accepted?.length, ended.body.replayed?.length], "what adds no execution passes").toEqual([200, 1, 1]);
  const more = await pushFacts(offline, [closure("exec-full-close-again", max - 2), ...starts("exec-full", max, 1)]);
  expect([more.status, more.body.code, more.body.fact_index]).toEqual([409, "lot_executions_full", 1]);

  /** A start this broker holds, sent again under another content. */
  const twin = (k: number, epoch: number) => ({ ...starts("exec-full", k, 1)[0]!, payload: { epoch } }) as LotFact;
  const conflicts = () =>
    offlineRows<{ conflict_id: string; revision: number; resolution_id: string | null }>(
      offline,
      "SELECT conflict_id, revision, resolution_id FROM roadmap_sync_conflicts WHERE project_key = ? ORDER BY conflict_id",
      project
    );
  try {
    const diverged = await pushFacts(offline, [twin(0, 901)]);
    expect([diverged.status, diverged.body.diverged?.length], "a diverged copy of a start adds no execution").toEqual([200, 1]);
    const held = conflicts();
    expect(held).toEqual([{ conflict_id: "fact:exec-full-start-0", revision: 1, resolution_id: null }]);

    const opening = await pushFacts(offline, [twin(1, 902), ...starts("exec-full", max, 1)]);
    expect([opening.status, opening.body.code, opening.body.fact_index]).toEqual([409, "lot_executions_full", 1]);
    expect(conflicts(), "the conflict the refused batch opened left with it").toEqual(held);

    lotSql(offline, "UPDATE roadmap_sync_conflicts SET resolution_id = 'settled' WHERE conflict_id = 'fact:exec-full-start-0'");
    const reopening = await pushFacts(offline, [twin(0, 903), ...starts("exec-full", max, 1)]);
    expect([reopening.status, reopening.body.code]).toEqual([409, "lot_executions_full"]);
    expect(conflicts(), "the conflict the refused batch reopened stays resolved").toEqual([{ ...held[0]!, resolution_id: "settled" }]);
  } finally {
    lotSql(offline, "DELETE FROM roadmap_sync_conflict_lots WHERE project_key = ?", project);
    lotSql(offline, "DELETE FROM roadmap_sync_conflicts WHERE project_key = ?", project);
  }
}, 60_000);

test("an identifier list past the bound, or a malformed frontier, is refused on the wire with nothing written", async () => {
  const project = queueProject("facts-lists");
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `list-${i}`);
  let starts = 0;
  const start = (frontier: unknown): LotFact =>
    ({ ...factIdentity(project, `list-start-${starts++}`), kind: "start", frontier, payload: { epoch: 1 } }) as unknown as LotFact;
  const empty = { seen_facts: [], accepted_closed_predecessors: [] };
  const refused: [string, LotFact][] = [
    ["a null in seen_facts", start({ ...empty, seen_facts: [null] })],
    ["a string for seen_facts", start({ ...empty, seen_facts: "list-0" })],
    ["a string for the accepted closures", start({ ...empty, accepted_closed_predecessors: "list-0" })],
    ["parents past the bound", { ...sendFact(project, "list-parents"), parents: ids(LOT_FRONTIER_MAX + 1) }],
    ["seen facts past the bound", start({ ...empty, seen_facts: ids(LOT_FRONTIER_MAX + 1) })],
    ["accepted closures past the bound", start({ ...empty, accepted_closed_predecessors: ids(LOT_FRONTIER_MAX + 1) })],
    ["repeats count against the bound", { ...sendFact(project, "list-repeats"), parents: Array<string>(LOT_FRONTIER_MAX + 1).fill("list-0") }],
  ];
  for (const [name, fact] of refused) {
    const res = await pushFacts(offline, [fact]);
    expect([name, res.status, res.body.code]).toEqual([name, 400, "lot_fact_invalid"]);
  }
  expect(factCount(offline, project)).toBe(0);

  const atBound = await pushFacts(offline, [{ ...sendFact(project, "list-at-bound"), parents: ids(LOT_FRONTIER_MAX) }]);
  expect([atBound.status, atBound.body.accepted]).toEqual([200, ["list-at-bound"]]);
}, 30_000);

test("a database holding facts from before the head tables has them filled at startup", async () => {
  const project = queueProject("facts-backfill");
  const flags = { CLAUDE_PEERS_BROKER_TOKEN: TOKEN, CLAUDE_PEERS_SERVE_REPLICAS: "1", CLAUDE_PEERS_LOT_OFFLINE: "1" };
  const first = await startPlainBroker(flags);
  first.proc.kill();
  await first.proc.exited;
  const seed = openBrokerDb(first.dbPath);
  try {
    seed.transaction(() => {
      // One fact cites by parents, one start by both lists of its frontier.
      const rows = (i: number) =>
        i === LOT_FRONTIER_MAX - 1
          ? ["send", '["backfill-0"]', null, { operator_id: "o", operation_id: "p", card_id: `c${i}` }]
          : i === LOT_FRONTIER_MAX - 2
            ? ["start", "[]", '{"seen_facts":["backfill-1"],"accepted_closed_predecessors":["backfill-2"]}', { epoch: 1 }]
            : ["send", "[]", null, { operator_id: "o", operation_id: "p", card_id: `c${i}` }];
      for (let i = 0; i < LOT_FRONTIER_MAX; i++) {
        const [kind, parents, frontier, payload] = rows(i);
        seed.run(
          `INSERT INTO roadmap_lot_facts
             (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, frontier, payload)
           VALUES (?, ?, 'replica-broker-one', ?, 'fact-lot', 'fact-run', ?, ?, ?, ?)`,
          [`backfill-${i}`, "0".repeat(64), project, kind as string, parents as string, frontier as string | null, JSON.stringify(payload)]
        );
      }
    })();
  } finally {
    seed.close();
  }
  const second = await startPlainBroker({ ...flags, CLAUDE_PEERS_DB: first.dbPath });
  try {
    // The restarted broker opens the first one's file: its own `dbPath` names another.
    const tables = offlineRows<{ heads: number; cites: number }>(
      first,
      "SELECT (SELECT COUNT(*) FROM roadmap_lot_fact_heads) AS heads, (SELECT COUNT(*) FROM roadmap_lot_fact_cites) AS cites"
    )[0]!;
    expect(tables, "256 facts citing three of them: 253 heads, three cited").toEqual({ heads: LOT_FRONTIER_MAX - 3, cites: 3 });
    const room = await pushFacts(
      second,
      Array.from({ length: 3 }, (_, i) => sendFact(project, `backfill-new-${i}`, `new-card-${i}`))
    );
    expect([room.status, room.body.accepted?.length]).toEqual([200, 3]);
    const over = await pushFacts(second, [sendFact(project, "backfill-more", "more-card")]);
    expect([over.status, over.body.code]).toEqual([409, "lot_frontier_too_wide"]);
  } finally {
    await stopBroker(second);
    await stopBroker(first);
  }
}, 60_000);

test("a fact that another project's lot of the same id cited before it arrived is a head of its own lot", async () => {
  const [a, b] = [queueProject("facts-future-a"), queueProject("facts-future-b")];
  const citer: LotFact = { ...sendFact(a, "future-citer", "future-citer-card"), parents: ["future-fact"] };
  expect((await pushFacts(offline, [citer])).status).toBe(200);
  const fill = Array.from({ length: LOT_FRONTIER_MAX - 1 }, (_, i) => sendFact(b, `future-b-${i}`, `future-b-card-${i}`));
  expect((await pushFacts(offline, fill)).status).toBe(200);
  expect((await pushFacts(offline, [sendFact(b, "future-fact", "future-card")])).status).toBe(200);

  const over = await pushFacts(offline, [sendFact(b, "future-over", "future-over-card")]);

  expect([over.status, over.body.code]).toEqual([409, "lot_frontier_too_wide"]);
}, 30_000);

test("a parent repeated inside one list is cited once", async () => {
  const project = queueProject("facts-repeat");
  const fact: LotFact = { ...sendFact(project, "repeat-fact", "repeat-card"), parents: ["repeat-parent", "repeat-parent"] };

  const res = await pushFacts(offline, [fact]);

  expect([res.status, res.body.accepted]).toEqual([200, ["repeat-fact"]]);
  expect(
    offlineRows(offline, "SELECT cited_id FROM roadmap_lot_fact_cites WHERE project_key = ?", project),
    "the repeat is one citation"
  ).toEqual([{ cited_id: "repeat-parent" }]);
}, 30_000);

const quarantineRows = (project: string) =>
  offlineRows<{ lot_id: string; execution_ref: string; held_origin: string; other_origin: string; source: string; refusals: number }>(
    offline,
    `SELECT lot_id, execution_ref, lower(held_origin) AS held_origin, other_origin, source, refusals
       FROM roadmap_lot_origin_quarantine WHERE project_key = ? ORDER BY lot_id, execution_ref`,
    project
  );

type WireQuarantine = { project_key: string; lot_id: string; source: string };

async function quarantineStatus(b: TestBroker, project: string): Promise<{ total?: number; lots: WireQuarantine[] }> {
  const status = (await post<{ lot_quarantine?: { total: number; lots: WireQuarantine[] } }>(`${b.url}/roadmap/sync/status`, {})).body;
  return { total: status.lot_quarantine?.total, lots: (status.lot_quarantine?.lots ?? []).filter((lot) => lot.project_key === project) };
}

test("an execution held under one origin is refused under another, with the whole batch, and the refusal is recorded", async () => {
  const project = queueProject("facts-origin");
  const send = (id: string, over: Partial<LotFact> = {}): LotFact => ({ ...sendFact(project, id, `${id}-card`), ...over }) as LotFact;
  const first = send("origin-held", { origin_broker_id: "replica-broker-one" });
  expect((await pushFacts(offline, [first])).status).toBe(200);

  // The same origin in another case, and the same execution ref in another lot, are no collision.
  const accepted = await pushFacts(offline, [
    send("origin-recased", { origin_broker_id: "REPLICA-BROKER-ONE" }),
    send("origin-other-lot", { origin_broker_id: "replica-broker-two", lot_id: "fact-lot-two" }),
  ]);
  expect([accepted.status, accepted.body.accepted]).toEqual([200, ["origin-recased", "origin-other-lot"]]);
  const elsewhere = queueProject("facts-origin-elsewhere");
  const abroad = await pushFacts(offline, [{ ...first, fact_id: "origin-abroad", project_key: elsewhere, origin_broker_id: "replica-broker-two" }]);
  expect(abroad.status, "another project's execution of the same ref").toBe(200);

  const held = factCount(offline, project);
  const companion = send("origin-companion", { execution_ref: "free-run" });
  for (const [id, kind] of [["origin-send", "send"], ["origin-close", "close"]] as const) {
    const collision = {
      ...send(id, { origin_broker_id: "replica-broker-two" }),
      kind,
      ...(kind === "close" ? { payload: {} } : {}),
    } as LotFact;
    const refused = await pushFacts(offline, [companion, collision]);
    const heldOrigin = (refused.body as { held_origin?: string }).held_origin?.toLowerCase();
    expect([kind, refused.status, refused.body.code, refused.body.fact_index, heldOrigin])
      .toEqual([kind, 400, "lot_fact_origin", 1, "replica-broker-one"]);
    expect(factCount(offline, project), "the batch wrote nothing, its companion included").toBe(held);
  }
  expect(quarantineRows(project)).toEqual([
    {
      lot_id: "fact-lot",
      execution_ref: "fact-run",
      held_origin: "replica-broker-one",
      other_origin: "replica-broker-two",
      source: "push-refused",
      refusals: 2,
    },
  ]);
  expect(await quarantineStatus(offline, project)).toMatchObject({
    lots: [{ project_key: project, lot_id: "fact-lot", source: "push-refused" }],
  });
  expect((await pushFacts(offline, [first])).body.replayed, "a replay stays a replay").toEqual(["origin-held"]);

  lotSql(offline, "UPDATE roadmap_lot_origin_quarantine SET source = 'startup' WHERE project_key = ?", project);
  await pushFacts(offline, [send("origin-again", { origin_broker_id: "replica-broker-three" })]);
  expect(
    quarantineRows(project).map((row) => [row.source, row.refusals, row.other_origin]),
    "a refused push never lifts a suspension"
  ).toEqual([["startup", 3, "replica-broker-two"]]);
}, 30_000);

test("two origins of one execution inside a batch write no fact of it", async () => {
  const project = queueProject("facts-origin-batch");
  const one = { ...sendFact(project, "pair-one", "pair-one-card"), origin_broker_id: "replica-broker-one" };
  const two = { ...sendFact(project, "pair-two", "pair-two-card"), origin_broker_id: "replica-broker-two" };

  const refused = await pushFacts(offline, [one, two]);

  expect([refused.status, refused.body.code, refused.body.fact_index]).toEqual([400, "lot_fact_origin", 1]);
  expect(factCount(offline, project)).toBe(0);
  expect(quarantineRows(project).map((row) => [row.source, row.refusals])).toEqual([["push-refused", 1]]);
}, 30_000);

const LEGACY_FLAGS = { CLAUDE_PEERS_BROKER_TOKEN: TOKEN, CLAUDE_PEERS_SERVE_REPLICAS: "1", CLAUDE_PEERS_LOT_OFFLINE: "1" };

/** The file of a stopped broker, holding facts written by SQL alone as before the head tables, and the given statements. */
async function legacyFile(
  facts: { id: string; project: string; lot?: string; parents?: string[] }[],
  statements: string[] = []
): Promise<TestBroker> {
  const file = await startPlainBroker(LEGACY_FLAGS);
  file.proc.kill();
  await file.proc.exited;
  const db = openBrokerDb(file.dbPath);
  try {
    db.transaction(() => {
      for (const { id, project, lot = "fact-lot", parents = [] } of facts) {
        db.run(
          `INSERT INTO roadmap_lot_facts
             (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload)
           VALUES (?, ?, 'replica-broker-one', ?, ?, 'fact-run', 'send', ?, ?)`,
          [id, "0".repeat(64), project, lot, JSON.stringify(parents), JSON.stringify({ operator_id: "o", operation_id: "p", card_id: id })]
        );
      }
      for (const statement of statements) db.run(statement);
    })();
  } finally {
    db.close();
  }
  return file;
}

async function startStopAndReadLog(file: TestBroker): Promise<string> {
  const started = await startPlainBroker({ ...LEGACY_FLAGS, CLAUDE_PEERS_DB: file.dbPath });
  started.proc.kill();
  await started.proc.exited;
  const log = await Bun.file(join(started.env.CLAUDE_PEERS_LOG_DIR!, "broker.log")).text();
  await stopBroker(started);
  return log;
}

/** Both head tables of the file, as sorted text. */
function headTables(file: TestBroker) {
  const heads = offlineRows<{ line: string }>(
    file,
    "SELECT project_key || '/' || lot_id || '/' || fact_id AS line FROM roadmap_lot_fact_heads ORDER BY line"
  );
  const cites = offlineRows<{ line: string }>(
    file,
    "SELECT project_key || '/' || lot_id || '/' || cited_id AS line FROM roadmap_lot_fact_cites ORDER BY line"
  );
  return { heads: heads.map((row) => row.line), cites: cites.map((row) => row.line) };
}

test("a restart over a database whose facts cite nothing starts, leaves both head tables as the first start made them, and only that one logs filling them", async () => {
  const project = queueProject("facts-restart");
  const file = await legacyFile([
    { id: "restart-0", project },
    { id: "restart-1", project },
  ]);
  try {
    const first = [`${project}/fact-lot/restart-0`, `${project}/fact-lot/restart-1`];
    for (const start of [1, 2, 3]) {
      const log = await startStopAndReadLog(file);
      expect([start, headTables(file)]).toEqual([start, { heads: first, cites: [] }]);
      const told = log.split("\n").filter((line) => line.includes("head tables"));
      expect([start, told.map((line) => line.replace(/^.*lot facts: /, "").replace(/\d+ ms\s*$/, "N ms").trim())]).toEqual([
        start,
        start === 1 ? ["filling the head tables from 2 stored facts", "head tables filled in N ms"] : [],
      ]);
    }
  } finally {
    await stopBroker(file);
  }
}, 60_000);

test("a legacy citation by another project or another lot leaves the head of the fact it names", async () => {
  const [a, b] = [queueProject("facts-legacy-a"), queueProject("facts-legacy-b")];
  const file = await legacyFile([
    { id: "legacy-named", project: a },
    { id: "legacy-other-project", project: b, parents: ["legacy-named"] },
    { id: "legacy-other-lot", project: a, lot: "fact-lot-two", parents: ["legacy-named"] },
  ]);
  try {
    await startStopAndReadLog(file);

    expect(headTables(file)).toEqual({
      heads: [`${a}/fact-lot-two/legacy-other-lot`, `${a}/fact-lot/legacy-named`, `${b}/fact-lot/legacy-other-project`].sort(),
      cites: [`${a}/fact-lot-two/legacy-named`, `${b}/fact-lot/legacy-named`],
    });
  } finally {
    await stopBroker(file);
  }
}, 30_000);

test("a backfill that fails leaves neither head table filled, and the next start fills both", async () => {
  const project = queueProject("facts-atomic");
  const file = await legacyFile(
    [
      { id: "atomic-0", project },
      { id: "atomic-1", project, parents: ["atomic-0"] },
    ],
    ["CREATE TRIGGER inject_heads BEFORE INSERT ON roadmap_lot_fact_heads BEGIN SELECT RAISE(ABORT, 'injected'); END"]
  );
  try {
    const refused = await startPlainBroker({ ...LEGACY_FLAGS, CLAUDE_PEERS_DB: file.dbPath }).then(
      async (started) => {
        started.proc.kill();
        await started.proc.exited;
        await stopBroker(started);
        return false;
      },
      () => true
    );
    expect(refused, "a broker does not start over a backfill that fails").toBe(true);
    expect(headTables(file), "nothing of the failed backfill is kept").toEqual({ heads: [], cites: [] });

    const db = openBrokerDb(file.dbPath);
    try {
      db.run("DROP TRIGGER inject_heads");
    } finally {
      db.close();
    }
    await startStopAndReadLog(file);
    expect(headTables(file)).toEqual({
      heads: [`${project}/fact-lot/atomic-1`],
      cites: [`${project}/fact-lot/atomic-0`],
    });
  } finally {
    await stopBroker(file);
  }
}, 60_000);

test("a refused facts batch answers its own fields alone, and names this broker only when asked", async () => {
  const project = queueProject("facts-keys");
  const ownId = offlineRows<{ value: string }>(offline, "SELECT value FROM roadmap_sync_meta WHERE key = 'broker_id'")[0]!.value;
  const fill = Array.from({ length: LOT_FRONTIER_MAX }, (_, i) => sendFact(project, `keys-${i}`, `keys-card-${i}`));
  expect((await pushFacts(offline, fill)).status).toBe(200);
  const over = [sendFact(project, "keys-over", "keys-over-card")];
  const keys = (body: object) => Object.keys(body).sort();

  const unnamed = await pushFacts(offline, over);
  expect([unnamed.status, keys(unnamed.body)]).toEqual([409, ["code", "error", "fact_index"]]);
  const named = await pushFacts(offline, over, { expected_broker_id: ownId });
  expect([named.status, keys(named.body)]).toEqual([409, ["broker_id", "code", "error", "fact_index"]]);
  const misdirected = await pushFacts(offline, over, { expected_broker_id: "broker-somebody-else" });
  expect([misdirected.status, keys(misdirected.body)]).toEqual([409, ["broker_id", "code", "error"]]);
}, 30_000);

test("a request naming another broker stores no fact, and the answer names this broker only when asked", async () => {
  const project = queueProject("facts-broker");
  const ownId = offlineRows<{ value: string }>(offline, "SELECT value FROM roadmap_sync_meta WHERE key = 'broker_id'")[0]!.value;
  const fact = sendFact(project, "broker-fact");

  const misdirected = await pushFacts(offline, [fact], { expected_broker_id: "broker-somebody-else" });
  expect([misdirected.status, misdirected.body.code, (misdirected.body as { broker_id?: string }).broker_id]).toEqual([
    409,
    "lot_broker_mismatch",
    ownId,
  ]);
  expect(factCount(offline, project)).toBe(0);

  const named = await pushFacts(offline, [fact], { expected_broker_id: ownId });
  expect([named.status, named.body.accepted, (named.body as { broker_id?: string }).broker_id]).toEqual([
    200,
    ["broker-fact"],
    ownId,
  ]);
  const replay = await pushFacts(offline, [fact]);
  expect(replay.body, "a request that names no broker is answered as before").toEqual({
    accepted: [],
    replayed: ["broker-fact"],
    diverged: [],
  });
}, 30_000);

test("a pull asking for facts gets them after its cursor, field by field, and no stored row outside the closed list", async () => {
  const project = queueProject("facts-pull");
  const start = (await pullFacts(offline)).body.facts_next!;
  let cursor = start;
  for (let page = await pullFacts(offline, cursor); page.body.facts!.length > 0; page = await pullFacts(offline, cursor)) {
    cursor = page.body.facts_next!;
  }
  const opened: LotFact = {
    ...factIdentity(project, "pull-start"),
    kind: "start",
    frontier: { seen_facts: ["pull-seen"], accepted_closed_predecessors: [] },
    payload: { epoch: 1 },
  };
  const sent = sendFact(project, "pull-send");
  await pushFacts(offline, [opened, sendFact(project, "pull-tampered"), sent]);
  lotSql(
    offline,
    `UPDATE roadmap_lot_facts SET payload = '{"operator_id":"operator","operation_id":"operation","card_id":"x","run_ref":"leaked"}' WHERE fact_id = ?`,
    "pull-tampered"
  );

  const page = await pullFacts(offline, cursor);
  const after = await pullFacts(offline, page.body.facts_next);
  const unasked = await pull(offline, 0, 1);

  expect(page.body.facts, "the reading stops before the row it cannot serve").toEqual([opened]);
  expect(JSON.stringify(page.body)).not.toContain("leaked");
  expect(page.body.facts_next).toBeGreaterThan(cursor);
  expect([after.body.facts, after.body.facts_next]).toEqual([[], page.body.facts_next!]);
  expect([unasked.body.lot_offline_protocol, "facts" in unasked.body, "facts_next" in unasked.body]).toEqual([1, false, false]);
  expect((await pullFacts(offline, -1)).status).toBe(400);

  // The row served again once it reads, which the next pull takes with what follows it.
  lotSql(offline, "UPDATE roadmap_lot_facts SET payload = ? WHERE fact_id = ?", JSON.stringify(sendFact(project, "x").payload), "pull-tampered");
  const healed = await pullFacts(offline, page.body.facts_next);
  expect(healed.body.facts!.map((fact) => fact.fact_id)).toEqual(["pull-tampered", "pull-send"]);
}, 30_000);

test("a pull stops before a stored fact it cannot serve, the cards come on, and the row is traced once and counted until it reads again", async () => {
  const own = await startPlainBroker({ CLAUDE_PEERS_BROKER_TOKEN: TOKEN, CLAUDE_PEERS_SERVE_REPLICAS: "1", CLAUDE_PEERS_LOT_OFFLINE: "1" });
  try {
    const project = queueProject("facts-stuck");
    await seedQueue(own, project, [["stuck-card", null]]);
    const facts = ["stuck-first", "stuck-middle", "stuck-last"].map((id) => sendFact(project, id, `${id}-card`));
    expect((await pushFacts(own, facts)).status).toBe(200);
    const seqOf = (id: string) => offlineRows<{ seq: number }>(own, "SELECT seq FROM roadmap_lot_facts WHERE fact_id = ?", id)[0]!.seq;
    const corrupt = (id: string) => lotSql(own, `UPDATE roadmap_lot_facts SET payload = '{"x":1}' WHERE fact_id = ?`, id);
    const mend = (id: string) =>
      lotSql(own, "UPDATE roadmap_lot_facts SET payload = ? WHERE fact_id = ?", JSON.stringify(sendFact(project, id).payload), id);
    const read = (since: number) =>
      post<RoadmapSyncPullResponse & { error?: string }>(`${own.url}/roadmap/sync/pull`, {
        replica_id: R1,
        since_rev: 0,
        limit: 500,
        lot_offline_protocol: 1,
        facts_since: since,
      });
    // The whole status, so that a field naming the row would show.
    const status = async () => (await post<Record<string, unknown>>(`${own.url}/roadmap/sync/status`, {})).body;
    const quiet = { mode: "local", lot_conflicts: { open_shape: 0, open_fact: 0, refused: 0 } };
    const traces = (id: string) =>
      readFileSync(join(own.env.CLAUDE_PEERS_LOG_DIR!, "broker.log"), "utf8")
        .split("\n")
        .filter((line) => line.includes(`${id} is not servable`)).length;

    expect(await status(), "nothing is counted while every row reads").toEqual(quiet);
    corrupt("stuck-middle");
    const stuck = await read(0);
    const again = await read(stuck.body.facts_next!);

    expect(stuck.body.facts!.map((fact) => fact.fact_id)).toEqual(["stuck-first"]);
    expect([stuck.body.facts_next, again.body.facts, again.body.facts_next]).toEqual([seqOf("stuck-first"), [], seqOf("stuck-first")]);
    expect([stuck.body.snapshot_complete, again.body.snapshot_complete], "a reading short of a fact is no snapshot").toEqual([false, false]);
    expect(stuck.body.items.map((item) => item.id), "the cards of the same pull come on").toContain("stuck-card");
    expect(await status(), "a count and no name").toEqual({ ...quiet, lot_unreadable_facts: 1 });
    await pollUntil(5_000, 50, async () => ({ done: traces("stuck-middle") > 0, value: traces("stuck-middle") }));
    expect(traces("stuck-middle"), "two pulls met the row, one trace").toBe(1);

    mend("stuck-middle");
    corrupt("stuck-first");
    const first = await read(0);
    expect([first.body.facts, first.body.facts_next], "a row first of its page leaves the cursor where it was").toEqual([[], 0]);

    mend("stuck-first");
    const whole = await read(0);
    expect(whole.body.facts!.map((fact) => fact.fact_id)).toEqual(["stuck-first", "stuck-middle", "stuck-last"]);
    expect(whole.body.snapshot_complete).toBe(true);
    expect(await status(), "the count falls once the rows read again").toEqual(quiet);
  } finally {
    await stopBroker(own);
  }
}, 60_000);

test("with the offline flag off a stored fact nobody can read is neither read nor counted", async () => {
  lotSql(
    shared,
    `INSERT INTO roadmap_lot_facts
       (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload)
     VALUES ('off-unreadable', ?, 'replica-broker-one', 'off-unreadable-project', 'fact-lot', 'fact-run', 'send', '[]', '{"x":1}')`,
    "0".repeat(64)
  );
  try {
    const page = await pullFacts(shared, 0);
    expect(Object.keys(page.body).sort()).toEqual(["items", "lot_protocol", "lot_queue_revs", "next_rev", "queue_revs"]);
    expect((await post(`${shared.url}/roadmap/sync/status`, {})).body).toEqual({ mode: "local" });
  } finally {
    lotSql(shared, "DELETE FROM roadmap_lot_facts WHERE fact_id = 'off-unreadable'");
  }
}, 30_000);

// ----- autonomous lot mutations (queue-delta version 3), behind CLAUDE_PEERS_LOT_OFFLINE -----

type MutationBody = Partial<RoadmapLotMutationResponse> &
  Partial<Pick<RoadmapLotQueueDeltaConflict, "reason">> & { error?: string; code?: string; item_id?: string };

/** Named lots and cards placed in them on the offline upstream, each id prefixed with the test's own name. */
async function offlineProject(name: string, lots: string[], cards: Array<[string, string | null, number | null]> = []) {
  const project = queueProject(`v3-${name}`);
  const lot = (key: string) => `${name}-${key}`;
  const card = (key: string) => `qd3-${name}-${key}`;
  for (const key of lots) {
    lotSql(
      offline,
      "INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at, color) VALUES (?, ?, 'lot', 'deck', '2026-01-01T00:00:00.000Z', NULL, 0)",
      project,
      lot(key)
    );
  }
  await seedQueue(offline, project, cards.map(([key]) => [card(key), null] as [string, null]));
  for (const [key, where, rank] of cards) {
    const lotId = where === null || where === "default" ? where : lot(where);
    lotSql(offline, "UPDATE roadmap_items SET lot_id = ?, queue = ? WHERE id = ?", lotId, rank, card(key));
  }
  return { project, lot, card };
}

/** What a replica pulling now would hold as the base of one lot. */
function seenLot(project: string, lotId: string): Extract<LotBase, { kind: "known" }> {
  const lot = offlineRows<RoadmapLot>(offline, "SELECT * FROM roadmap_lots WHERE project_key = ? AND id = ?", project, lotId)[0]!;
  const cards = offlineRows<{ id: string; queue: number | null }>(
    offline,
    "SELECT id, queue FROM roadmap_items WHERE project_key = ? AND lot_id = ? ORDER BY id",
    project,
    lotId
  );
  const { name, color, closed_at, created_by, created_at } = lot;
  const waves = queueToWaves(cards.filter((c): c is { id: string; queue: number } => c.queue !== null));
  return {
    kind: "known",
    upstream_rev: 0,
    snapshot: { name, color, closed_at, created_by, created_at, members: cards.map((c) => c.id), waves, execution_refs: [] },
  };
}

const lotEntry = (project: string, lotId: string, base: LotBase | null = seenLot(project, lotId), execution_refs: string[] = []) => ({
  lot_id: lotId,
  base,
  execution_refs,
});
const renameLot = (lot_id: string, name: string) => ({ op: "rename", lot_id, name });
const closeLot = (lot_id: string) => ({ op: "close", lot_id, closed_at: "2026-02-01T00:00:00.000Z" });
const moveCards = (ids: string[], from: string | null, to: string | null) => ({ op: "move_members", ids, from, to });

const envelope = (project: string, lots: unknown[], meta: unknown[], ops: unknown[]) => ({
  replica_id: R1,
  project_key: project,
  mutation_id: crypto.randomUUID(),
  version: 3,
  lots,
  meta,
  ops,
});
const deltaRoute = () => `${offline.url}/roadmap/sync/queue-delta`;
const mutate = (body: unknown) => post<MutationBody>(deltaRoute(), body);

const conflictsOf = (project: string) =>
  offlineRows<{ conflict_id: string; revision: number; lot_ids: string; reasons: string; merged_into: string | null; branches: string }>(
    offline,
    "SELECT * FROM roadmap_sync_conflicts WHERE project_key = ? ORDER BY created_seq",
    project
  ).map((row) => ({
    id: row.conflict_id,
    revision: row.revision,
    lots: JSON.parse(row.lot_ids) as string[],
    reasons: JSON.parse(row.reasons) as string[],
    merged_into: row.merged_into,
    branches: (JSON.parse(row.branches) as unknown[]).length,
  }));

const lotNames = (project: string) =>
  offlineRows<{ id: string; name: string; closed_at: string | null }>(
    offline,
    "SELECT id, name, closed_at FROM roadmap_lots WHERE project_key = ? ORDER BY id",
    project
  ).map((row) => [row.id, row.name, row.closed_at]);

const renameUpstream = (project: string, lotId: string, name: string) =>
  lotSql(offline, "UPDATE roadmap_lots SET name = ? WHERE project_key = ? AND id = ?", name, project, lotId);

test("an autonomous transfer is applied whole, and its retry returns the stored receipt although the lot moved since", async () => {
  const { project, lot, card } = await offlineProject("apply", ["a", "b"], [["x", "a", 1], ["y", "a", 2], ["z", "b", 1]]);
  const body = envelope(
    project,
    [lotEntry(project, lot("a")), lotEntry(project, lot("b"))],
    [renameLot(lot("a"), "renamed")],
    [moveCards([card("x")], lot("a"), lot("b")), { op: "place", lot_id: lot("b"), ids: [card("x")], at: "end" }]
  );

  const first = await mutate(body);

  expect([first.status, first.body.outcome, first.body.replayed], JSON.stringify(first.body)).toEqual([200, "applied", false]);
  expect(placesOf(offline, project)).toEqual([[card("x"), lot("b"), 2], [card("y"), lot("a"), 1], [card("z"), lot("b"), 1]]);
  expect(lotNames(project)).toEqual([[lot("a"), "renamed", null], [lot("b"), "lot", null]]);
  expect(first.body.lots!.map((state) => [state.lot_id, state.snapshot!.name, state.snapshot!.members])).toEqual([
    [lot("a"), "renamed", [card("y")]],
    [lot("b"), "lot", [card("x"), card("z")]],
  ]);
  expect(first.body.lots!.every((state) => state.upstream_rev > 0)).toBe(true);

  renameUpstream(project, lot("b"), "moved on");
  const retried = await mutate(body);

  expect(retried.body).toEqual({ ...first.body, replayed: true });
  const reused = await mutate({ ...body, meta: [renameLot(lot("a"), "other")] });
  expect([reused.status, reused.body.reason]).toEqual([409, "mutation_reused"]);
}, 30_000);

test("a transfer conflicting on one lot changes neither lot, and its replay moves nothing", async () => {
  const { project, lot, card } = await offlineProject("half", ["a", "b"], [["x", "a", 1], ["z", "b", 1]]);
  const lots = [lotEntry(project, lot("a")), lotEntry(project, lot("b"))];
  renameUpstream(project, lot("b"), "theirs");
  const before = placesOf(offline, project);
  const body = envelope(project, lots, [renameLot(lot("b"), "mine")], [moveCards([card("x")], lot("a"), lot("b"))]);

  const first = await mutate(body);

  expect([first.status, first.body.outcome, first.body.reasons]).toEqual([200, "conflict", ["name"]]);
  expect(placesOf(offline, project)).toEqual(before);
  expect(lotNames(project)).toEqual([[lot("a"), "lot", null], [lot("b"), "theirs", null]]);
  const recorded = conflictsOf(project);
  expect(recorded).toMatchObject([{ id: first.body.conflict_id, revision: 1, lots: [lot("a"), lot("b")], branches: 1 }]);

  const retried = await mutate(body);

  expect(retried.body).toEqual({ ...first.body, replayed: true });
  expect(conflictsOf(project)).toEqual(recorded);
  expect(receiptCount(offline, project)).toBe(1);
}, 30_000);

test("a change merged with an upstream change of another field keeps both", async () => {
  const { project, lot } = await offlineProject("merge", ["a"]);
  const lots = [lotEntry(project, lot("a"))];
  lotSql(offline, "UPDATE roadmap_lots SET color = 5 WHERE project_key = ?", project);

  const res = await mutate(envelope(project, lots, [renameLot(lot("a"), "mine")], []));

  expect([res.body.outcome, res.body.lots![0]!.snapshot!.name, res.body.lots![0]!.snapshot!.color]).toEqual(["merged", "mine", 5]);
}, 30_000);

test("a later mutation on a conflicted lot joins the conflict, and one tying two conflicts keeps the oldest", async () => {
  const { project, lot, card } = await offlineProject("tie", ["a", "b", "c"], [["x", "a", 1]]);
  for (const key of ["a", "b"]) {
    const lots = [lotEntry(project, lot(key))];
    renameUpstream(project, lot(key), "theirs");
    await mutate(envelope(project, lots, [renameLot(lot(key), "mine")], []));
  }
  const [older, newer] = conflictsOf(project);

  const joined = await mutate(envelope(project, [lotEntry(project, lot("b"))], [renameLot(lot("b"), "later")], []));

  expect([joined.body.outcome, joined.body.conflict_id]).toEqual(["conflict", newer!.id]);
  expect(lotNames(project)[1]).toEqual([lot("b"), "theirs", null]);
  const independent = await mutate(envelope(project, [lotEntry(project, lot("c"))], [renameLot(lot("c"), "free")], []));
  expect(independent.body.outcome).toBe("applied");

  const tying = await mutate(
    envelope(project, [lotEntry(project, lot("a")), lotEntry(project, lot("b"))], [], [moveCards([card("x")], lot("a"), lot("b"))])
  );

  expect(tying.body.conflict_id).toBe(older!.id);
  expect(conflictsOf(project)).toMatchObject([
    { id: older!.id, revision: 3, lots: [lot("a"), lot("b")], merged_into: null, branches: 4 },
    { id: newer!.id, revision: 2, merged_into: older!.id },
  ]);
  expect(indexedLots(project)).toEqual([
    [lot("a"), older!.id],
    [lot("b"), older!.id],
  ]);
}, 30_000);

test("a mutation on a purged lot id conflicts and creates nothing, a plain creation included", async () => {
  const { project, lot } = await offlineProject("purged", ["back"]);
  for (const key of ["gone", "back"]) {
    lotSql(
      offline,
      "INSERT INTO roadmap_lot_tombstones (project_key, lot_id, closed_at, final_queue_rev, deleted_at) VALUES (?, ?, '2026-01-02T00:00:00.000Z', 0, '2026-02-02T00:00:00.000Z')",
      project,
      lot(key)
    );
  }
  const create = { op: "create", lot_id: lot("gone"), name: "again", color: 1, created_by: "deck", created_at: "2026-01-01T00:00:00.000Z" };

  const created = await mutate(envelope(project, [lotEntry(project, lot("gone"), { kind: "new" })], [create], []));
  const restored = await mutate(envelope(project, [lotEntry(project, lot("back"))], [renameLot(lot("back"), "mine")], []));

  expect([created.body.reasons, restored.body.reasons]).toEqual([["purged"], ["purged"]]);
  expect(lotNames(project)).toEqual([[lot("back"), "lot", null]]);
}, 30_000);

test("a card moved upstream into an unlisted lot is not taken back, and its lot joins the conflict", async () => {
  const { project, lot, card } = await offlineProject("source", ["a", "c"], [["s", null, null]]);
  const lots = [lotEntry(project, lot("a"))];
  lotSql(offline, "UPDATE roadmap_items SET lot_id = ? WHERE id = ?", lot("c"), card("s"));

  const res = await mutate(envelope(project, lots, [], [moveCards([card("s")], null, lot("a"))]));

  expect([res.body.outcome, res.body.reasons]).toEqual(["conflict", ["source"]]);
  expect(placesOf(offline, project)).toEqual([[card("s"), lot("c"), null]]);
  expect(conflictsOf(project)[0]!.lots).toEqual([lot("a"), lot("c")]);
}, 30_000);

const openSend = (project: string, lotId: string, cardId: string) =>
  lotSql(
    offline,
    `INSERT INTO roadmap_lot_dispatched (project_key, lot_id, epoch, card_id, operator_id, operation_id, mode, target_peer_id, sent_at)
     VALUES (?, ?, 1, ?, 'operator', ?, 'direct', 'peer', '2026-01-03T00:00:00.000Z')`,
    project,
    lotId,
    cardId,
    `op-${cardId}-${lotId}`
  );

test("a mutation on a lot under an upstream execution becomes a conflict", async () => {
  const { project, lot } = await offlineProject("running", ["a"]);
  lotSql(
    offline,
    `INSERT INTO roadmap_lot_executions
       (project_key, lot_id, epoch, state, operator_id, group_id, run_ref, controller_ref, controller_peer_id, started_at)
     VALUES (?, ?, 1, 'running', 'operator', 'group', 'run', 'controller', 'peer', '2026-01-01T00:00:00.000Z')`,
    project,
    lot("a")
  );

  const res = await mutate(envelope(project, [lotEntry(project, lot("a"))], [renameLot(lot("a"), "mine")], []));

  expect([res.body.outcome, res.body.reasons]).toEqual(["conflict", ["open_execution"]]);
  expect(lotNames(project)).toEqual([[lot("a"), "lot", null]]);
}, 30_000);

test("a closure facing an open upstream send, and a card leaving with one, become conflicts", async () => {
  const { project, lot, card } = await offlineProject("sent", ["a", "b"], [["x", null, null], ["y", "b", 1]]);
  openSend(project, lot("a"), card("x"));
  openSend(project, lot("b"), card("y"));

  const closing = await mutate(envelope(project, [lotEntry(project, lot("a"))], [closeLot(lot("a"))], []));
  const leaving = await mutate(envelope(project, [lotEntry(project, lot("b"))], [], [moveCards([card("y")], lot("b"), null)]));

  expect([closing.body.reasons, leaving.body.reasons]).toEqual([["open_send"], ["open_send"]]);
  expect(lotNames(project).map(([, , closedAt]) => closedAt)).toEqual([null, null]);
  expect(placesOf(offline, project)[1]).toEqual([card("y"), lot("b"), 1]);
}, 30_000);

test("a card another holder locks upstream does not move", async () => {
  const { project, lot, card } = await offlineProject("locked", ["a"], [["x", "a", 1]]);
  const lots = [lotEntry(project, lot("a"))];
  lotSql(offline, "UPDATE roadmap_items SET locked = 1, locked_by = 'holder' WHERE id = ?", card("x"));

  const res = await mutate(envelope(project, lots, [], [moveCards([card("x")], lot("a"), null)]));

  expect([res.body.outcome, res.body.reasons]).toEqual(["conflict", ["locked"]]);
  expect(placesOf(offline, project)).toEqual([[card("x"), lot("a"), 1]]);
}, 30_000);

test("a directive entering a named lot, an unknown card and a mutation its bases contradict write nothing", async () => {
  const { project, lot, card } = await offlineProject("integrity", ["a", "b"], [["x", "a", 1]]);
  await post(`${offline.url}/roadmap/sync/push`, {
    replica_id: R1,
    item: pushItem({ id: card("directive"), project_key: project, kind: "directive", directive: "clear" }),
    expected_content_rev: null,
  });
  const lots = [lotEntry(project, lot("a"))];
  const both = [lotEntry(project, lot("a")), lotEntry(project, lot("b"))];

  const refused = [
    await mutate(envelope(project, lots, [], [moveCards([card("directive")], null, lot("a"))])),
    await mutate(envelope(project, lots, [], [moveCards([card("missing")], null, lot("a"))])),
    await mutate(envelope(project, both, [], [moveCards([card("x")], lot("b"), lot("a"))])),
    await mutate({ ...envelope(project, lots, [renameLot(lot("a"), "mine")], []), expected_queue_rev: 0 }),
  ];

  expect(refused.map((res) => [res.status, res.body.code])).toEqual([
    [400, "lot_directive"],
    [404, "lot_unknown_card"],
    [400, "lot_delta_invalid"],
    [400, "lot_delta_invalid"],
  ]);
  expect([receiptCount(offline, project), conflictsOf(project)]).toEqual([0, []]);
}, 30_000);

test("with the offline flag off a version 3 envelope is refused as before", async () => {
  const project = queueProject("v3-flag-off");

  const res = await post<MutationBody>(
    `${shared.url}/roadmap/sync/queue-delta`,
    envelope(project, [{ lot_id: "any-lot", base: null, execution_refs: [] }], [renameLot("any-lot", "x")], [])
  );

  expect([res.status, res.body]).toEqual([400, { error: "version must be 2 for an envelope that carries one" }]);
  expect(receiptCount(shared, project)).toBe(0);
}, 30_000);

test("an unknown base conflicts without writing, and a default rank needs its current revision", async () => {
  const { project, lot, card } = await offlineProject("bases", ["a", "b"], [["x", "a", 1], ["d", "default", 1]]);
  const unknown = await mutate(envelope(project, [lotEntry(project, lot("b"), null)], [renameLot(lot("b"), "mine")], []));
  expect(unknown.body.reasons).toEqual(["unknown_base"]);

  const reorder = (rev: number) =>
    envelope(
      project,
      [lotEntry(project, lot("a")), { lot_id: "default", expected_queue_rev: rev }],
      [],
      [moveCards([card("x")], lot("a"), "default"), { op: "place", lot_id: "default", ids: [card("x")], at: "start" }]
    );
  const current = lotRev(offline, project, "default");
  const stale = await mutate(reorder(current + 1));
  expect([stale.body.reasons, conflictsOf(project)[1]!.lots]).toEqual([["default_queue"], [lot("a")]]);

  lotSql(offline, "UPDATE roadmap_sync_conflicts SET merged_into = 'settled' WHERE project_key = ?", project);
  const applied = await mutate(reorder(current));

  expect([applied.body.outcome, applied.body.default_queue_rev! > current]).toEqual(["applied", true]);
  expect(placesOf(offline, project)).toEqual([[card("d"), "default", 2], [card("x"), "default", 1]]);
}, 30_000);

test("a closure resting on an execution of an ambiguous fact is refused, an unrelated change is not", async () => {
  const { project, lot } = await offlineProject("ambiguous", ["clear", "doubt"]);
  const run = (key: string): LotFact => ({
    ...factIdentity(project, `ambiguous-start-${key}`),
    lot_id: lot(key),
    execution_ref: `run-${key}`,
    kind: "start",
    frontier: { seen_facts: [], accepted_closed_predecessors: [] },
    payload: { epoch: 1 },
  });
  await pushFacts(offline, [run("clear"), run("doubt")]);
  await pushFacts(offline, [{ ...run("doubt"), payload: { epoch: 2 } } as LotFact]);
  const closing = (key: string) =>
    envelope(project, [lotEntry(project, lot(key), seenLot(project, lot(key)), [`run-${key}`])], [closeLot(lot(key))], []);

  const renamed = await mutate(envelope(project, [lotEntry(project, lot("doubt"))], [renameLot(lot("doubt"), "free")], []));
  const [clear, doubt] = [await mutate(closing("clear")), await mutate(closing("doubt"))];

  expect([renamed.body.outcome, clear.body.outcome, doubt.body.reasons]).toEqual(["merged", "applied", ["fact_provenance"]]);
  expect(lotNames(project)[1]).toEqual([lot("doubt"), "free", null]);
}, 30_000);

test("a lot made offline keeps its creator, shows it as relayed, and takes a base built from either", async () => {
  const { project, lot } = await offlineProject("creator", []);
  const create = { op: "create", lot_id: lot("made"), name: "made", color: 2, created_by: "deck", created_at: "2026-01-05T00:00:00.000Z" };

  const made = await mutate(envelope(project, [lotEntry(project, lot("made"), { kind: "new" })], [create], []));

  const shown = made.body.lots![0]!.snapshot!.created_by;
  expect(shown).toMatch(/^via:.+:deck$/);
  const stored = () =>
    offlineRows<{ created_by: string }>(offline, "SELECT created_by FROM roadmap_lots WHERE project_key = ?", project)[0]!.created_by;
  expect(stored()).toBe("deck");
  const listed = await post<{ lots: RoadmapLot[] }>(`${offline.url}/roadmap/lot/list`, { project_key: project });
  const pulled = (await pullPastCards(offline)).body.lots!.filter((entry) => entry.project_key === project);
  expect([listed.body.lots[0]!.created_by, pulled[0]!.created_by]).toEqual([shown, shown]);

  for (const [name, base] of [
    ["from the answer", { kind: "known", upstream_rev: 1, snapshot: made.body.lots![0]!.snapshot! }],
    ["from the stored row", null],
  ] as const) {
    const res = await mutate(
      envelope(project, [lotEntry(project, lot("made"), base ?? seenLot(project, lot("made")))], [renameLot(lot("made"), name)], [])
    );
    expect([name, res.body.outcome]).toEqual([name, "applied"]);
  }
  expect(stored()).toBe("deck");

  lotSql(offline, "DELETE FROM roadmap_lots WHERE project_key = ?", project);
  lotSql(
    offline,
    "INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at, color) VALUES (?, ?, 'imported', 'deck', '2026-03-01T00:00:00.000Z', NULL, 0)",
    project,
    lot("made")
  );
  const relisted = await post<{ lots: RoadmapLot[] }>(`${offline.url}/roadmap/lot/list`, { project_key: project });
  expect(relisted.body.lots[0]!.created_by).toBe("deck");
}, 30_000);

test("an expired closed lot an open conflict names is not purged", async () => {
  const { project, lot } = await offlineProject("kept", ["merged", "plain", "resolved"]);
  lotSql(offline, "UPDATE roadmap_lots SET closed_at = '2000-01-01T00:00:00.000Z', color = NULL WHERE project_key = ?", project);
  for (const key of ["merged", "resolved"]) {
    lotSql(
      offline,
      `INSERT INTO roadmap_sync_conflicts (conflict_id, project_key, revision, lot_ids, card_ids, bases, branches, reasons)
       VALUES (?, ?, 1, ?, '[]', '[]', '[]', '["name"]')`,
      `kept-${key}`,
      project,
      JSON.stringify([lot(key)])
    );
    lotSql(
      offline,
      "INSERT INTO roadmap_sync_conflict_lots (project_key, lot_id, conflict_id) VALUES (?, ?, ?)",
      project,
      lot(key),
      `kept-${key}`
    );
  }
  const sweep = async () => {
    await fetch(`${offline.url}/admin/purge-messages`, { headers: { authorization: `Bearer ${TOKEN}` } });
    return lotNames(project).map(([id]) => id);
  };

  expect(await sweep()).toEqual([lot("merged"), lot("resolved")]);
  lotSql(offline, "UPDATE roadmap_sync_conflicts SET merged_into = 'other' WHERE conflict_id = 'kept-merged'");
  expect(await sweep()).toEqual([lot("resolved")]);
  lotSql(offline, "UPDATE roadmap_sync_conflicts SET resolution_id = 'settled' WHERE conflict_id = 'kept-resolved'");
  expect(await sweep()).toEqual([]);
}, 30_000);

const indexedLots = (project: string) =>
  offlineRows<{ lot_id: string; conflict_id: string }>(
    offline,
    "SELECT lot_id, conflict_id FROM roadmap_sync_conflict_lots WHERE project_key = ? ORDER BY lot_id, conflict_id",
    project
  ).map((row) => [row.lot_id, row.conflict_id]);

const conflictCounts = async () =>
  (await post<RoadmapSyncStatus>(`${offline.url}/roadmap/sync/status`, {})).body.lot_conflicts!;

/** A rename of a lot sent with an unknown base, which conflicts whatever the lot holds. */
const unseen = (project: string, lotIds: string[], replica_id = R1) =>
  mutate({
    ...envelope(
      project,
      lotIds.map((id) => lotEntry(project, id, null)),
      lotIds.map((id) => renameLot(id, "mine")),
      []
    ),
    replica_id,
  });

test("an upstream opens 32 shape conflicts per relaying replica and 64 per project, and only a creation is refused", async () => {
  const project = queueProject("shape-bound");
  const open = (n: number, replica?: string) => unseen(project, [`shape-${n}`], replica);
  const before = await conflictCounts();
  for (let i = 0; i < 32; i += 1) expect((await open(i)).body.outcome).toBe("conflict");
  const full = conflictsOf(project);

  const refused = await open(32);

  expect([refused.status, refused.body.code]).toEqual([409, "lot_conflict_full"]);
  expect([conflictsOf(project), receiptCount(offline, project), indexedLots(project).length]).toEqual([full, 32, 32]);
  expect((await open(0)).body.conflict_id).toBe(full[0]!.id);
  expect((await unseen(project, ["shape-1", "shape-2"])).body.conflict_id).toBe(full[1]!.id);
  expect((await open(32)).body.outcome).toBe("conflict");
  expect((await open(33)).status).toBe(409);
  expect((await open(3, R2)).body.conflict_id).toBe(full[3]!.id);
  expect((await open(33)).status).toBe(409);

  for (let i = 100; i < 132; i += 1) expect((await open(i, R2)).body.outcome).toBe("conflict");
  const over = await open(200, "replica-three");
  expect([over.status, over.body.code]).toEqual([409, "lot_conflict_full"]);
  expect((await open(100, "replica-three")).body.outcome).toBe("conflict");

  lotSql(offline, "UPDATE roadmap_sync_conflicts SET resolution_id = 'settled' WHERE conflict_id = ?", full[0]!.id);
  const reopened = await open(0, "replica-three");
  expect([reopened.body.outcome, reopened.body.conflict_id === full[0]!.id]).toEqual(["conflict", false]);

  const after = await conflictCounts();
  expect([after.open_shape - before.open_shape, after.refused - before.refused]).toEqual([64, 4]);
}, 60_000);

/** A fact and a copy of it with another content: pushing both opens its provenance conflict. */
const twice = (project: string, id: string, lot_id = "fact-lot"): LotFact[] => [
  { ...sendFact(project, id), lot_id },
  { ...sendFact(project, id, "another-card"), lot_id },
];

test("a lot holds 16 open fact conflicts at most, and the batch opening one more is refused whole", async () => {
  const project = queueProject("fact-bound-lot");
  const filled = await pushFacts(offline, Array.from({ length: 15 }, (_, i) => twice(project, `per-lot-${i}`)).flat());
  expect([filled.status, filled.body.diverged?.length]).toEqual([200, 15]);
  const before = await conflictCounts();

  const batch = await pushFacts(offline, [...twice(project, "per-lot-15"), ...twice(project, "per-lot-16")]);

  expect([batch.status, batch.body.code, batch.body.fact_index]).toEqual([409, "lot_conflict_full", 3]);
  expect([factCount(offline, project), indexedLots(project).length]).toEqual([15, 15]);
  expect((await pushFacts(offline, twice(project, "per-lot-15"))).status).toBe(200);
  expect((await pushFacts(offline, [sendFact(project, "per-lot-0", "third-card")])).body.diverged?.length).toBe(1);
  expect((await pushFacts(offline, twice(project, "per-lot-other", "other-lot"))).status).toBe(200);
  const [held, copy] = twice(project, "per-lot-cross", "other-lot");
  await pushFacts(offline, [held]);
  expect((await pushFacts(offline, [{ ...copy!, lot_id: "fact-lot" }])).status).toBe(409);

  lotSql(offline, "UPDATE roadmap_sync_conflicts SET resolution_id = 'settled' WHERE conflict_id = 'fact:per-lot-0'");
  expect((await pushFacts(offline, twice(project, "per-lot-16"))).status).toBe(200);
  const reopening = await pushFacts(offline, [{ ...sendFact(project, "per-lot-0", "fourth-card") }]);
  expect([reopening.status, reopening.body.code, reopening.body.fact_index]).toEqual([409, "lot_conflict_full", 0]);
  expect((await conflictCounts()).refused - before.refused).toBe(3);
}, 60_000);

test("a project holds 256 open fact conflicts at most, whatever the lots", async () => {
  const project = queueProject("fact-bound-project");
  const pairs = Array.from({ length: 256 }, (_, i) => twice(project, `per-project-${i}`, `crowd-${i % 16}`));
  const before = await conflictCounts();
  for (const half of [pairs.slice(0, 128), pairs.slice(128)]) {
    expect((await pushFacts(offline, half.flat())).status).toBe(200);
  }

  const over = await pushFacts(offline, twice(project, "per-project-over", "crowd-free"));

  expect([over.status, over.body.code, over.body.fact_index]).toEqual([409, "lot_conflict_full", 1]);
  expect(factCount(offline, project)).toBe(256);
  expect((await pushFacts(offline, [sendFact(project, "per-project-0", "third-card")])).status).toBe(200);
  expect((await conflictCounts()).open_fact - before.open_fact).toBe(256);
}, 60_000);

test("a resolved provenance conflict no longer makes its execution ambiguous", async () => {
  const { project, lot } = await offlineProject("settled", ["a"]);
  const run: LotFact = {
    ...factIdentity(project, "settled-start"),
    lot_id: lot("a"),
    execution_ref: "settled-run",
    kind: "start",
    frontier: { seen_facts: [], accepted_closed_predecessors: [] },
    payload: { epoch: 1 },
  };
  await pushFacts(offline, [run]);
  await pushFacts(offline, [{ ...run, payload: { epoch: 2 } } as LotFact]);
  lotSql(offline, "UPDATE roadmap_sync_conflicts SET resolution_id = 'settled' WHERE conflict_id = 'fact:settled-start'");

  const closed = await mutate(
    envelope(project, [lotEntry(project, lot("a"), seenLot(project, lot("a")), ["settled-run"])], [closeLot(lot("a"))], [])
  );

  expect(closed.body.outcome).toBe("applied");
}, 30_000);

test("a copy not held yet reopens a resolved provenance conflict, a replayed one does not", async () => {
  const { project, lot } = await offlineProject("reopen", ["a"]);
  const run: LotFact = {
    ...factIdentity(project, "reopen-start"),
    lot_id: lot("a"),
    execution_ref: "reopen-run",
    kind: "start",
    frontier: { seen_facts: [], accepted_closed_predecessors: [] },
    payload: { epoch: 1 },
  };
  const second = { ...run, payload: { epoch: 2 } } as LotFact;
  const third = { ...run, execution_ref: "reopen-run-late", payload: { epoch: 3 } } as LotFact;
  await pushFacts(offline, [run]);
  await pushFacts(offline, [second]);
  const resolution = () =>
    offlineRows<{ resolution_id: string | null }>(
      offline,
      "SELECT resolution_id FROM roadmap_sync_conflicts WHERE conflict_id = 'fact:reopen-start'"
    )[0]!.resolution_id;
  lotSql(offline, "UPDATE roadmap_sync_conflicts SET resolution_id = 'settled' WHERE conflict_id = 'fact:reopen-start'");

  await pushFacts(offline, [second]);
  expect(resolution()).toBe("settled");
  await pushFacts(offline, [third]);
  expect(resolution()).toBe(null);

  // The base already saw the first run: only the run named by the late copy is new and doubtful.
  const base = seenLot(project, lot("a"));
  const closed = await mutate(
    envelope(
      project,
      [
        lotEntry(project, lot("a"), { ...base, snapshot: { ...base.snapshot, execution_refs: ["reopen-run"] } }, [
          "reopen-run",
          "reopen-run-late",
        ]),
      ],
      [closeLot(lot("a"))],
      []
    )
  );
  expect(closed.body.reasons).toEqual(["fact_provenance"]);
}, 30_000);

/** The stored sizes of the shape conflicts of a project, beside what their branches measure. */
const conflictSizes = (project: string) =>
  offlineRows<{ branch_count: number; branch_bytes: number; measured: number; branches: string }>(
    offline,
    `SELECT branch_count, branch_bytes, length(CAST(branches AS BLOB)) AS measured, branches
       FROM roadmap_sync_conflicts WHERE project_key = ? ORDER BY created_seq`,
    project
  );

/**
 * Rewrites the branches of a project's conflicts with the trigger deriving from them set aside: the only way
 * to store unreadable ones, which a broker then answers 500 to if it loads them.
 */
function overwriteBranches(project: string, branches: string): void {
  const db = openBrokerDb(offline.dbPath);
  try {
    const { sql } = db.query("SELECT sql FROM sqlite_master WHERE name = 'roadmap_sync_conflict_derived_au'").get() as {
      sql: string;
    };
    db.run("DROP TRIGGER roadmap_sync_conflict_derived_au");
    db.run("UPDATE roadmap_sync_conflicts SET branches = ? WHERE project_key = ?", [branches, project]);
    db.run(sql);
  } finally {
    db.close();
  }
}

test("a join past a bound is refused on the stored sizes, before any conflict is loaded", async () => {
  const { project, lot } = await offlineProject("sizes", ["a"]);
  const stale = [lotEntry(project, lot("a"))];
  renameUpstream(project, lot("a"), "theirs");
  const push = () => mutate(envelope(project, stale, [renameLot(lot("a"), "mine")], []));
  await push();
  const first = conflictSizes(project)[0]!;
  expect([first.branch_count, first.branch_bytes]).toEqual([1, first.measured]);
  const branch = first.measured - 2;
  const stored = (count: number, bytes: number) =>
    lotSql(
      offline,
      "UPDATE roadmap_sync_conflicts SET branch_count = ?, branch_bytes = ? WHERE project_key = ?",
      count,
      bytes,
      project
    );

  overwriteBranches(project, "unreadable");
  stored(16, 100);
  const full = await push();
  overwriteBranches(project, first.branches);
  stored(1, 4_194_304 - branch);
  const heavy = await push();
  expect([full.status, full.body.code, heavy.status, heavy.body.code]).toEqual([
    409,
    "lot_conflict_full",
    409,
    "lot_conflict_full",
  ]);

  stored(1, 4_194_303 - branch);
  expect((await push()).body.outcome).toBe("conflict");
  const joined = conflictSizes(project)[0]!;
  expect([joined.branch_count, joined.branch_bytes]).toEqual([2, joined.measured]);
}, 30_000);

test("the database derives the sizes and executions of a conflict rewritten in as many bytes", async () => {
  const { project, lot } = await offlineProject("derived", ["facts", "shape"]);
  const stale = [lotEntry(project, lot("shape"))];
  renameUpstream(project, lot("shape"), "theirs");
  const push = () => mutate(envelope(project, stale, [renameLot(lot("shape"), "mine")], []));
  await push();
  const bytes = conflictSizes(project)[0]!.measured;
  const sixteen = (pad: number) => JSON.stringify([{ pad: "x".repeat(pad) }, ...Array(15).fill({})]);

  lotSql(
    offline,
    "UPDATE roadmap_sync_conflicts SET branches = ? WHERE project_key = ?",
    sixteen(bytes - sixteen(0).length),
    project
  );

  const rewritten = conflictSizes(project)[0]!;
  expect([rewritten.branch_count, rewritten.branch_bytes]).toEqual([16, bytes]);
  expect((await push()).body.code).toBe("lot_conflict_full");

  const run: LotFact = {
    ...factIdentity(project, "derived-start"),
    lot_id: lot("facts"),
    execution_ref: "derived-run",
    kind: "start",
    frontier: { seen_facts: [], accepted_closed_predecessors: [] },
    payload: { epoch: 1 },
  };
  await pushFacts(offline, [run]);
  await pushFacts(offline, [{ ...run, payload: { epoch: 2 } } as LotFact]);
  lotSql(
    offline,
    "UPDATE roadmap_sync_conflicts SET branches = replace(branches, 'derived-run', 'derived-ran') WHERE conflict_id = 'fact:derived-start'"
  );
  const base = seenLot(project, lot("facts"));
  const closed = await mutate(
    envelope(
      project,
      [
        lotEntry(project, lot("facts"), { ...base, snapshot: { ...base.snapshot, execution_refs: ["derived-run"] } }, [
          "derived-ran",
          "derived-run",
        ]),
      ],
      [closeLot(lot("facts"))],
      []
    )
  );
  expect(closed.body.reasons).toEqual(["fact_provenance"]);
}, 30_000);

test("rename and close answer the relayed creator of a lot, and the export keeps the canonical one", async () => {
  const { project, lot } = await offlineProject("shown", []);
  const create = { op: "create", lot_id: lot("made"), name: "made", color: 2, created_by: "deck", created_at: "2026-01-05T00:00:00.000Z" };
  const made = await mutate(envelope(project, [lotEntry(project, lot("made"), { kind: "new" })], [create], []));
  const shown = made.body.lots![0]!.snapshot!.created_by;
  const write = async (route: string, extra: Record<string, unknown> = {}) =>
    post<{ lot: RoadmapLot }>(
      `${offline.url}/roadmap/lot/${route}`,
      await lotAuthored(offline, `/roadmap/lot/${route}`, { project_key: project, lot_id: lot("made"), ...extra })
    );

  const renamed = await write("rename", { name: "renamed" });
  const closed = await write("close");

  expect(shown).toMatch(/^via:.+:deck$/);
  expect([renamed.body.lot?.created_by, closed.body.lot?.created_by]).toEqual([shown, shown]);
  const exported = await fetch(`${offline.url}/roadmap/export?project_key=${encodeURIComponent(project)}`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  expect(((await exported.json()) as { lots: RoadmapLot[] }).lots.map((entry) => entry.created_by)).toEqual(["deck"]);
}, 30_000);

const brokerCursors = () =>
  offlineRows<{
    since_rev: number;
    facts_since: number;
    conflicts_since: number;
    tombstones_since: number;
    lot_states_since: number;
  }>(
    offline,
    `SELECT (SELECT COALESCE(MAX(rev), 0) FROM roadmap_items) AS since_rev,
            (SELECT COALESCE(MAX(change_seq), 0) FROM roadmap_lot_sync_state) AS lot_states_since,
            (SELECT COALESCE(MAX(seq), 0) FROM roadmap_lot_facts) AS facts_since,
            (SELECT COALESCE(MAX(change_seq), 0) FROM roadmap_sync_conflicts) AS conflicts_since,
            (SELECT COALESCE(MAX(seq), 0) FROM roadmap_lot_tombstones) AS tombstones_since`
  )[0]!;

const pullLots = (cursors: Record<string, unknown>) =>
  post<RoadmapSyncPullResponse & { error?: string }>(`${offline.url}/roadmap/sync/pull`, {
    replica_id: R1,
    lot_offline_protocol: 1,
    ...cursors,
  });

test("a pull for lots serves their revisions, conflicts without content and purged lots, each behind its cursor", async () => {
  const { project, lot } = await offlineProject("feed", ["live", "gone"]);
  const start = brokerCursors();
  await unseen(project, ["feed-x"]);
  await unseen(project, ["feed-y"]);

  const first = (await pullLots({ ...start, lot_states_since: 0 })).body;

  const [older, newer] = first.lot_conflicts!;
  expect(first.lot_conflicts!.map((entry) => [entry.state, entry.lot_ids, entry.revision])).toEqual([
    ["open", ["feed-x"], 1],
    ["open", ["feed-y"], 1],
  ]);
  expect(Object.keys(older!).sort()).toEqual(
    ["card_ids", "conflict_id", "lot_ids", "merged_into", "project_key", "reasons", "resolution_id", "revision", "state"]
  );
  const health = (await (await fetch(`${offline.url}/health`)).json()) as { atomic_dispatch: { broker_id: string } };
  expect([first.broker_id, first.snapshot_complete]).toEqual([health.atomic_dispatch.broker_id, true]);
  const revision = offlineRows<{ coordination_rev: number }>(
    offline,
    "SELECT coordination_rev FROM roadmap_lot_sync_state WHERE project_key = ? AND lot_id = ?",
    project,
    lot("live")
  )[0]!.coordination_rev;
  expect(first.lot_states!.filter((state) => state.project_key === project)).toEqual([
    { project_key: project, lot_id: lot("live"), upstream_rev: revision },
    { project_key: project, lot_id: lot("gone"), upstream_rev: revision },
  ]);

  const next = { ...start, conflicts_since: first.conflicts_next! };
  const quiet = (await pullLots(next)).body;
  expect([quiet.lot_conflicts, quiet.conflicts_next]).toEqual([[], first.conflicts_next]);

  await unseen(project, ["feed-x", "feed-y"]);
  const merged = (await pullLots(next)).body;
  expect(merged.lot_conflicts!.map((entry) => [entry.conflict_id, entry.state, entry.merged_into, entry.revision])).toEqual(
    expect.arrayContaining([
      [older!.conflict_id, "open", null, 2],
      [newer!.conflict_id, "merged", older!.conflict_id, 1],
    ])
  );
  lotSql(offline, "UPDATE roadmap_sync_conflicts SET resolution_id = 'settled' WHERE conflict_id = ?", older!.conflict_id);
  const resolved = (await pullLots({ ...start, conflicts_since: merged.conflicts_next! })).body;
  expect(resolved.lot_conflicts!.map((entry) => [entry.conflict_id, entry.state, entry.resolution_id])).toEqual([
    [older!.conflict_id, "resolved", "settled"],
  ]);

  const purge = () => {
    lotSql(offline, "UPDATE roadmap_lots SET closed_at = '2026-01-02T00:00:00.000Z' WHERE project_key = ? AND id = ?", project, lot("gone"));
    lotSql(offline, "DELETE FROM roadmap_lots WHERE project_key = ? AND id = ?", project, lot("gone"));
  };
  purge();
  const purged = (await pullLots(start)).body;
  expect(purged.tombstones).toEqual([
    { project_key: project, lot_id: lot("gone"), closed_at: "2026-01-02T00:00:00.000Z", final_queue_rev: 0 },
  ]);
  const after = { ...start, tombstones_since: purged.tombstones_next! };
  expect((await pullLots(after)).body.tombstones).toEqual([]);
  lotSql(
    offline,
    "INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at, color) VALUES (?, ?, 'back', 'deck', '2026-01-01T00:00:00.000Z', NULL, 0)",
    project,
    lot("gone")
  );
  purge();
  expect((await pullLots(after)).body.tombstones!.map((entry) => entry.lot_id)).toEqual([lot("gone")]);
}, 30_000);

test("a pull is a complete snapshot only when its card, fact, conflict and tombstone pages are all the last", async () => {
  const project = queueProject("snapshot");
  await seedQueue(offline, project, [["snapshot-card", null]]);
  const complete = async (cursors: Record<string, unknown>) => (await pullLots(cursors)).body.snapshot_complete;
  const end = brokerCursors();
  expect([await complete(end), await complete({ ...end, since_rev: end.since_rev - 1, limit: 1 })]).toEqual([true, false]);

  for (const [from, to] of [[0, 250], [250, 500]] as const) {
    await pushFacts(
      offline,
      Array.from({ length: to - from }, (_, i) => ({
        ...sendFact(project, `snapshot-fact-${from + i}`),
        lot_id: `snapshot-lot-${(from + i) % 5}`,
      }))
    );
  }
  expect([await complete(end), await complete({ ...end, facts_since: end.facts_since + 1 })]).toEqual([false, true]);

  const beforeConflicts = brokerCursors();
  for (let i = 0; i < 32; i += 1) await unseen(project, [`snapshot-${i}`]);
  for (let i = 32; i < 64; i += 1) await unseen(project, [`snapshot-${i}`], R2);
  const full = (await pullLots(beforeConflicts)).body;
  expect([full.lot_conflicts!.length, full.snapshot_complete]).toEqual([64, false]);
  expect(await complete({ ...beforeConflicts, conflicts_since: full.conflicts_next! })).toBe(true);

  const beforePurge = brokerCursors();
  lotSql(
    offline,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
     INSERT INTO roadmap_lot_tombstones (project_key, lot_id, closed_at, final_queue_rev, deleted_at, seq)
     SELECT ?, 'snapshot-purged-' || i, '2026-01-02T00:00:00.000Z', 0, '2026-02-02T00:00:00.000Z', ? + i FROM n`,
    project,
    beforePurge.tombstones_since
  );
  const heavy = (await pullLots(beforePurge)).body;
  expect([heavy.tombstones!.length, heavy.snapshot_complete]).toEqual([500, false]);
  expect(await complete({ ...beforePurge, tombstones_since: heavy.tombstones_next! })).toBe(true);
}, 60_000);

/** An open conflict whose summary measures `bytes`: its card list plus two empty lists of two bytes each. */
function seedSummary(project: string, conflict_id: string, bytes: number): void {
  lotSql(
    offline,
    `INSERT INTO roadmap_sync_conflicts (conflict_id, project_key, revision, lot_ids, card_ids, bases, branches, reasons)
     VALUES (?, ?, 1, '[]', ?, '[]', '[]', '[]')`,
    conflict_id,
    project,
    JSON.stringify(["c".repeat(bytes - 8)])
  );
}

test("the open conflicts of a project are listed in pages bounded as a pull's, resumed without loss", async () => {
  const project = queueProject("list-pages");
  seedSummary(project, "list-first", 2_097_152);
  seedSummary(project, "list-settled", 100);
  lotSql(offline, "UPDATE roadmap_sync_conflicts SET resolution_id = 'settled' WHERE conflict_id = 'list-settled'");
  seedSummary(queueProject("list-elsewhere"), "list-elsewhere", 100);
  seedSummary(project, "list-second", 2_097_152);
  seedSummary(project, "list-third", 100);
  const list = (extra: Record<string, unknown> = {}) =>
    readConflicts(offline, { project_key: project, lot_offline_protocol: 1, ...extra });

  const pages: [string[], boolean | undefined][] = [];
  let conflicts_since: number | undefined;
  for (let i = 0; i < 3; i += 1) {
    const { body } = await list(conflicts_since === undefined ? {} : { conflicts_since });
    pages.push([body.lot_conflicts!.map((entry) => entry.conflict_id), body.complete]);
    conflicts_since = body.conflicts_next;
  }

  expect(pages).toEqual([
    [["list-first", "list-second"], false],
    [["list-third"], true],
    [[], true],
  ]);
  expect((await list({ conflicts_since: -1 })).status).toBe(400);
}, 30_000);

test("a page of conflict summaries is cut at 4194304 bytes of stored lists, keeps one at least and loses none", async () => {
  const project = queueProject("page-bytes");
  let cursors = brokerCursors();
  const seed = (conflict_id: string, bytes: number) => seedSummary(project, conflict_id, bytes);
  seed("page-oversized", 4_194_305);
  seed("page-half", 2_097_152);
  seed("page-other-half", 2_097_152);
  seed("page-last", 100);

  const pages: [string[], boolean | undefined][] = [];
  for (let i = 0; i < 4; i += 1) {
    const { body } = await pullLots(cursors);
    pages.push([body.lot_conflicts!.map((entry) => entry.conflict_id), body.snapshot_complete]);
    cursors = { ...cursors, conflicts_since: body.conflicts_next! };
  }

  expect(pages).toEqual([
    [["page-oversized"], false],
    [["page-half", "page-other-half"], false],
    [["page-last"], true],
    [[], true],
  ]);
}, 30_000);

const askHeads = (project: string, extra: Record<string, unknown> = {}) =>
  post<Record<string, unknown>>(`${offline.url}/roadmap/sync/conflicts`, {
    project_key: project,
    lot_offline_protocol: 1,
    lot_conflict_heads: true,
    ...extra,
  });

function seedHead(project: string, conflict_id: string, revision: number, cardIds: string, openedBy: string): void {
  lotSql(
    offline,
    `INSERT INTO roadmap_sync_conflicts
       (conflict_id, project_key, revision, lot_ids, card_ids, bases, branches, reasons, created_by_replica)
     VALUES (?, ?, ?, '["lot-a"]', ?, '[]', '[]', '[]', ?)`,
    conflict_id,
    project,
    revision,
    cardIds,
    openedBy
  );
}

const dropHeads = (project: string) => lotSql(offline, "DELETE FROM roadmap_sync_conflicts WHERE project_key = ?", project);

test("an upstream serves the heads of the open conflicts of one project, sorted by id, whatever their card lists", async () => {
  const project = queueProject("heads");
  const elsewhere = queueProject("heads-elsewhere");
  // Seeded against both the id order and the order the opening replica would give.
  seedHead(project, "heads-z", 4, '["card-a"]', "replica-a");
  seedHead(project, "fact:heads-held", 2, "[]", "replica-c");
  seedHead(project, "heads-a", 1, '["card-a"]', "replica-b");
  seedHead(project, "heads-merged", 1, "[]", "replica-a");
  seedHead(project, "heads-resolved", 1, "[]", "replica-a");
  seedHead(elsewhere, "heads-elsewhere", 1, "[]", "replica-a");
  lotSql(offline, "UPDATE roadmap_sync_conflicts SET merged_into = 'heads-a' WHERE conflict_id = 'heads-merged'");
  lotSql(offline, "UPDATE roadmap_sync_conflicts SET resolution_id = 'settled' WHERE conflict_id = 'heads-resolved'");
  try {
    const [first, again] = [await askHeads(project), await askHeads(project)];
    const none = await askHeads(queueProject("heads-none"));
    const [{ value: brokerId }] = offlineRows<{ value: string }>(
      offline,
      "SELECT value FROM roadmap_sync_meta WHERE key = 'broker_id'"
    ) as [{ value: string }];

    expect([first.status, first.body]).toEqual([
      200,
      {
        items: [],
        broker_id: brokerId,
        lot_conflict_heads: [
          { conflict_id: "fact:heads-held", revision: 2 },
          { conflict_id: "heads-a", revision: 1 },
          { conflict_id: "heads-z", revision: 4 },
        ],
        complete: true,
      },
    ]);
    expect(again.body).toEqual(first.body);
    expect(none.body).toEqual({ items: [], broker_id: brokerId, lot_conflict_heads: [], complete: true });
  } finally {
    dropHeads(project);
    dropHeads(elsewhere);
  }
}, 30_000);

test("an upstream serves 320 heads at most and says whether more conflicts stand open", async () => {
  const project = queueProject("heads-bound");
  const seed = (from: number, to: number) =>
    lotSql(
      offline,
      `WITH RECURSIVE n(i) AS (SELECT ? UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO roadmap_sync_conflicts (conflict_id, project_key, revision, lot_ids, card_ids, bases, branches, reasons)
       SELECT printf('heads-bound-%03d', i), ?, 1, '[]', '[]', '[]', '[]', '[]' FROM n`,
      from,
      to,
      project
    );
  const read = async () => {
    const { body } = await askHeads(project);
    const heads = body.lot_conflict_heads as { conflict_id: string }[];
    return [heads.length, heads.at(-1)!.conflict_id, body.complete];
  };
  try {
    seed(0, 319);
    const full = await read();
    seed(320, 320);
    const over = await read();

    expect([full, over]).toEqual([
      [320, "heads-bound-319", true],
      [320, "heads-bound-319", false],
    ]);
  } finally {
    dropHeads(project);
  }
}, 30_000);

test("a request for heads is a boolean true alone, and false asks for the pages", async () => {
  const project = queueProject("heads-asked");
  seedHead(project, "heads-asked", 1, "[]", "replica-a");
  try {
    const paged = await readConflicts(offline, { project_key: project, lot_offline_protocol: 1 });
    const declined = await askHeads(project, { lot_conflict_heads: false });
    const declinedFrom = await askHeads(project, { lot_conflict_heads: false, conflicts_since: 0 });

    expect([paged.status, paged.body.lot_conflicts!.map((c) => c.conflict_id), "lot_conflict_heads" in paged.body]).toEqual([
      200,
      ["heads-asked"],
      false,
    ]);
    expect([declined.body, declinedFrom.body]).toEqual([paged.body, paged.body] as never);
    for (const value of ["true", 1, 0, null, {}]) {
      const answer = await askHeads(project, { lot_conflict_heads: value });
      expect([value, answer.status, Object.keys(answer.body)]).toEqual([value, 400, ["error"]]);
    }
    for (const extra of [{ conflict_id: "heads-asked" }, { conflicts_since: 0 }]) {
      const answer = await askHeads(project, extra);
      expect([extra, answer.status, Object.keys(answer.body)]).toEqual([extra, 400, ["error"]]);
    }
    expect((await askHeads("")).status).toBe(400);
  } finally {
    dropHeads(project);
  }
}, 30_000);

const PAGED_LOTS = "github.com/vocsap/paged-lots";

const seedPagedLots = (prefix: string, count: number) =>
  lotSql(
    offline,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at)
     SELECT ?, printf('%s-%03d', ?, i), 'paged', 'deck', '2026-01-01T00:00:00.000Z' FROM n`,
    count,
    PAGED_LOTS,
    prefix
  );

const renamePagedLot = (id: string) =>
  lotSql(offline, "UPDATE roadmap_lots SET name = name || '.' WHERE project_key = ? AND id = ?", PAGED_LOTS, id);

const statesOf = (body: RoadmapSyncPullResponse) => body.lot_states!.map((state) => [state.lot_id, state.upstream_rev]);

const dropPagedLots = () => lotSql(offline, "DELETE FROM roadmap_lots WHERE project_key = ?", PAGED_LOTS);

test("a lot moved or made between two pages of lot states comes in that reading or the next", async () => {
  const start = brokerCursors();
  try {
    seedPagedLots("m", 502);
    const first = (await pullLots(start)).body;

    renamePagedLot("m-001");
    renamePagedLot("m-502");
    seedPagedLots("a", 1);
    const second = (
      await pullLots({ ...start, lot_states_since: first.lot_states_next, lot_states_high_water: first.lot_states_high_water })
    ).body;
    const next = (await pullLots({ ...start, lot_states_since: second.lot_states_next })).body;

    expect(statesOf(first)).toEqual(Array.from({ length: 500 }, (_, i) => [`m-${String(i + 1).padStart(3, "0")}`, 1]));
    expect([first.snapshot_complete, second.snapshot_complete, next.snapshot_complete]).toEqual([false, true, true]);
    // Only a complete page names the latest change, which tells whether lots moved while its reading went on.
    expect([
      first.lot_states_latest,
      second.lot_states_latest! > second.lot_states_high_water!,
      next.lot_states_latest === next.lot_states_high_water,
    ]).toEqual([undefined, true, true]);
    expect([statesOf(second), second.lot_states_next, second.lot_states_high_water]).toEqual([
      [["m-501", 1]],
      first.lot_states_high_water,
      first.lot_states_high_water,
    ]);
    expect(statesOf(next)).toEqual([
      ["m-001", 2],
      ["m-502", 2],
      ["a-001", 1],
    ]);
  } finally {
    dropPagedLots();
  }
}, 30_000);

test("a reading of lot states ends although more than a page of lots moves between its pages", async () => {
  const start = brokerCursors();
  try {
    seedPagedLots("m", 600);
    const pages: [number, boolean | undefined][] = [];
    let cursor: Record<string, unknown> = {};
    for (let i = 0; i < 4 && pages.at(-1)?.[1] !== true; i += 1) {
      const { body } = await pullLots({ ...start, ...cursor });
      pages.push([body.lot_states!.length, body.snapshot_complete]);
      cursor = { lot_states_since: body.lot_states_next, lot_states_high_water: body.lot_states_high_water };
      seedPagedLots(`w${i}`, 501);
    }

    expect(pages).toEqual([
      [500, false],
      [100, true],
    ]);
  } finally {
    dropPagedLots();
  }
}, 30_000);

test("an upstream with no configured token serves and receives nothing of offline lots", async () => {
  const project = queueProject("tokenless-lots");
  lotSql(
    openOffline,
    `INSERT INTO roadmap_sync_conflicts (conflict_id, project_key, revision, lot_ids, card_ids, bases, branches, reasons)
     VALUES ('tokenless-open', ?, 1, '[]', '[]', '[]', '[]', '[]')`,
    project
  );
  const ask = async (route: string, body: Record<string, unknown>) => {
    const res = await fetch(`${openOffline.url}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  for (const [route, body] of [
    ["/roadmap/sync/conflicts", { project_key: project, lot_offline_protocol: 1 }],
    ["/roadmap/sync/conflicts", { project_key: project, lot_offline_protocol: 1, conflict_id: "tokenless-open" }],
    ["/roadmap/sync/conflicts", { project_key: project, lot_offline_protocol: 1, lot_conflict_heads: true }],
    ["/roadmap/sync/pull", { replica_id: R1, since_rev: 0, lot_offline_protocol: 1 }],
    ["/roadmap/sync/push", { replica_id: R1, facts: [sendFact(project, "tokenless-fact")] }],
    ["/roadmap/sync/queue-delta", { replica_id: R1, project_key: project, mutation_id: "tokenless-mutation", version: 3 }],
  ] as const) {
    const answer = await ask(route, body);
    expect([route, answer.status, Object.keys(answer.body), String(answer.body.error).includes("broker_token")]).toEqual([
      route,
      403,
      ["error"],
      true,
    ]);
  }
  expect((await ask("/roadmap/sync/status", {})).body).toEqual({ mode: "local" });
  expect(factCount(openOffline, project)).toBe(0);
}, 30_000);

test("a pull refuses a malformed lot cursor, and reads none without the capability", async () => {
  for (const name of ["facts_since", "conflicts_since", "tombstones_since", "lot_states_since", "lot_states_high_water", "lot_revs_high_water"]) {
    for (const value of [-1, 1.5, "0", null]) {
      expect([name, value, (await pullLots({ since_rev: 0, [name]: value })).status]).toEqual([name, value, 400]);
    }
  }
  const malformedAfter: unknown[] = ["x", null, [], [PK], [1, "id"], [PK, 2], ["Upper/Case", "id"], [PK, "bad id"], [PK, "a", "b"]];
  for (const value of malformedAfter) {
    const asked = { since_rev: 0, lots_after: value };
    expect([value, (await pullLots({ ...asked, lot_pages: 1 })).status, (await pullLots(asked)).status]).toEqual([value, 400, 200]);
  }
  expect((await pullLots({ since_rev: 0, lot_pages: 1, lots_after: [PK, "a"] })).status).toBe(200);
  for (const value of malformedAfter) {
    const asked = { since_rev: 0, lot_revs_after: value };
    expect([value, (await pullLots({ ...asked, lot_revs_pages: 1 })).status, (await pullLots(asked)).status]).toEqual([
      value,
      400,
      200,
    ]);
  }
  for (const b of [shared, offline]) {
    const ignored = await pullPastCards(b, { ...(b === shared ? { lot_offline_protocol: 1 } : {}), lot_pages: 1, lots_after: "x" });
    expect([b === shared, ignored.status, "lots_next" in ignored.body]).toEqual([b === shared, 200, false]);
  }
  const plain = await pullPastCards(offline, { conflicts_since: -1 });
  expect([plain.status, "lot_conflicts" in plain.body, "snapshot_complete" in plain.body]).toEqual([200, false, false]);
  const off = await pullPastCards(shared, { lot_offline_protocol: 1 });
  const keys = ["items", "next_rev", "queue_revs", "lot_protocol", "lot_queue_revs", "lots"];
  expect([Object.keys(off.body), Object.keys(plain.body)]).toEqual([keys, [...keys, "lot_offline_protocol"]]);
}, 30_000);

type LotKey = [string, string];
const lotKeysOf = (lots: RoadmapLot[] | undefined): LotKey[] => (lots ?? []).map((lot) => [lot.project_key, lot.id]);

test("the lots of an offline pull come in pages of 500 behind lots_after, and the snapshot waits for the last", async () => {
  try {
    seedPagedLots("lp", 501);
    const stored = offlineRows<{ project_key: string; id: string }>(
      offline,
      "SELECT project_key, id FROM roadmap_lots ORDER BY project_key, id"
    ).map((lot): LotKey => [lot.project_key, lot.id]);
    expect(stored.length, "non-vacuity: more than a page of lots").toBeGreaterThan(500);

    const cursors = brokerCursors();
    const pages: RoadmapSyncPullResponse[] = [];
    let after: LotKey | undefined;
    for (let i = 0; i < 12; i += 1) {
      const { body } = await pullLots({ ...cursors, lot_pages: 1, ...(after ? { lots_after: after } : {}) });
      pages.push(body);
      if (body.snapshot_complete) break;
      after = body.lots_next;
    }

    const sizes = pages.map((page) => page.lots!.length);
    const expectedSizes = Array.from({ length: Math.floor(stored.length / 500) + 1 }, (_, i) =>
      Math.min(500, stored.length - i * 500)
    );
    expect(sizes).toEqual(expectedSizes);
    expect(pages.map((page) => page.snapshot_complete)).toEqual(pages.map((_, i) => i === pages.length - 1));
    expect(
      JSON.stringify(pages.flatMap((page) => lotKeysOf(page.lots))) === JSON.stringify(stored),
      "the pages list every lot once, by project then id"
    ).toBe(true);
    for (const page of pages.slice(0, -1)) {
      expect(page.lots_next, "a page is resumed from its last lot").toEqual(lotKeysOf(page.lots).at(-1));
    }

    const last = stored.at(-1)!;
    const past = (await pullLots({ ...cursors, lot_pages: 1, lots_after: last })).body;
    expect([past.lots, past.lots_next, past.snapshot_complete], "a continuation with no lot lists none").toEqual([
      undefined,
      undefined,
      true,
    ]);
  } finally {
    dropPagedLots();
  }
}, 60_000);

test("a lot made after a reading of lots began comes in the next reading, and the current one ends", async () => {
  const start = { ...brokerCursors(), lot_pages: 1 };
  try {
    seedPagedLots("hw", 501);
    lotSql(offline, "DELETE FROM roadmap_lot_sync_state WHERE project_key = ? AND lot_id = ?", PAGED_LOTS, "hw-002");
    const stored = offlineRows<{ project_key: string; id: string }>(
      offline,
      "SELECT project_key, id FROM roadmap_lots ORDER BY project_key, id"
    ).map((lot): LotKey => [lot.project_key, lot.id]);
    expect(stored.length, "non-vacuity: more than a page of lots").toBeGreaterThan(500);

    const first = (await pullLots(start)).body;
    seedPagedLots("hz", 1);
    const second = (
      await pullLots({
        ...start,
        lots_after: first.lots_next,
        lot_states_since: first.lot_states_next,
        lot_states_high_water: first.lot_states_high_water,
      })
    ).body;

    expect(lotKeysOf(first.lots)).toEqual(stored.slice(0, 500));
    expect(lotKeysOf(second.lots), "the reading lists the lots it began with, the mark included").toEqual(stored.slice(500));
    expect([first.snapshot_complete, second.snapshot_complete]).toEqual([false, true]);

    const listed: LotKey[] = [];
    let after: LotKey | undefined;
    for (let i = 0; i < 4; i += 1) {
      const { body } = await pullLots({ ...start, ...(after ? { lots_after: after } : {}) });
      listed.push(...lotKeysOf(body.lots));
      if (body.snapshot_complete) break;
      after = body.lots_next;
    }
    expect(
      listed.some(([project, id]) => project === PAGED_LOTS && id === "hz-001"),
      "the next reading lists the lot made meanwhile"
    ).toBe(true);
  } finally {
    dropPagedLots();
  }
}, 60_000);

test("lots wait for the last page of cards, and an asker without the capability gets them whole on that page alone", async () => {
  try {
    seedPagedLots("lw", 501);
    const stored = offlineRows<{ n: number }>(offline, "SELECT COUNT(*) AS n FROM roadmap_lots")[0]!.n;
    const cardsRemain = { ...brokerCursors(), since_rev: 0, limit: 1, lots_after: [PAGED_LOTS, "lw-001"] };

    for (const [what, body] of [
      ["with the paging capability", (await pullLots({ ...cardsRemain, lot_pages: 1 })).body],
      ["with the offline capability alone", (await pullLots(cardsRemain)).body],
      ["without it", (await pull(offline, 0, 1)).body],
    ] as const) {
      expect([what, Object.keys(body).filter((key) => key.startsWith("lots"))]).toEqual([what, []]);
    }
    expect((await pullLots(cardsRemain)).body.snapshot_complete).toBe(false);

    // An offline replica of the first version, which knows no paging: the whole list, as its parser reads it.
    const v1 = (await pullLots({ ...brokerCursors(), lots_after: [PAGED_LOTS, "lw-001"] })).body;
    expect([v1.lots!.length, "lots_next" in v1, v1.snapshot_complete]).toEqual([stored, false, true]);
    expect(Object.keys(v1).sort()).toEqual(
      [
        "items", "next_rev", "queue_revs", "lot_protocol", "lot_queue_revs", "lots", "lot_offline_protocol", "broker_id",
        "lot_states", "lot_states_next", "lot_states_high_water", "facts", "facts_next", "lot_conflicts", "conflicts_next",
        "tombstones", "tombstones_next", "snapshot_complete", "lot_states_latest",
      ].sort()
    );
    const v2 = (await pullLots({ ...brokerCursors(), lot_pages: 1 })).body;
    expect([v2.lots!.length, "lots_next" in v2, v2.snapshot_complete]).toEqual([500, true, false]);

    const whole = (await pullPastCards(offline)).body;
    expect([whole.lots!.length, "lots_next" in whole, "snapshot_complete" in whole]).toEqual([stored, false, false]);
    const unlisted = (await pullPastCards(shared, { lot_offline_protocol: 1 })).body;
    expect("lots_next" in unlisted, "an upstream without the flag pages nothing").toBe(false);
  } finally {
    dropPagedLots();
  }
}, 60_000);

const PAGED_REVS = "github.com/vocsap/paged-revs";

const seedPagedRevs = (prefix: string, count: number) =>
  lotSql(
    offline,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO roadmap_queue_state (project_key, lot_id, rev)
     SELECT ?, printf('%s-%03d', ?, i), i FROM n`,
    count,
    PAGED_REVS,
    prefix
  );

const dropPagedRevs = () => lotSql(offline, "DELETE FROM roadmap_queue_state WHERE project_key = ?", PAGED_REVS);

type RevEntry = [string, string, number];
const revEntriesOf = (revs: Record<string, Record<string, number>> | undefined): RevEntry[] =>
  Object.entries(revs ?? {}).flatMap(([project, lots]) => Object.entries(lots).map(([lot, rev]): RevEntry => [project, lot, rev]));
const byRevKey = (a: RevEntry, b: RevEntry) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1);
const storedRevs = () =>
  offlineRows<{ project_key: string; lot_id: string; rev: number }>(
    offline,
    "SELECT project_key, lot_id, rev FROM roadmap_queue_state ORDER BY project_key, lot_id"
  ).map((row): RevEntry => [row.project_key, row.lot_id, row.rev]);

test("the queue revisions of an offline pull come in slices of 500 behind lot_revs_after, and the snapshot waits for the last", async () => {
  try {
    seedPagedRevs("rv", 501);
    const stored = storedRevs();
    expect(stored.length, "non-vacuity: more than a slice of revisions").toBeGreaterThan(500);

    const cursors = { ...brokerCursors(), lot_revs_pages: 1 };
    const pages: RoadmapSyncPullResponse[] = [];
    let after: LotKey | undefined;
    let mark: number | undefined;
    for (let i = 0; i < 12; i += 1) {
      const { body } = await pullLots({
        ...cursors,
        ...(after ? { lot_revs_after: after } : {}),
        ...(mark === undefined ? {} : { lot_revs_high_water: mark }),
      });
      pages.push(body);
      mark ??= body.lot_queue_revs_high_water;
      if (body.snapshot_complete) break;
      after = body.lot_queue_revs_next;
    }
    expect(typeof mark, "the first slice names the mark the reading stops at").toBe("number");

    const expectedSizes = Array.from({ length: Math.floor(stored.length / 500) + 1 }, (_, i) =>
      Math.min(500, stored.length - i * 500)
    );
    expect(pages.map((page) => revEntriesOf(page.lot_queue_revs).length), "a slice holds 500 entries at most").toEqual(expectedSizes);
    expect(pages.map((page) => page.snapshot_complete)).toEqual(pages.map((_, i) => i === pages.length - 1));
    expect(pages.some((page) => "queue_revs" in page), "a request for slices is sent no queue_revs").toBe(false);
    expect(
      JSON.stringify(pages.flatMap((page) => revEntriesOf(page.lot_queue_revs).sort(byRevKey))) === JSON.stringify(stored),
      "the slices list every state once, by project then lot"
    ).toBe(true);
    for (const page of pages.slice(0, -1)) {
      const greatest = revEntriesOf(page.lot_queue_revs).sort(byRevKey).at(-1)!;
      expect(page.lot_queue_revs_next, "a slice is resumed from its greatest entry").toEqual([greatest[0], greatest[1]]);
    }

    const last = stored.at(-1)!;
    const past = (await pullLots({ ...cursors, lot_revs_after: [last[0], last[1]] })).body;
    expect(
      [past.lot_queue_revs, past.lot_queue_revs_next, past.snapshot_complete],
      "a continuation with no entry lists none"
    ).toEqual([undefined, undefined, true]);

    const cardsRemain = (await pullLots({ ...cursors, since_rev: 0, limit: 1 })).body;
    expect(cardsRemain.items.length, "non-vacuity: a card remains after the first one").toBe(1);
    expect(
      [cardsRemain.lot_queue_revs, cardsRemain.lot_queue_revs_next, cardsRemain.snapshot_complete],
      "revisions wait for the last page of cards"
    ).toEqual([undefined, undefined, false]);
  } finally {
    dropPagedRevs();
  }
}, 60_000);

test("a state made after a reading of revisions began comes in the next reading, and the current one ends", async () => {
  try {
    seedPagedRevs("hv", 501);
    const stored = storedRevs();
    expect(stored.length, "non-vacuity: more than a slice of revisions").toBeGreaterThan(500);
    const cursors = { ...brokerCursors(), lot_revs_pages: 1 };

    const first = (await pullLots(cursors)).body;
    seedPagedRevs("hz", 600);
    seedPagedRevs("ha", 1);
    const second = (
      await pullLots({
        ...cursors,
        lot_revs_after: first.lot_queue_revs_next,
        lot_revs_high_water: first.lot_queue_revs_high_water,
      })
    ).body;

    expect(revEntriesOf(first.lot_queue_revs).sort(byRevKey)).toEqual(stored.slice(0, 500));
    expect(revEntriesOf(second.lot_queue_revs).sort(byRevKey), "the reading lists the states it began with").toEqual(stored.slice(500));
    expect([first.snapshot_complete, second.snapshot_complete]).toEqual([false, true]);
    expect(second.lot_queue_revs_high_water, "the mark stays where the reading fixed it").toBe(first.lot_queue_revs_high_water);

    const listed: RevEntry[] = [];
    let after: LotKey | undefined;
    for (let i = 0; i < 6; i += 1) {
      const { body } = await pullLots({ ...cursors, ...(after ? { lot_revs_after: after } : {}) });
      listed.push(...revEntriesOf(body.lot_queue_revs));
      if (body.snapshot_complete) break;
      after = body.lot_queue_revs_next;
    }
    expect(listed.length, "the next reading lists the states made meanwhile").toBe(stored.length + 601);
  } finally {
    dropPagedRevs();
  }
}, 60_000);

test("a project named __proto__ is an entry of the revisions like another, whole or in slices", async () => {
  try {
    lotSql(offline, "INSERT INTO roadmap_queue_state (project_key, lot_id, rev) VALUES ('__proto__', 'polluted', 7), ('__proto__', 'default', 3)");
    const whole = (await pullLots(brokerCursors())).body;
    const sliced = (await pullLots({ ...brokerCursors(), lot_revs_pages: 1 })).body;

    for (const [what, revs] of [["whole", whole.lot_queue_revs], ["sliced", sliced.lot_queue_revs]] as const) {
      expect(Object.keys(revs ?? {}), `${what}: an own entry`).toContain("__proto__");
      expect(JSON.parse(JSON.stringify(revs))["__proto__"], what).toEqual({ polluted: 7, default: 3 });
    }
    expect(JSON.parse(JSON.stringify(whole.queue_revs))["__proto__"], "queue_revs too").toBe(3);
    expect(({} as Record<string, unknown>).polluted, "nothing reached Object.prototype here").toBeUndefined();
  } finally {
    lotSql(offline, "DELETE FROM roadmap_queue_state WHERE project_key = '__proto__'");
  }
}, 60_000);

test("an asker without lot_revs_pages, or without the offline capability, is answered the whole revisions as before", async () => {
  try {
    seedPagedRevs("rw", 501);
    const stored = storedRevs();

    const whole = (await pullLots(brokerCursors())).body;
    expect(revEntriesOf(whole.lot_queue_revs).sort(byRevKey)).toEqual(stored);
    expect(["queue_revs" in whole, "lot_queue_revs_next" in whole, "lot_queue_revs_high_water" in whole]).toEqual([true, false, false]);
    for (const body of [
      (await pullPastCards(offline, { lot_revs_pages: 1 })).body,
      (await pullPastCards(shared, { lot_offline_protocol: 1, lot_revs_pages: 1 })).body,
    ]) {
      expect([
        "queue_revs" in body,
        "lot_queue_revs_next" in body,
        "lot_queue_revs" in body,
        "lot_queue_revs_high_water" in body,
      ]).toEqual([true, false, true, false]);
    }
    // A page whose cards remain carries the whole list too: only the last page of a reading is sliced.
    const cardsRemain = (await pullLots({ ...brokerCursors(), since_rev: 0, limit: 1 })).body;
    expect(revEntriesOf(cardsRemain.lot_queue_revs).length).toBe(stored.length);
  } finally {
    dropPagedRevs();
  }
}, 60_000);

const readConflicts = (b: TestBroker, body: Record<string, unknown>) =>
  post<RoadmapSyncConflictsResponse & { error?: string }>(`${b.url}/roadmap/sync/conflicts`, body);

test("an upstream reads its lot conflicts under the capability only, and answers as before otherwise", async () => {
  const { project, lot } = await offlineProject("read", ["a", "b"]);
  await unseen(project, [lot("a")]);
  await unseen(project, [lot("b")]);
  const [open, settled] = conflictsOf(project);
  lotSql(offline, "UPDATE roadmap_sync_conflicts SET resolution_id = 'settled' WHERE conflict_id = ?", settled!.id);

  const list = await readConflicts(offline, { project_key: project, lot_offline_protocol: 1 });

  expect([list.status, list.body.items, list.body.lot_conflicts!.map((entry) => entry.conflict_id)]).toEqual([200, [], [open!.id]]);
  expect("branches" in list.body.lot_conflicts![0]!).toBe(false);
  const plain = await readConflicts(shared, { project_key: project });
  for (const refused of [
    await readConflicts(shared, { project_key: project, lot_offline_protocol: 1 }),
    await readConflicts(offline, { project_key: project }),
    await readConflicts(offline, { project_key: project, conflict_id: open!.id }),
  ]) {
    expect([refused.status, refused.body]).toEqual([409, plain.body]);
  }
  const elsewhere = await readConflicts(offline, { project_key: queueProject("read-other"), lot_offline_protocol: 1, conflict_id: open!.id });
  const missing = await readConflicts(offline, { project_key: project, lot_offline_protocol: 1, conflict_id: "nothing" });
  expect([elsewhere.status, missing.status]).toEqual([404, 404]);
}, 30_000);

test("a conflict in detail is rebuilt from its grammar, never copied from what is stored", async () => {
  const { project, lot, card } = await offlineProject("detail", ["a"], [["x", "default", null]]);
  const stale = [lotEntry(project, lot("a")), { lot_id: "default" }];
  renameUpstream(project, lot("a"), "theirs");
  const body = envelope(project, stale, [renameLot(lot("a"), "mine")], [moveCards([card("x")], "default", lot("a"))]);
  const sent = await mutate(body);
  const detail = async (conflict_id: string) =>
    (await readConflicts(offline, { project_key: project, lot_offline_protocol: 1, conflict_id })).body
      .lot_conflicts![0] as RoadmapLotConflictDetail;

  const whole = await detail(sent.body.conflict_id!);

  expect([whole.bases.map((entry) => [entry.lot_id, entry.base?.kind]), whole.unreadable]).toEqual([[[lot("a"), "known"]], 0]);
  expect(whole.branches).toMatchObject([
    {
      replica_id: R1,
      mutation_id: body.mutation_id,
      mutation: { v: 3, project_key: project, meta: [{ op: "rename", name: "mine" }], default_queue: { expected_queue_rev: null } },
    },
  ]);

  const [stored] = offlineRows<{ bases: string; branches: string }>(
    offline,
    "SELECT bases, branches FROM roadmap_sync_conflicts WHERE conflict_id = ?",
    sent.body.conflict_id!
  );
  const [branch] = JSON.parse(stored!.branches) as Record<string, unknown>[];
  const [base] = JSON.parse(stored!.bases) as { base: Record<string, unknown> }[];
  lotSql(
    offline,
    "UPDATE roadmap_sync_conflicts SET bases = ?, branches = ? WHERE conflict_id = ?",
    JSON.stringify([{ ...base, leaked: "stored-secret", base: { ...base!.base, leaked: "stored-secret" } }]),
    JSON.stringify([
      { ...branch, leaked: "stored-secret", mutation: { ...(branch!.mutation as object), leaked: "stored-secret" } },
      { ...branch, mutation: { ...(branch!.mutation as object), meta: [{ op: "rename", leaked: "stored-secret" }] } },
    ]),
    sent.body.conflict_id!
  );

  const rebuilt = await detail(sent.body.conflict_id!);

  expect(JSON.stringify(rebuilt)).not.toContain("stored-secret");
  expect([rebuilt.bases.length, rebuilt.branches.length, rebuilt.unreadable]).toEqual([0, 1, 2]);

  const held: LotFact = { ...sendFact(project, "detail-fact"), lot_id: lot("a") };
  await pushFacts(offline, [held]);
  await pushFacts(offline, [{ ...sendFact(project, "detail-fact", "another-card"), lot_id: lot("a") }]);
  const facts = await detail("fact:detail-fact");
  expect([facts.branches.length, facts.unreadable, JSON.stringify(facts).includes("operator_id")]).toEqual([2, 0, false]);
  expect(facts.branches[1]).toMatchObject({ fact: { kind: "send", payload: { card_id: "another-card" } } });
}, 30_000);

test("a conflict in detail tells the executions the held facts of its lots show, waiting rows turned into facts first", async () => {
  const { project, lot } = await offlineProject("effects", ["a", "b"]);
  const shape = (await unseen(project, [lot("a")])).body.conflict_id!;
  const fact = (id: string, lotId: string, over: Record<string, unknown> = {}) => ({
    ...sendFact(project, id),
    lot_id: lotId,
    execution_ref: "effects-far",
    ...over,
  });
  const start = fact("effects-start", lot("a"), {
    kind: "start",
    payload: { epoch: 1 },
    frontier: { seen_facts: [], accepted_closed_predecessors: [] },
  });
  const sent = fact("effects-send", lot("a"));
  const apart = fact("effects-apart", lot("b"), { execution_ref: "effects-apart-run" });
  const elsewhere = { ...fact("effects-elsewhere", lot("a")), project_key: queueProject("effects-elsewhere"), execution_ref: "effects-elsewhere-run" };
  const before = new Date().toISOString();
  expect((await pushFacts(offline, [start, sent, apart, elsewhere])).body.accepted).toHaveLength(4);
  const own = [project, lot("a")];
  const now = new Date().toISOString();
  lotSql(
    offline,
    `INSERT INTO roadmap_lot_executions (project_key, lot_id, epoch, state, operator_id, group_id, run_ref, controller_ref,
       controller_peer_id, started_at, execution_ref)
     VALUES (?, ?, 1, 'closed', 'effects-operator', 'effects-group', 'effects-run-ref', 'effects-instance', 'effects-peer', ?, 'effects-own')`,
    ...own,
    now
  );
  lotSql(
    offline,
    `INSERT INTO roadmap_lot_dispatched (project_key, lot_id, epoch, card_id, operator_id, operation_id, mode, target_peer_id, sent_at)
     VALUES (?, ?, 1, 'own-card', 'effects-operator', '1:own', 'wave', 'effects-peer', ?)`,
    ...own,
    now
  );
  const waiting = "INSERT INTO roadmap_lot_pending_facts (kind, operator_id, operation_id, card_id, blocked_code) VALUES (?, 'effects-operator', '1:own', 'own-card', ?)";
  lotSql(offline, waiting, "claim", null);
  lotSql(offline, waiting, "settle", "effects-blocked");
  lotSql(
    offline,
    `INSERT INTO roadmap_lot_dispatched (project_key, lot_id, epoch, card_id, operator_id, operation_id, mode, target_peer_id, sent_at)
     VALUES (?, ?, 1, 'apart-card', 'effects-operator', '1:apart', 'wave', 'effects-peer', ?)`,
    project,
    lot("b"),
    now
  );
  lotSql(offline, waiting.replace("'1:own', 'own-card'", "'1:apart', 'apart-card'"), "settle", "effects-blocked");
  const detail = async (conflict_id: string) =>
    (await readConflicts(offline, { project_key: project, lot_offline_protocol: 1, conflict_id })).body
      .lot_conflicts![0] as RoadmapLotConflictDetail;

  const { effects, unreadable } = await detail(shape);

  const held = offlineRows<{ seq: number; origin_broker_id: string; execution_ref: string }>(
    offline,
    "SELECT seq, origin_broker_id, execution_ref FROM roadmap_lot_facts WHERE project_key = ? AND lot_id = ? ORDER BY seq",
    ...own
  );
  const claim = held.find((row) => row.execution_ref === "effects-own")!;
  expect([effects!.facts_seq, effects!.unreadable, effects!.executions_total, unreadable]).toEqual([claim.seq, 1, 2, 0]);
  expect(effects!.executions).toEqual([
    {
      lot_id: lot("a"),
      execution_ref: "effects-own",
      origin_broker_id: claim.origin_broker_id,
      relayed_by: null,
      controller: "effects-peer",
      state: "running",
      interrupt_reason: null,
      sends_total: 1,
      sends: [{ card_id: "own-card", operation_id: "1:own", claimed: true, settled: false }],
      last_fact: { kind: "claim", seq: claim.seq, received_at: expect.any(String) },
    },
    {
      lot_id: lot("a"),
      execution_ref: "effects-far",
      origin_broker_id: "replica-broker-one",
      relayed_by: R1,
      controller: null,
      state: "running",
      interrupt_reason: null,
      sends_total: 1,
      sends: [{ card_id: "fact-card", operation_id: "operation", claimed: false, settled: false }],
      last_fact: { kind: "send", seq: held[1]!.seq, received_at: expect.any(String) },
    },
  ]);
  const received = effects!.executions[1]!.last_fact.received_at!;
  expect([received >= before, received <= now, new Date(received).toISOString() === received]).toEqual([true, true, true]);
  expect(JSON.stringify(effects)).not.toMatch(/effects-(operator|group|run-ref|instance)/);

  const payload = "UPDATE roadmap_lot_facts SET payload = ? WHERE fact_id = 'effects-start'";
  lotSql(offline, payload, "{}");
  const spoiled = await detail(shape);
  lotSql(offline, payload, JSON.stringify(start.payload));
  const mended = await detail(shape);
  expect([spoiled.effects!.unreadable, spoiled.unreadable, mended.effects!.unreadable]).toEqual([2, 0, 1]);

  expect((await pushFacts(offline, [sent])).body.replayed).toEqual(["effects-send"]);
  expect((await pushFacts(offline, [{ ...sent, lot_id: lot("b") }])).body.diverged).toHaveLength(1);
  const copies = await detail("fact:effects-send");
  expect(copies.effects!.unreadable).toBe(2);
  expect(copies.effects!.executions.map((e) => [e.lot_id, e.execution_ref])).toEqual([
    [lot("a"), "effects-own"],
    [lot("b"), "effects-apart-run"],
    [lot("a"), "effects-far"],
  ]);

  const borrowed = fact("effects-borrowed", lot("a"), { execution_ref: "effects-own" });
  expect((await pushFacts(offline, [borrowed])).body.code).toBe("lot_fact_origin");
  // A database that already holds both origins: the detail tells them apart.
  lotSql(
    offline,
    `INSERT INTO roadmap_lot_facts (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload, replica_id)
     VALUES ('effects-borrowed', ?, ?, ?, ?, 'effects-own', ?, '[]', ?, ?)`,
    "0".repeat(64),
    borrowed.origin_broker_id,
    borrowed.project_key,
    borrowed.lot_id,
    borrowed.kind,
    JSON.stringify(borrowed.payload),
    R1
  );
  const named = (await detail(shape)).effects!.executions.filter((e) => e.execution_ref === "effects-own");
  expect(named.map((e) => [e.origin_broker_id, e.controller])).toEqual([
    ["replica-broker-one", null],
    [claim.origin_broker_id, "effects-peer"],
  ]);
}, 30_000);

const SEEDED_SEND = JSON.stringify({ operator_id: "operator", operation_id: "operation", card_id: "seeded-card" });

/** Fact rows written straight into the offline upstream, ids `prefix` 1 to `count`; `unseedFacts` removes them all. */
function seedFacts(
  project: string,
  lotId: string,
  prefix: string,
  count: number,
  row: { written_here?: number; parents?: string; frontier?: string; payload?: string } = {}
): void {
  lotSql(
    offline,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
     INSERT INTO roadmap_lot_facts
       (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, frontier, payload, written_here)
     SELECT ?2 || i, 'seeded', 'replica-broker-one', ?3, ?4, 'seeded-run', 'send', ?5, ?6, ?7, ?8 FROM n`,
    count,
    prefix,
    project,
    lotId,
    row.parents ?? "[]",
    row.frontier ?? null,
    row.payload ?? SEEDED_SEND,
    row.written_here ?? 0
  );
}

const unseedFacts = () => lotSql(offline, "DELETE FROM roadmap_lot_facts WHERE fingerprint = 'seeded'");

const detailOnOffline = async (project: string, conflict_id: string) =>
  (await readConflicts(offline, { project_key: project, lot_offline_protocol: 1, conflict_id })).body
    .lot_conflicts![0] as RoadmapLotConflictDetail;

const offlineLog = () => Bun.file(join(offline.tmpDir, "logs", "broker.log")).text();

test("a conflict detail tells where each card it cites is when no snapshot of its lots holds it", async () => {
  const { project, lot, card } = await offlineProject("places", ["a", "b", "c"], [
    ["x", "a", 1],
    ["y", "b", 1],
    ["moved", "a", 2],
    ["queued", "a", 3],
    ["done", "a", null],
    ["gone", "a", null],
    ["away", "a", null],
    ["loose", null, null],
    ["later", "c", null],
    ["bystander", "c", null],
  ]);
  const seen = seenLot(project, lot("a"));
  const entries = [lotEntry(project, lot("a"), seen), lotEntry(project, lot("b"))];
  renameUpstream(project, lot("a"), "theirs");
  const ops = [moveCards([card("x")], lot("a"), lot("b")), moveCards([card("loose")], null, lot("b"))];
  const conflict = (await mutate(envelope(project, entries, [renameLot(lot("a"), "mine")], ops))).body.conflict_id!;
  const wider = { ...seen, snapshot: { ...seen.snapshot, members: [...seen.snapshot.members, card("later")].sort() } };
  const joined = await mutate(envelope(project, [lotEntry(project, lot("a"), wider)], [renameLot(lot("a"), "again")], []));
  expect(joined.body.conflict_id).toBe(conflict);
  const place = (key: string, set: string, ...values: Array<string | number>) =>
    lotSql(offline, `UPDATE roadmap_items SET ${set} WHERE id = ?`, ...values, card(key));
  place("moved", "lot_id = ?, queue = ?", lot("c"), 5);
  place("queued", "lot_id = 'default', queue = 2");
  place("done", "lot_id = NULL, queue = NULL, status = 'done'");
  place("away", "lot_id = NULL, project_key = ?", queueProject("places-elsewhere"));
  lotSql(offline, "DELETE FROM roadmap_items WHERE id = ?", card("gone"));
  const at = (key: string, lot_id: string | null, queue: number | null = null, terminal = false) => ({
    card_id: card(key),
    lot_id,
    queue,
    terminal,
  });

  const detail = await detailOnOffline(project, conflict);

  expect(detail.card_places).toEqual([
    at("done", null, null, true),
    at("later", lot("c")),
    at("loose", null),
    at("moved", lot("c"), 5),
    at("queued", "default", 2),
  ]);

  lotSql(offline, "UPDATE roadmap_sync_conflicts SET branches = '[{}]' WHERE conflict_id = ?", conflict);
  const bare = await detailOnOffline(project, conflict);

  expect([bare.unreadable, bare.card_places?.map((one) => one.card_id)]).toEqual([
    1,
    [card("done"), card("loose"), card("moved"), card("queued")],
  ]);
}, 30_000);

const setDefaultQueueRev = (project: string, rev: number) =>
  lotSql(
    offline,
    "INSERT INTO roadmap_queue_state (project_key, lot_id, rev) VALUES (?, 'default', ?) ON CONFLICT(project_key, lot_id) DO UPDATE SET rev = excluded.rev",
    project,
    rev
  );

/** The id of a conflict over lot `a` whose mutation also takes the card `x` out of the default queue. */
async function conflictTouchingDefaultQueue(project: string, lot: (key: string) => string, card: (key: string) => string) {
  const stale = [lotEntry(project, lot("a")), { lot_id: "default" }];
  renameUpstream(project, lot("a"), "theirs");
  const body = envelope(project, stale, [renameLot(lot("a"), "mine")], [moveCards([card("x")], "default", lot("a"))]);
  return (await mutate(body)).body.conflict_id!;
}

const seedDefaultQueue = (project: string, prefix: string, count: number) =>
  lotSql(
    offline,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
     INSERT INTO roadmap_items (id, project_key, kind, title, created_at, updated_at, lot_id, queue)
     SELECT ?2 || i, ?3, 'feature', 'queued', datetime('now'), datetime('now'), 'default', i FROM n`,
    count,
    prefix,
    project
  );

test("a conflict detail serves the default queue of its project when a mutation touches it, and neither key when none does", async () => {
  const { project, lot, card } = await offlineProject(
    "dq",
    ["a", "b"],
    [
      ["x", "default", null],
      ["q1", "default", 1],
      ["q2", "default", 1],
      ["q3", "default", 2],
      ["done", "default", 3],
      ["archived", "default", 4],
      ["inlot", "a", 1],
    ]
  );
  const other = await offlineProject("dq-other", ["a"], [["o", "default", 1]]);
  lotSql(offline, "UPDATE roadmap_items SET status = 'done' WHERE id = ?", card("done"));
  lotSql(offline, "UPDATE roadmap_items SET status = 'archived' WHERE id = ?", card("archived"));
  setDefaultQueueRev(project, 5);
  setDefaultQueueRev(other.project, 9);
  const touching = await conflictTouchingDefaultQueue(project, lot, card);
  const bystander = (await unseen(project, [lot("b")])).body.conflict_id!;

  const served = await detailOnOffline(project, touching);
  const untouched = await detailOnOffline(project, bystander);

  expect([served.default_queue_rev, served.default_queue, "default_queue_omitted" in served]).toEqual([
    5,
    { rev: 5, waves: [[card("q1"), card("q2")], [card("q3")]] },
    false,
  ]);
  expect([untouched.default_queue_rev, "default_queue" in untouched, "default_queue_omitted" in untouched]).toEqual([5, false, false]);
}, 30_000);

test("a default queue of more cards than a queue delta may name is omitted, and closed cards are not counted", async () => {
  const { project, lot, card } = await offlineProject("dq-over", ["a"], [["x", "default", null]]);
  const conflict = await conflictTouchingDefaultQueue(project, lot, card);
  await offlineProject("dq-over-other", ["a"], [["o", "default", 1]]);
  seedDefaultQueue(project, "dq-over-held-", QUEUE_DELTA_MAX_IDS);

  const held = await detailOnOffline(project, conflict);

  expect([held.default_queue?.waves.length, "default_queue_omitted" in held]).toEqual([QUEUE_DELTA_MAX_IDS, false]);

  seedDefaultQueue(project, "dq-over-extra-", 1);
  const cut = await detailOnOffline(project, conflict);

  expect([cut.default_queue_omitted, "default_queue" in cut]).toEqual(["queue_over_limit", false]);

  lotSql(offline, "UPDATE roadmap_items SET status = 'done' WHERE id = ?", "dq-over-extra-1");
  const closed = await detailOnOffline(project, conflict);

  expect([closed.default_queue?.waves.length, "default_queue_omitted" in closed]).toEqual([QUEUE_DELTA_MAX_IDS, false]);
}, 30_000);

test("past 10 000 fact rows held of the lots of a conflict its detail tells no execution and says so, none of them read", async () => {
  const { project, lot } = await offlineProject("omit-count", ["a", "b", "c"]);
  const shape = (await unseen(project, [lot("a"), lot("b")])).body.conflict_id!;
  try {
    seedFacts(project, lot("a"), "omit-a-", 6000);
    seedFacts(project, lot("b"), "omit-b-", 4000, { written_here: 1 });
    seedFacts(project, lot("c"), "omit-other-lot-", 1);
    seedFacts(queueProject("omit-elsewhere"), lot("a"), "omit-other-project-", 1);

    const whole = await detailOnOffline(project, shape);

    expect(["effects_omitted" in whole, whole.effects?.executions_total]).toEqual([false, 2]);

    seedFacts(project, lot("b"), "omit-over-", 1, { payload: "{}" });
    const cut = await detailOnOffline(project, shape);

    expect([cut.effects_omitted, "effects" in cut]).toEqual(["facts_over_limit", false]);
    expect(cut.current.map((now) => now.lot_id).sort()).toEqual([lot("a"), lot("b")]);
    expect(await offlineLog()).not.toContain("omit-over-1");
  } finally {
    unseedFacts();
  }
}, 30_000);

test("past 8 MiB of stored text in the fact rows of a conflict its detail tells no execution and says so", async () => {
  const { project, lot } = await offlineProject("omit-bytes", ["a"]);
  const shape = (await unseen(project, [lot("a")])).body.conflict_id!;
  const twoMiB = "é".repeat(1 << 20);
  try {
    // 8 MiB exactly: three parts of one row in two-byte characters, and a row without a frontier.
    seedFacts(project, lot("a"), "weighed-whole-", 1, { parents: twoMiB, frontier: twoMiB, payload: twoMiB });
    seedFacts(project, lot("a"), "weighed-bare-", 1, { payload: twoMiB.slice(1) });

    const whole = await detailOnOffline(project, shape);

    expect(["effects_omitted" in whole, whole.effects?.unreadable]).toEqual([false, 2]);
    expect(await offlineLog()).toContain("weighed-bare-1");

    seedFacts(project, lot("a"), "weighed-over-", 1, { parents: "", payload: "x" });
    const cut = await detailOnOffline(project, shape);

    expect([cut.effects_omitted, "effects" in cut]).toEqual(["facts_over_bytes", false]);
    expect(await offlineLog()).not.toContain("weighed-over-1");

    seedFacts(project, lot("a"), "weighed-many-", 10_000);

    expect((await detailOnOffline(project, shape)).effects_omitted).toBe("facts_over_limit");
  } finally {
    unseedFacts();
  }
}, 30_000);

test("a replayed copy and a copy past a bound are judged without loading the branches of their conflict", async () => {
  const project = queueProject("fingerprints");
  const [held, copy] = twice(project, "fingerprint-fact");
  await pushFacts(offline, [held]);
  await pushFacts(offline, [copy]);
  const row = () =>
    offlineRows<{ fingerprints: string; branches: string }>(
      offline,
      "SELECT fingerprints, branches FROM roadmap_sync_conflicts WHERE project_key = ?",
      project
    )[0]!;
  expect(JSON.parse(row().fingerprints)).toEqual(
    (JSON.parse(row().branches) as { fingerprint: string }[]).map((branch) => branch.fingerprint).sort()
  );
  const fresh = { ...sendFact(project, "fingerprint-fact", "third-card"), lot_id: "fact-lot" };

  overwriteBranches(project, "unreadable");
  const replayed = await pushFacts(offline, [copy]);
  lotSql(offline, "UPDATE roadmap_sync_conflicts SET branch_count = 16 WHERE project_key = ?", project);
  const crowded = await pushFacts(offline, [fresh]);
  lotSql(offline, "UPDATE roadmap_sync_conflicts SET branch_count = 2, branch_bytes = 1048576 WHERE project_key = ?", project);
  const heavy = await pushFacts(offline, [fresh]);

  expect([replayed.status, replayed.body.diverged?.length]).toEqual([200, 1]);
  expect([crowded.status, crowded.body.code, heavy.status, heavy.body.code]).toEqual([
    409,
    "lot_conflict_full",
    409,
    "lot_conflict_full",
  ]);
}, 30_000);

const rawMutation = async (text: string) => {
  const res = await fetch(deltaRoute(), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: text,
    keepalive: false,
  });
  return { status: res.status, body: (await res.json()) as MutationBody };
};

test("an envelope is read up to 2097152 raw bytes and no further", async () => {
  const { project, lot } = await offlineProject("raw", ["a"]);
  const text = JSON.stringify(envelope(project, [lotEntry(project, lot("a"))], [renameLot(lot("a"), "mine")], []));
  const padded = (bytes: number) => text + " ".repeat(bytes - Buffer.byteLength(text));

  // The broker closes a refused upload that may still be arriving, so the reset can overtake the answer.
  const over = await rawMutation(padded(2_097_153)).then(
    (res) => `${res.status} ${res.body.code}`,
    (error: { code?: string }) => `cut ${error.code}`
  );

  expect(["413 lot_delta_too_large", "cut ECONNRESET", "cut EPIPE"]).toContain(over);
  expect([receiptCount(offline, project), conflictsOf(project)]).toEqual([0, []]);
  const atLimit = await rawMutation(padded(2_097_152));
  expect([atLimit.status, atLimit.body.outcome]).toEqual([200, "applied"]);
  expect(receiptCount(offline, project)).toBe(1);
}, 30_000);

/**
 * Posts a queue delta whose body never ends, then, once answered, ends it and sends a second request on the
 * same socket. Settles when the broker closes the connection, on everything it wrote.
 */
function openUpload(b: TestBroker, framing: string, sent: string, ending: string, route = "/roadmap/sync/queue-delta") {
  const { hostname, port } = new URL(b.url);
  const socket = connect(Number(port), hostname);
  const head = (headers: string) =>
    `POST ${route} HTTP/1.1\r\nHost: ${hostname}:${port}\r\n` +
    `Content-Type: application/json\r\nAuthorization: Bearer ${TOKEN}\r\n${headers}\r\n\r\n`;
  const closed = new Promise<string>((resolve) => {
    let received = "";
    let followed = false;
    // A reset is one way for the broker to close, and "close" follows it.
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      received += chunk.toString("utf8");
      if (followed || !received.includes('"code":')) return;
      followed = true;
      socket.write(`${ending}${head("Content-Length: 2")}{}`);
    });
    socket.on("close", () => resolve(received));
    socket.write(head(framing) + sent);
  });
  return reachedWithin(closed, `the broker closing an open upload (${framing})`)
    .then((received) => ({
      status: /^HTTP\/1\.1 (\d{3})/.exec(received)?.[1],
      code: /"code":"([a-z_]+)"/.exec(received)?.[1],
      closing: /^connection: close\r$/im.test(received),
      responses: received.split("HTTP/1.1 ").length - 1,
    }))
    .finally(() => socket.destroy());
}

test("a queue delta over 2097152 bytes is refused while it is still being sent, whatever the broker serves", async () => {
  const { project, lot } = await offlineProject("stream", ["a"]);
  const text = JSON.stringify(envelope(project, [lotEntry(project, lot("a"))], [renameLot(lot("a"), "mine")], []));
  const over = text + " ".repeat(2_097_153 - Buffer.byteLength(text));
  const chunk = `${Buffer.byteLength(over).toString(16)}\r\n${over}\r\n`;
  const refusal = { status: "413", code: "lot_delta_too_large", closing: true, responses: 1 };

  for (const b of [offline, shared]) {
    expect(await openUpload(b, "Transfer-Encoding: chunked", chunk, "0\r\n\r\n")).toEqual(refusal);
    expect(await openUpload(b, "Content-Length: 2097153", "", "")).toEqual(refusal);
  }

  expect([receiptCount(offline, project), conflictsOf(project)]).toEqual([0, []]);
  const next = await mutate(JSON.parse(text));
  expect([next.status, next.body.outcome]).toEqual([200, "applied"]);
}, 30_000);

/** An envelope on one lot whose base lists `cards` cards, tuned to a canonical text of `bytes` bytes. */
function sizedMutation(project: string, lotId: string, cards: number, bytes: number) {
  const id = (i: number) => `${"m".repeat(58)}${String(i).padStart(6, "0")}`;
  const members = Array.from({ length: cards }, (_, i) => id(i));
  const build = (removed: number, tail: number) => {
    const base = seenLot(project, lotId);
    const body = envelope(
      project,
      [lotEntry(project, lotId, { ...base, snapshot: { ...base.snapshot, members, waves: members.map((card) => [card]) } })],
      [...Array.from({ length: 498 }, () => renameLot(lotId, "界".repeat(120))), renameLot(lotId, "t".repeat(tail))],
      [{ op: "remove", lot_id: lotId, ids: members.slice(0, removed) }]
    );
    const parsed = parseAutonomousDelta(body.lots, body.meta, body.ops);
    if (!parsed.ok) throw new Error(parsed.error);
    return { body, size: Buffer.byteLength(canonicalAutonomousDelta(project, parsed.delta)) };
  };
  const step = build(2, 1).size - build(1, 1).size;
  const removed = 1 + Math.floor((bytes - build(1, 1).size) / step);
  const sized = build(removed, 1 + bytes - build(removed, 1).size);
  expect(sized.size).toBe(bytes);
  return sized.body;
}

test("an envelope is hashed up to 1048576 bytes of canonical text and no further", async () => {
  const { project, lot } = await offlineProject("text", ["a"]);

  const over = await mutate(sizedMutation(project, lot("a"), 4900, 1_048_577));
  const atLimit = await mutate(sizedMutation(project, lot("a"), 4900, 1_048_576));

  expect([over.status, over.body.code, atLimit.status, atLimit.body.code]).toEqual([
    413,
    "lot_delta_too_large",
    404,
    "lot_unknown_card",
  ]);
  expect(receiptCount(offline, project)).toBe(0);
}, 30_000);

test("a conflict holds 16 branches at most, and the next mutation is refused whole", async () => {
  const { project, lot } = await offlineProject("full", ["a"]);
  const stale = [lotEntry(project, lot("a"))];
  renameUpstream(project, lot("a"), "theirs");
  const push = () => mutate(envelope(project, stale, [renameLot(lot("a"), "mine")], []));
  for (let i = 0; i < 16; i += 1) expect((await push()).body.outcome).toBe("conflict");
  const full = conflictsOf(project);

  const refused = await push();

  expect([refused.status, refused.body.code]).toEqual([409, "lot_conflict_full"]);
  expect([conflictsOf(project), receiptCount(offline, project)]).toEqual([full, 16]);
}, 30_000);

test("a conflict holds 4 MiB of branches at most, reached before its branch bound", async () => {
  const { project, lot } = await offlineProject("heavy", ["a"]);
  const members = Array.from({ length: 4000 }, (_, i) => `${"h".repeat(58)}${String(i).padStart(6, "0")}`);
  const base = seenLot(project, lot("a"));
  renameUpstream(project, lot("a"), "theirs");
  const heavy = () =>
    envelope(
      project,
      [lotEntry(project, lot("a"), { ...base, snapshot: { ...base.snapshot, members, waves: members.map((card) => [card]) } })],
      Array.from({ length: 499 }, () => renameLot(lot("a"), "界".repeat(120))),
      []
    );
  const answers: Array<[number, string | undefined]> = [];
  while (answers.length < 16 && (answers.at(-1)?.[0] ?? 200) === 200) {
    const res = await mutate(heavy());
    answers.push([res.status, res.body.code]);
  }

  expect(answers.at(-1)).toEqual([409, "lot_conflict_full"]);
  expect(answers.length).toBeLessThan(16);
  expect(conflictsOf(project)[0]!.branches).toBe(answers.length - 1);
}, 30_000);

// ----- what a resolution of a lot conflict is written over, and the lot it keeps -----

const purgeLot = (project: string, lotId: string, closed_at: string) => {
  lotSql(offline, "UPDATE roadmap_items SET lot_id = NULL, queue = NULL WHERE project_key = ? AND lot_id = ?", project, lotId);
  lotSql(offline, "UPDATE roadmap_lots SET closed_at = ?, color = NULL WHERE project_key = ? AND id = ?", closed_at, project, lotId);
  lotSql(offline, "DELETE FROM roadmap_lots WHERE project_key = ? AND id = ?", project, lotId);
};

const remakeClosedLot = (project: string, lotId: string, closed_at: string) =>
  lotSql(
    offline,
    `INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at, color)
     VALUES (?, ?, 'lot', 'deck', '2026-01-01T00:00:00.000Z', ?, NULL)`,
    project,
    lotId,
    closed_at
  );

const keepLot = (project: string, lotId: string, kept_at: string | null) =>
  lotSql(offline, "UPDATE roadmap_lot_sync_state SET kept_at = ? WHERE project_key = ? AND lot_id = ?", kept_at, project, lotId);

test("a conflict in detail shows where each of its lots stands, a purged or never held one included", async () => {
  const { project, lot, card } = await offlineProject(
    "current",
    ["live", "gone", "again", "other"],
    [
      ["x", "live", 1],
      ["y", "other", 1],
      ["z", "other", 2],
      ["d", "default", 1],
    ]
  );
  const ran = (lotId: string, execution_ref: string) =>
    lotSql(
      offline,
      `INSERT INTO roadmap_lot_facts (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload)
       VALUES (?, 'print', 'replica-broker-one', ?, ?, ?, 'start', '[]', '{"epoch":1}')`,
      `current-${execution_ref}`,
      project,
      lotId,
      execution_ref
    );
  ran(lot("live"), "run-live");
  ran(lot("other"), "run-other");
  const closedAt = "2026-03-01T00:00:00.000Z";
  purgeLot(project, lot("gone"), closedAt);
  keepLot(project, lot("again"), closedAt);
  purgeLot(project, lot("again"), closedAt);
  const revise = (lotId: string, rev: number) =>
    lotSql(
      offline,
      "UPDATE roadmap_lot_sync_state SET coordination_rev = ?, relayed_created_by = 'via:abcd1234:deck' WHERE project_key = ? AND lot_id = ?",
      rev,
      project,
      lotId
    );
  revise(lot("live"), 41);
  revise(lot("gone"), 42);
  revise(lot("again"), 43);
  const lotIds = [lot("live"), lot("gone"), lot("again"), lot("never"), lot("other")];
  lotSql(
    offline,
    `INSERT INTO roadmap_sync_conflicts (conflict_id, project_key, revision, lot_ids, card_ids, bases, branches, reasons)
     VALUES ('current-conflict', ?, 1, ?, '[]', '[]', '[]', '[]')`,
    project,
    JSON.stringify(lotIds)
  );
  const queueRevOf = (lotId: string) =>
    offlineRows<{ rev: number }>(offline, "SELECT rev FROM roadmap_queue_state WHERE project_key = ? AND lot_id = ?", project, lotId)[0]
      ?.rev ?? 0;

  const read = await readConflicts(offline, { project_key: project, lot_offline_protocol: 1, conflict_id: "current-conflict" });
  const detail = read.body.lot_conflicts![0] as RoadmapLotConflictDetail;

  const absent = (lotId: string, upstream_rev: number, purged: { closed_at: string } | null) => ({
    lot_id: lotId,
    upstream_rev,
    queue_rev: queueRevOf(lotId),
    snapshot: null,
    purged,
  });
  expect(detail.current).toEqual([
    {
      lot_id: lot("live"),
      upstream_rev: 41,
      queue_rev: queueRevOf(lot("live")),
      snapshot: {
        name: "lot",
        color: 0,
        closed_at: null,
        created_by: "via:abcd1234:deck",
        created_at: "2026-01-01T00:00:00.000Z",
        members: [card("x")],
        waves: [[card("x")]],
        execution_refs: ["run-live"],
      },
      purged: null,
    },
    absent(lot("gone"), 42, { closed_at: closedAt }),
    absent(lot("again"), 43, { closed_at: closedAt }),
    absent(lot("never"), 0, null),
    expect.objectContaining({
      lot_id: lot("other"),
      queue_rev: queueRevOf(lot("other")),
      snapshot: expect.objectContaining({
        created_by: "deck",
        members: [card("y"), card("z")],
        waves: [[card("y")], [card("z")]],
        execution_refs: ["run-other"],
      }),
    }),
  ]);
  expect(queueRevOf(lot("other"))).not.toBe(queueRevOf(lot("live")));
  expect(queueRevOf(lot("live"))).toBeGreaterThan(0);
  expect([detail.default_queue_rev, detail.default_queue_rev > 0]).toEqual([queueRevOf("default"), true]);
}, 30_000);

test("a mutation on a lot kept after its purge is judged on the lot, not on the tombstone", async () => {
  const { project, lot, card } = await offlineProject(
    "kept",
    ["bare", "bare-to", "held", "held-to"],
    [
      ["a", null, null],
      ["b", null, null],
    ]
  );
  const closedAt = "2026-03-01T00:00:00.000Z";
  const takeOut = async (from: string, name: string, kept: boolean) => {
    purgeLot(project, lot(from), closedAt);
    remakeClosedLot(project, lot(from), closedAt);
    if (kept) keepLot(project, lot(from), new Date().toISOString());
    lotSql(offline, "UPDATE roadmap_items SET status = 'done', lot_id = ? WHERE id = ?", lot(from), card(name));
    const to = lot(`${from}-to`);
    const ops = [moveCards([card(name)], lot(from), to)];
    return mutate(envelope(project, [lotEntry(project, lot(from)), lotEntry(project, to)], [], ops));
  };

  const unkept = await takeOut("bare", "a", false);
  const kept = await takeOut("held", "b", true);

  expect([unkept.body.outcome, unkept.body.reasons]).toEqual(["conflict", ["purged"]]);
  expect([kept.body.outcome, kept.body.reasons]).toEqual(["applied", undefined]);
}, 30_000);

test("a lot an import brings back by force is judged on the lot, not on its tombstone", async () => {
  const { project, lot, card } = await offlineProject("forced", ["gone", "gone-to"], [["a", null, null]]);
  lotSql(offline, "UPDATE roadmap_items SET status = 'done' WHERE id = ?", card("a"));
  purgeLot(project, lot("gone"), "2026-03-01T00:00:00.000Z");

  const brought = await post<{ lots_created?: string[]; error?: string }>(`${offline.url}/roadmap/import-lots`, {
    format: ROADMAP_FILE_FORMAT,
    project_key: project,
    by: "restorer",
    force: true,
    lots: [
      {
        id: lot("gone"),
        name: "lot",
        created_by: "deck",
        created_at: "2026-01-01T00:00:00.000Z",
        closed_at: null,
        color: 0,
        members: [{ card: card("a"), rank: null }],
      },
    ],
  });
  expect(brought.body.lots_created, brought.body.error).toEqual([lot("gone")]);
  const moved = await mutate(
    envelope(project, [lotEntry(project, lot("gone")), lotEntry(project, lot("gone-to"))], [], [moveCards([card("a")], lot("gone"), lot("gone-to"))])
  );

  expect([moved.body.outcome, moved.body.reasons]).toEqual(["applied", undefined]);
}, 30_000);

/**
 * A mutation whose conflict names `lots` lots: it moves from `src` to `dst` cards
 * its base shows in `src`, each of them held here by a lot of its own.
 */
function wideMutation(project: string, prefix: string, lots: number) {
  const cards = lots - 2;
  const [src, dst] = [`${prefix}-src`, `${prefix}-dst`];
  for (const id of [src, dst]) {
    lotSql(
      offline,
      "INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at) VALUES (?, ?, 'wide', 'deck', '2026-01-01T00:00:00.000Z')",
      project,
      id
    );
  }
  const numbered = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)";
  lotSql(
    offline,
    `${numbered} INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at)
     SELECT ?, ? || '-lot-' || i, 'wide', 'deck', '2026-01-01T00:00:00.000Z' FROM n`,
    cards,
    project,
    prefix
  );
  lotSql(
    offline,
    `${numbered} INSERT INTO roadmap_items (id, project_key, kind, title, created_at, updated_at, lot_id)
     SELECT ? || '-card-' || i, ?, 'feature', 'wide', datetime('now'), datetime('now'), ? || '-lot-' || i FROM n`,
    cards,
    prefix,
    project,
    prefix
  );
  const ids = Array.from({ length: cards }, (_, i) => `${prefix}-card-${i + 1}`);
  const seen = seenLot(project, src);
  const base = { ...seen, snapshot: { ...seen.snapshot, members: ids } };
  return envelope(project, [lotEntry(project, src, base), lotEntry(project, dst)], [], [moveCards(ids, src, dst)]);
}

test("a mutation opens a conflict of 1000 lots, and one lot more is refused with nothing recorded", async () => {
  const [fits, wider] = [queueProject("wide-fits"), queueProject("wide-over")];
  const over = wideMutation(wider, "wider", 1001);
  const lotsOfCards = () =>
    offlineRows(offline, "SELECT id, lot_id FROM roadmap_items WHERE project_key = ? ORDER BY id", wider);
  const [cardsBefore, refusedBefore] = [lotsOfCards(), (await conflictCounts()).refused];

  const accepted = await mutate(wideMutation(fits, "fits", 1000));
  const refused = await mutate(over);
  const again = await mutate(over);

  expect([accepted.status, accepted.body.outcome, conflictsOf(fits).map((c) => c.lots.length)]).toEqual([200, "conflict", [1000]]);
  expect([refused.status, refused.body.code, again.status, again.body.code]).toEqual([
    400,
    "lot_conflict_too_wide",
    400,
    "lot_conflict_too_wide",
  ]);
  expect([conflictsOf(wider), receiptCount(offline, wider), lotsOfCards()]).toEqual([[], 0, cardsBefore]);
  expect((await conflictCounts()).refused).toBe(refusedBefore + 2);
  const detail = (
    await readConflicts(offline, { project_key: fits, lot_offline_protocol: 1, conflict_id: conflictsOf(fits)[0]!.id })
  ).body.lot_conflicts![0] as RoadmapLotConflictDetail;
  expect([detail.current.length, detail.current.filter((c) => c.snapshot?.members.length === 1).length]).toEqual([1000, 998]);
}, 30_000);

test("a mutation joining conflicts is refused when their lots together pass 1000, and leaves them as they were", async () => {
  const project = queueProject("wide-merge");
  for (const prefix of ["first", "second", "third"]) {
    expect((await mutate(wideMutation(project, prefix, prefix === "third" ? 300 : 600))).body.outcome).toBe("conflict");
  }
  const before = conflictsOf(project);
  const receipts = receiptCount(offline, project);

  const past = await unseen(project, ["first-src", "second-src"]);

  expect([past.status, past.body.code]).toEqual([400, "lot_conflict_too_wide"]);
  expect([conflictsOf(project), receiptCount(offline, project)]).toEqual([before, receipts]);
  const within = await unseen(project, ["first-src", "third-src"]);
  expect([within.body.outcome, conflictsOf(project).filter((c) => c.merged_into === null).map((c) => c.lots.length)]).toEqual([
    "conflict",
    [900, 600],
  ]);
}, 30_000);

/** The answer of the offline broker to one request, with the number of statements it asked its database for. */
async function counted(route: string, body: unknown) {
  const res = await fetch(`${offline.url}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, [COUNT_QUERIES_HEADER]: "1" },
    body: JSON.stringify(body),
  });
  const queries = Number(res.headers.get(QUERY_COUNT_HEADER) ?? Number.NaN);
  return { status: res.status, queries, body: (await res.json()) as MutationBody };
}

test("a conflict stored past 1000 lots is refused in detail before any of its lots is read", async () => {
  const project = queueProject("stored-wide");
  lotSql(
    offline,
    `INSERT INTO roadmap_sync_conflicts (conflict_id, project_key, revision, lot_ids, card_ids, bases, branches, reasons)
     SELECT 'stored-wide', ?, 1, json_group_array('stored-' || value), '[]', '[]', '[]', '[]'
       FROM json_each(?)`,
    project,
    JSON.stringify(Array.from({ length: 1001 }, (_, i) => i))
  );
  const detail = (conflict_id: string) =>
    counted("/roadmap/sync/conflicts", { project_key: project, lot_offline_protocol: 1, conflict_id });

  const absent = await detail("no-such-conflict");
  const wide = await detail("stored-wide");

  expect([wide.status, wide.body.code, "lot_conflicts" in wide.body]).toEqual([409, "lot_conflict_too_wide", false]);
  expect([absent.status, absent.queries > 0, wide.queries]).toEqual([404, true, absent.queries]);
}, 30_000);

test("the heads of conflicts holding facts are served in as many reads as those of no conflict", async () => {
  const { project, lot } = await offlineProject("heads-reads", ["a"]);
  for (const id of ["heads-reads-one", "heads-reads-two"]) await pushFacts(offline, twice(project, id, lot("a")));
  const read = (of: string) =>
    counted("/roadmap/sync/conflicts", { project_key: of, lot_offline_protocol: 1, lot_conflict_heads: true });

  const [none, held] = [await read(queueProject("heads-reads-none")), await read(project)];

  expect((held.body as { lot_conflict_heads?: unknown[] }).lot_conflict_heads).toHaveLength(2);
  expect([none.queries > 0, held.queries]).toEqual([true, none.queries]);
}, 30_000);

test("a mutation is judged in as many reads for 1000 lots as for one", async () => {
  /** `lots` lots, one base unknown so that nothing is replayed, and one card in no lot passing through them. */
  const unreplayed = async (lots: number) => {
    const { project, lot, card } = await offlineProject(`reads-${lots}`, [], [["x", null, null]]);
    const ids = Array.from({ length: lots }, (_, i) => lot(`${i}`));
    const seen = { name: "lot", color: 0, closed_at: null, created_by: "deck", created_at: "2026-01-01T00:00:00.000Z" };
    const base = { kind: "known", upstream_rev: 1, snapshot: { ...seen, members: [], waves: [], execution_refs: [] } };
    const entries = ids.map((id, i) => ({ lot_id: id, base: i === 0 ? null : base, execution_refs: [] }));
    const ops =
      lots === 1
        ? [moveCards([card("x")], null, ids[0]!)]
        : Array.from({ length: lots / 2 }, (_, i) => moveCards([card("x")], ids[2 * i]!, ids[2 * i + 1]!));
    return counted("/roadmap/sync/queue-delta", envelope(project, entries, [], ops));
  };
  /** A card walked from lot to lot over known bases, replayed and compared against lots this broker never held. */
  const replayed = async (lots: number) => {
    const { project, lot, card } = await offlineProject(`walk-${lots}`, [], [["x", null, null]]);
    const ids = Array.from({ length: lots }, (_, i) => lot(`${i}`));
    const seen = { name: "lot", color: 0, closed_at: null, created_by: "deck", created_at: "2026-01-01T00:00:00.000Z" };
    const entries = ids.map((id, i) => ({
      lot_id: id,
      base: { kind: "known", upstream_rev: 1, snapshot: { ...seen, members: i === 0 ? [card("x")] : [], waves: [], execution_refs: [] } },
      execution_refs: [],
    }));
    const ops =
      lots === 1
        ? [moveCards([card("x")], ids[0]!, null)]
        : Array.from({ length: lots - 1 }, (_, i) => moveCards([card("x")], ids[i]!, ids[i + 1]!));
    return counted("/roadmap/sync/queue-delta", envelope(project, entries, [], ops));
  };

  const [one, thousand] = [await unreplayed(1), await unreplayed(1000)];
  const [short, long] = [await replayed(1), await replayed(501)];

  expect([one.body.reasons, thousand.body.reasons]).toEqual([["unknown_base"], ["unknown_base"]]);
  expect([short.body.reasons, long.body.reasons]).toEqual([["remote_absent"], ["remote_absent"]]);
  expect([one.queries > 0, thousand.queries]).toEqual([true, one.queries]);
  expect([short.queries > 0, long.queries]).toEqual([true, short.queries]);
}, 30_000);

test("the relayed creator lookup walks the bases a mutation lists and reaches each lot by its id", async () => {
  const { project, lot } = await offlineProject("creator-plan", ["a"]);
  await mutate(envelope(project, [lotEntry(project, lot("a"))], [renameLot(lot("a"), "mine")], []));

  const plan = JSON.parse(readFileSync(planLog, "utf8").trim().split("\n").at(-1)!) as string[];
  const lotRow = plan.find((row) => /\bl\b/.test(row)) ?? "";

  expect([/\bseen\b/.test(plan[0]!), /\bid=\?/.test(lotRow)], plan.join(" | ")).toEqual([true, true]);
}, 30_000);

test("the closed lot sweep counts retention from the later of closure and keeping, which a new insert forgets", async () => {
  const project = queueProject("kept-sweep");
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  for (const [lotId, closed_at, kept_at] of [
    ["sweep-kept", ago(40), ago(1)],
    ["sweep-kept-long-ago", ago(40), ago(31)],
    ["sweep-closed-lately", ago(1), ago(31)],
    ["sweep-never-kept", ago(40), null],
    ["sweep-unreadable", ago(40), "some day"],
  ] as const) {
    remakeClosedLot(project, lotId, closed_at);
    keepLot(project, lotId, kept_at);
  }
  const left = () =>
    offlineRows<{ id: string }>(offline, "SELECT id FROM roadmap_lots WHERE project_key = ? ORDER BY id", project).map((row) => row.id);

  const swept = await fetch(`${offline.url}/admin/purge-messages`, { headers: { authorization: `Bearer ${TOKEN}` } });

  expect([swept.status, left()]).toEqual([200, ["sweep-closed-lately", "sweep-kept", "sweep-unreadable"]]);
  remakeClosedLot(project, "sweep-kept-long-ago", ago(40));
  expect(
    offlineRows(offline, "SELECT kept_at FROM roadmap_lot_sync_state WHERE project_key = ? AND lot_id = 'sweep-kept-long-ago'", project)
  ).toEqual([{ kept_at: null }]);
}, 30_000);

// ----- the operator's direct resolution of a lot conflict -----

type ResolveBody = Partial<RoadmapSyncLotResolveResponse> & {
  error?: string;
  code?: string;
  reasons?: string[];
  revision?: number;
  merged_into?: string;
};

const resolveRoute = () => `${offline.url}/roadmap/sync/resolve`;
const resolve = (body: Record<string, unknown>) => post<ResolveBody>(resolveRoute(), deckAuthored(body, "/roadmap/sync/resolve"));

/** A body an operator signs under the author name given. */
function signedAs(by: string, payload: Record<string, unknown>, operator = FIXTURE_OPERATOR) {
  const body = { ...payload, by, public_key: operator.publicKey };
  const credential = { kind: "operator" as const, operator_id: deriveOperatorId(operator.publicKey) };
  return { ...body, auth: buildAuthProof(operator.privateKey, body, credential) };
}
const openConflictOf = (project: string) => conflictsOf(project).find((c) => c.merged_into === null)!.id;

type Change = { restore?: unknown[]; meta?: unknown[]; ops?: unknown[] };

/** The operator's decision on one conflict, over the revisions its detail shows now. */
async function decision(project: string, change: Change = {}, conflict_id = openConflictOf(project)) {
  const read = await readConflicts(offline, { project_key: project, lot_offline_protocol: 1, conflict_id });
  const detail = read.body.lot_conflicts![0] as RoadmapLotConflictDetail;
  const { restore, meta = [], ops = [] } = change;
  const passes = (ops as { from?: unknown; to?: unknown }[]).some((op) => op.from === "default" || op.to === "default");
  const lots = [
    ...detail.current.map(({ lot_id, upstream_rev }) => ({ lot_id, expected_upstream_rev: upstream_rev })),
    ...(passes ? [{ lot_id: "default", expected_upstream_rev: detail.default_queue_rev }] : []),
  ];
  return {
    target: "lot_conflict",
    route: "/roadmap/sync/resolve",
    broker_id: read.body.broker_id!,
    project_key: project,
    conflict_id,
    revision: detail.revision,
    resolution_id: crypto.randomUUID(),
    resolution: { lots, ...(restore ? { restore } : {}), meta, ops },
  };
}

/** Everything a resolution may write, for one project. */
const heldBy = (project: string) =>
  [
    "SELECT * FROM roadmap_lots WHERE project_key = ? ORDER BY id",
    "SELECT lot_id, relayed_created_by, kept_at FROM roadmap_lot_sync_state WHERE project_key = ? ORDER BY lot_id",
    "SELECT id, lot_id, queue, updated_by, locked FROM roadmap_items WHERE project_key = ? ORDER BY id",
    "SELECT conflict_id, revision, resolution_id, merged_into FROM roadmap_sync_conflicts WHERE project_key = ? ORDER BY conflict_id",
    "SELECT lot_id, conflict_id FROM roadmap_sync_conflict_lots WHERE project_key = ? ORDER BY lot_id, conflict_id",
    "SELECT resolution_id FROM roadmap_lot_resolutions WHERE project_key = ?",
  ].map((sql) => offlineRows(offline, sql, project));

/** The refusal a resolution gets, after checking that it wrote nothing. */
async function refusedWith(project: string, body: Record<string, unknown>, send = resolve) {
  const before = heldBy(project);
  const answer = await send(body);
  expect(heldBy(project), "a refused resolution writes nothing").toEqual(before);
  return [answer.status, answer.body.code, answer.body.reasons];
}

const blocked = (...reasons: string[]) => [409, "lot_resolution_blocked", reasons];

/**
 * A conflict over lots `a` and `b`: `a` renamed on both sides while the replica
 * moved card `x` from `a` to `b`.
 */
async function disputed(name: string, cards: Array<[string, string, number | null]> = [["x", "a", 1], ["y", "b", 1]]) {
  const world = await offlineProject(name, ["a", "b"], cards);
  const { project, lot, card } = world;
  const entries = [lotEntry(project, lot("a")), lotEntry(project, lot("b"))];
  renameUpstream(project, lot("a"), "theirs");
  const ops = [moveCards([card("x")], lot("a"), lot("b"))];
  const sent = await mutate(envelope(project, entries, [renameLot(lot("a"), "mine")], ops));
  expect(sent.body.outcome).toBe("conflict");
  return { ...world, conflict: sent.body.conflict_id! };
}

const placedAt = (project: string) =>
  offlineRows<{ id: string; lot_id: string | null; queue: number | null; updated_by: string | null }>(
    offline,
    "SELECT id, lot_id, queue, updated_by FROM roadmap_items WHERE project_key = ? ORDER BY id",
    project
  ).map((row) => [row.id, row.lot_id, row.queue, row.updated_by]);

test("a resolution writes its lots and cards, closes the conflict, and answers its retry from the receipt", async () => {
  const { project, lot, card, conflict } = await disputed("resolve-apply", [
    ["x", "a", 1],
    ["y", "b", 1],
    ["d", "default", 1],
  ]);
  const body = await decision(project, {
    meta: [renameLot(lot("a"), "chosen")],
    ops: [moveCards([card("x")], lot("a"), "default"), moveCards([card("y")], lot("b"), lot("a"))],
  });

  const applied = await resolve(body);

  expect([applied.status, applied.body.error]).toEqual([200, undefined]);
  const { lots, items, default_queue_rev, ...answered } = applied.body as RoadmapSyncLotResolveResponse;
  expect(answered).toEqual({ resolution_id: body.resolution_id, conflict_id: conflict, outcome: "resolved", replayed: false });
  expect(lots.map((l) => [l.lot_id, l.snapshot!.name, l.snapshot!.members])).toEqual([
    [lot("a"), "chosen", [card("y")]],
    [lot("b"), "lot", []],
  ]);
  expect(items.map((row) => [row.id, row.lot_id]).sort()).toEqual([
    [card("x"), "default"],
    [card("y"), lot("a")],
  ]);
  expect(default_queue_rev).toBe(await queueRevOf(offline, project));
  expect(placedAt(project)).toEqual([
    [card("d"), "default", 1, expect.anything()],
    [card("x"), "default", null, "deck"],
    [card("y"), lot("a"), null, "deck"],
  ]);
  expect([lotNames(project).map(([, name]) => name), indexedLots(project)]).toEqual([["chosen", "lot"], []]);
  expect(
    offlineRows(offline, "SELECT conflict_id, resolved_by, length(digest) AS digest FROM roadmap_lot_resolutions WHERE project_key = ?", project)
  ).toEqual([{ conflict_id: conflict, resolved_by: "deck", digest: 64 }]);

  const written = heldBy(project);
  const listed = body.resolution.lots;
  const retried = await resolve({ ...body, resolution: { ...body.resolution, lots: [...listed].reverse() } });
  expect([retried.status, retried.body]).toEqual([200, { ...applied.body, replayed: true }]);
  const colleague = await post<ResolveBody>(resolveRoute(), signedAs("deck", body, SECOND_OPERATOR));
  expect([colleague.status, colleague.body]).toEqual([200, { ...applied.body, replayed: true }]);
  const other = { ...body, resolution: { ...body.resolution, meta: [renameLot(lot("a"), "other")] } };
  expect(await refusedWith(project, other)).toEqual([409, "lot_resolution_reused", undefined]);
  const again = await resolve({ ...body, resolution_id: crypto.randomUUID() });
  expect([again.status, again.body.code, again.body.revision]).toEqual([409, "lot_conflict_stale", body.revision]);
  expect(heldBy(project)).toEqual(written);
  lotSql(offline, "UPDATE roadmap_lot_resolutions SET resolved_by = 'via:replica-:deck' WHERE project_key = ?", project);
  expect(await refusedWith(project, body)).toEqual([409, "lot_resolution_reused", undefined]);

  const next = await mutate(envelope(project, [lotEntry(project, lot("a"))], [renameLot(lot("a"), "later")], []));
  expect(next.body.outcome).toBe("applied");
}, 30_000);

test("a resolution takes the operator's proof made for this door and this broker, on an upstream receiving offline lots", async () => {
  const { project } = await disputed("resolve-gates");
  const body = await decision(project);
  const agent = await post<RegisterResponse>(`${offline.url}/register`, {
    pid: livePid(),
    cwd: "/work/resolve-agent",
    git_root: null,
    tty: null,
    summary: "",
    host: "sync-host",
    client_pid: livePid(),
    project_key: project,
    group_id: "default",
    group_secret_hash: null,
  });
  const before = heldBy(project);

  const answers = await Promise.all(
    [
      { ...body, by: agent.body.peer_id, instance_token: agent.body.instance_token },
      { ...body, by: "nobody-proven" },
      { ...body, by: "deck" },
      signedAs("operator", body),
      signedAs("system", body),
    ].map((sent) => post<ResolveBody>(resolveRoute(), sent))
  );

  expect(answers.map((a) => [a.status, a.body.code])).toEqual([
    [403, "lot_resolution_unproven"],
    [403, "lot_resolution_unproven"],
    [401, undefined],
    [403, "lot_resolution_unproven"],
    [403, "lot_resolution_unproven"],
  ]);
  for (const [over, status, code] of [
    [{ route: "/roadmap/sync/push" }, 403, "lot_resolution_misbound"],
    [{ broker_id: "another-broker" }, 403, "lot_resolution_misbound"],
    [{ project_key: project.toUpperCase() }, 400, "lot_resolution_invalid"],
    [{ revision: 0 }, 400, "lot_resolution_invalid"],
    [{ revision: "1" }, 400, "lot_resolution_invalid"],
    [{ resolution_id: "short" }, 400, "lot_resolution_invalid"],
    [{ conflict_id: "" }, 400, "lot_resolution_invalid"],
    [{ resolution: { lots: [] } }, 400, "lot_resolution_invalid"],
    [{ conflict_id: "no-such-conflict" }, 404, "lot_conflict_unknown"],
    [{ project_key: `${project}-else` }, 404, "lot_conflict_unknown"],
    [{ revision: body.revision + 1 }, 409, "lot_conflict_stale"],
  ] as const) {
    const answer = await resolve({ ...body, ...over });
    expect([over, answer.status, answer.body.code]).toEqual([over, status, code]);
  }
  expect(heldBy(project)).toEqual(before);

  const flagOff = await post<ResolveBody>(`${shared.url}/roadmap/sync/resolve`, deckAuthored(body, "/roadmap/sync/resolve"));
  expect([flagOff.status, Object.keys(flagOff.body), flagOff.body.error!.includes("replica broker only")]).toEqual([409, ["error"], true]);
  const tokenless = await fetch(`${openOffline.url}/roadmap/sync/resolve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(deckAuthored(body, "/roadmap/sync/resolve")),
  });
  const refusal = (await tokenless.json()) as ResolveBody;
  expect([tokenless.status, refusal.error!.includes("broker_token")]).toEqual([403, true]);
}, 30_000);

test("a resolution body is measured before it is parsed, under the offline flag only", async () => {
  const send = async (b: TestBroker, bytes: number) => {
    const res = await fetch(`${b.url}/roadmap/sync/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: "x".repeat(bytes),
    });
    return [res.status, ((await res.json()) as ResolveBody).code];
  };

  expect(await openUpload(offline, "Content-Length: 2097153", "", "", "/roadmap/sync/resolve")).toMatchObject({
    status: "413",
    code: "lot_resolution_too_large",
    closing: true,
  });
  expect(await send(offline, 2_097_152)).toEqual([400, undefined]);
  expect(await send(shared, 2_097_153)).toEqual([400, undefined]);
}, 30_000);

test("a merged conflict names its last survivor, and one stored past 1000 lots is not resolved", async () => {
  const project = queueProject("resolve-ends");
  const seed = (conflict_id: string, merged_into: string | null, lots: number) =>
    lotSql(
      offline,
      `INSERT INTO roadmap_sync_conflicts (conflict_id, project_key, revision, lot_ids, card_ids, bases, branches, reasons, merged_into)
       SELECT ?, ?, 1, json_group_array('ends-' || value), '[]', '[]', '[]', '[]', ? FROM json_each(?)`,
      conflict_id,
      project,
      merged_into,
      JSON.stringify(Array.from({ length: lots }, (_, i) => i))
    );
  seed("ends-first", "ends-second", 1);
  seed("ends-second", "ends-last", 1);
  seed("ends-last", null, 1);
  seed("ends-wide", null, 1001);
  const sent = async (conflict_id: string) => ({ ...(await decision(project, {}, "ends-last")), conflict_id });

  const merged = await resolve(await sent("ends-first"));

  expect([merged.status, merged.body.code, merged.body.merged_into]).toEqual([409, "lot_conflict_merged", "ends-last"]);
  expect(await refusedWith(project, await sent("ends-wide"))).toEqual([409, "lot_conflict_too_wide", undefined]);
}, 30_000);

test("a resolution the current state refuses is answered with its own code, and writes nothing", async () => {
  const { project, lot, card } = await disputed("resolve-state");
  const body = await decision(project);
  const [first, ...rest] = body.resolution.lots;
  const listing = (lots: unknown[]) => ({ ...body, resolution: { ...body.resolution, lots } });

  expect(await refusedWith(project, listing([{ ...first!, expected_upstream_rev: first!.expected_upstream_rev + 1 }, ...rest]))).toEqual([
    409,
    "lot_resolution_stale",
    undefined,
  ]);
  expect(await refusedWith(project, listing(rest))).toEqual([400, "lot_resolution_invalid", undefined]);
  expect(await refusedWith(project, await decision(project, { meta: [closeLot(lot("a"))] }))).toEqual(blocked("card_state"));
  remakeClosedLot(project, lot("held"), "2026-03-01T00:00:00.000Z");
  const create = { op: "create", lot_id: lot("held"), name: "new", color: null, created_by: "deck", created_at: "2026-01-05T00:00:00.000Z" };
  const taking = await decision(project, { meta: [create], ops: [moveCards([card("x")], lot("a"), lot("held"))] });
  expect(await refusedWith(project, taking)).toEqual([400, "lot_resolution_invalid", undefined]);
  lotSql(offline, "UPDATE roadmap_items SET kind = 'directive' WHERE id = ?", card("x"));
  const move = await decision(project, { ops: [moveCards([card("x")], lot("a"), lot("b"))] });
  expect(await refusedWith(project, move)).toEqual([400, "lot_directive", undefined]);
}, 30_000);

const holdExecution = (project: string, lotId: string) =>
  lotSql(
    offline,
    `INSERT INTO roadmap_lot_executions (project_key, lot_id, epoch, state, operator_id, group_id, run_ref,
       controller_ref, controller_peer_id, started_at, interrupted_at, interrupted_reason)
     VALUES (?, ?, 1, 'interrupted', 'op', 'group', 'run', 'ref', 'peer', datetime('now'), datetime('now'), 'gone')`,
    project,
    lotId
  );

test("a lot under execution takes no write, the conflict resolved without a change does", async () => {
  const { project, lot, card } = await disputed("resolve-executing");
  const made = lot("made");
  const create = { op: "create", lot_id: made, name: "made", color: null, created_by: "deck", created_at: "2026-01-05T00:00:00.000Z" };
  holdExecution(project, made);
  const creating = await decision(project, { meta: [create], ops: [moveCards([card("x")], lot("a"), made)] });
  expect(await refusedWith(project, creating)).toEqual(blocked("open_execution"));
  holdExecution(project, lot("a"));
  const moving = await decision(project, { ops: [moveCards([card("x")], lot("a"), lot("b"))] });
  expect(await refusedWith(project, moving)).toEqual(blocked("open_execution"));

  const kept = await resolve(await decision(project));

  expect([kept.status, kept.body.outcome, kept.body.items]).toEqual([200, "resolved", []]);
  expect(indexedLots(project)).toEqual([]);
}, 30_000);

test("a lot new to the conflict that another open conflict names is refused", async () => {
  const { project, lot, card, conflict } = await disputed("resolve-taken");
  const made = lot("made");
  lotSql(
    offline,
    `INSERT INTO roadmap_sync_conflicts (conflict_id, project_key, revision, lot_ids, card_ids, bases, branches, reasons)
     VALUES ('resolve-taken-other', ?, 1, ?, '[]', '[]', '[]', '[]')`,
    project,
    JSON.stringify([made])
  );
  lotSql(offline, "INSERT INTO roadmap_sync_conflict_lots VALUES (?, ?, 'resolve-taken-other')", project, made);
  const create = { op: "create", lot_id: made, name: "made", color: null, created_by: "someone", created_at: "2000-01-01T00:00:00.000Z" };
  const change = { meta: [create], ops: [moveCards([card("x")], lot("a"), made)] };
  expect(await refusedWith(project, await decision(project, change, conflict))).toEqual(blocked("identity"));
  lotSql(offline, "UPDATE roadmap_sync_conflicts SET resolution_id = 'settled' WHERE conflict_id = 'resolve-taken-other'");
  const since = new Date().toISOString();

  const applied = await resolve(await decision(project, change, conflict));

  expect([applied.status, applied.body.lots!.map((l) => l.lot_id)]).toEqual([200, [lot("a"), lot("b"), made]]);
  const [row] = offlineRows<{ created_by: string; created_at: string; shown: string | null }>(
    offline,
    `SELECT l.created_by, l.created_at, s.relayed_created_by AS shown FROM roadmap_lots l
       JOIN roadmap_lot_sync_state s ON s.project_key = l.project_key AND s.lot_id = l.id
      WHERE l.project_key = ? AND l.id = ?`,
    project,
    made
  );
  expect([row!.created_by, row!.created_at >= since, row!.shown]).toEqual(["deck", true, null]);
}, 30_000);

const openCardSend = (project: string, lotId: string, cardId: string) =>
  lotSql(
    offline,
    `INSERT INTO roadmap_lot_dispatched (project_key, lot_id, epoch, card_id, operator_id, operation_id, mode, target_peer_id, sent_at)
     VALUES (?, ?, 1, ?, 'op', ?, 'lot', 'peer', datetime('now'))`,
    project,
    lotId,
    cardId,
    crypto.randomUUID()
  );

test("a resolution neither takes a card with an open send out of its lot nor closes a lot still waiting on one", async () => {
  const stranding = await disputed("resolve-strand");
  const { project, lot, card } = stranding;
  openCardSend(project, "elsewhere", card("x"));
  openCardSend(project, lot("b"), card("y"));
  const move = await decision(project, { ops: [moveCards([card("x")], lot("a"), lot("b"))] });
  expect(await refusedWith(project, move)).toEqual(blocked("open_send"));
  const staying = await decision(project, { ops: [{ op: "place", lot_id: lot("b"), ids: [card("y")], at: "start" }] });
  expect((await resolve(staying)).status).toBe(200);

  const waiting = await disputed("resolve-waiting", [
    ["x", "a", 1],
    ["z", "default", null],
  ]);
  openCardSend(waiting.project, waiting.lot("b"), waiting.card("z"));
  const close = await decision(waiting.project, { meta: [closeLot(waiting.lot("b"))] });
  expect(await refusedWith(waiting.project, close)).toEqual(blocked("open_send"));
  lotSql(offline, "UPDATE roadmap_lot_dispatched SET settled_at = datetime('now') WHERE project_key = ?", waiting.project);
  expect((await resolve(close)).status).toBe(200);
}, 30_000);

test("a locked card is neither moved nor unqueued, and a renumbered one shows no token", async () => {
  const { project, lot, card } = await disputed("resolve-locked", [
    ["x", "a", 1],
    ["y", "b", 1],
    ["w", "b", 2],
  ]);
  const token = crypto.randomUUID();
  const lock = (id: string) =>
    lotSql(offline, "UPDATE roadmap_items SET locked = 1, locked_by = 'holder', locked_by_token = ? WHERE id = ?", token, id);
  lock(card("y"));
  const unqueue = await decision(project, { ops: [{ op: "clear", lot_id: lot("b") }] });
  expect(await refusedWith(project, unqueue)).toEqual(blocked("locked"));
  const moveLocked = await decision(project, { ops: [moveCards([card("y")], lot("b"), lot("a"))] });
  expect(await refusedWith(project, moveLocked)).toEqual(blocked("locked"));

  const renumbered = await resolve(
    await decision(project, { ops: [{ op: "place", lot_id: lot("b"), ids: [card("w")], at: "start" }] })
  );

  expect([renumbered.status, renumbered.body.items!.map((row) => row.id).sort()]).toEqual([200, [card("w"), card("y")]]);
  const text = JSON.stringify(renumbered.body);
  for (const secret of [token, FIXTURE_OPERATOR_ID, "locked_by_token", "operator_id", "run_ref"]) {
    expect([secret, text.includes(secret)]).toEqual([secret, false]);
  }
}, 30_000);

test("a lot is not closed on an execution a provenance conflict leaves ambiguous", async () => {
  const { project, lot } = await disputed("resolve-ambiguous", [["x", "a", 1]]);
  const shape = openConflictOf(project);
  await pushFacts(offline, twice(project, "resolve-ambiguous-start", lot("b")));
  const close = await decision(project, { meta: [closeLot(lot("b"))] }, shape);

  expect(await refusedWith(project, close)).toEqual(blocked("fact_provenance"));
}, 30_000);

test("a restored lot comes back closed and kept under the creator it showed, and is not judged purged again", async () => {
  const { project, lot, card } = await offlineProject("resolve-restore", ["gone", "to"], [["x", "gone", null]]);
  lotSql(offline, "UPDATE roadmap_items SET status = 'done' WHERE id = ?", card("x"));
  const base = lotEntry(project, lot("gone"));
  const closedAt = "2026-03-01T00:00:00.000Z";
  lotSql(offline, "UPDATE roadmap_lot_sync_state SET relayed_created_by = 'via:abcd1234:deck' WHERE project_key = ? AND lot_id = ?", project, lot("gone"));
  purgeLot(project, lot("gone"), closedAt);
  expect((await mutate(envelope(project, [base], [renameLot(lot("gone"), "offline")], []))).body.reasons).toEqual(["purged"]);
  await pushFacts(offline, twice(project, "resolve-restore-start", lot("gone")));
  const shape = conflictsOf(project).find((c) => !c.id.startsWith("fact:"))!.id;
  const since = new Date().toISOString();

  const restored = await resolve(
    await decision(project, { restore: [{ lot_id: lot("gone"), members: [card("x")] }] }, shape)
  );

  expect([restored.status, restored.body.error]).toEqual([200, undefined]);
  expect(restored.body.lots![0]!.snapshot).toMatchObject({
    name: "lot",
    closed_at: closedAt,
    created_by: "via:abcd1234:deck",
    created_at: "2026-01-01T00:00:00.000Z",
    members: [card("x")],
  });
  const [row] = offlineRows<{ created_by: string; closed_at: string; kept_at: string }>(
    offline,
    `SELECT l.created_by, l.closed_at, s.kept_at FROM roadmap_lots l
       JOIN roadmap_lot_sync_state s ON s.project_key = l.project_key AND s.lot_id = l.id
      WHERE l.project_key = ? AND l.id = ?`,
    project,
    lot("gone")
  );
  expect([row!.created_by, row!.closed_at, row!.kept_at >= since]).toEqual(["deck", closedAt, true]);
  lotSql(offline, "UPDATE roadmap_sync_conflicts SET resolution_id = 'settled' WHERE conflict_id = 'fact:resolve-restore-start'");
  const out = [moveCards([card("x")], lot("gone"), lot("to"))];
  const after = await mutate(envelope(project, [lotEntry(project, lot("gone")), lotEntry(project, lot("to"))], [], out));
  expect([after.body.outcome, after.body.reasons]).toEqual(["applied", undefined]);
}, 30_000);

test("a lot of the conflict made offline shows the creator relayed by the replica that made it", async () => {
  const { project, lot, card } = await offlineProject("resolve-maker", ["a"], [["x", "a", 1]]);
  const made = lot("made");
  const stale = lotEntry(project, lot("a"));
  renameUpstream(project, lot("a"), "theirs");
  expect((await mutate(envelope(project, [stale], [renameLot(lot("a"), "mine")], []))).body.outcome).toBe("conflict");
  const create = { op: "create", lot_id: made, name: "made", color: null, created_by: "deck", created_at: "2026-01-05T00:00:00.000Z" };
  const entries = [lotEntry(project, lot("a")), lotEntry(project, made, { kind: "new" })];
  const move = [moveCards([card("x")], lot("a"), made)];
  await mutate({ ...envelope(project, entries, [create], move), replica_id: "second-replica" });

  const applied = await resolve(await decision(project, { meta: [create], ops: move }));

  expect([applied.status, applied.body.error]).toEqual([200, undefined]);
  expect(
    offlineRows(
      offline,
      `SELECT l.created_by, l.created_at, s.relayed_created_by AS shown FROM roadmap_lots l
         JOIN roadmap_lot_sync_state s ON s.project_key = l.project_key AND s.lot_id = l.id
        WHERE l.project_key = ? AND l.id = ?`,
      project,
      made
    )
  ).toEqual([{ created_by: "deck", created_at: "2026-01-05T00:00:00.000Z", shown: "via:second-r:deck" }]);
}, 30_000);

test("a resolved provenance conflict stops blocking closures until a new copy reopens it", async () => {
  const { project, lot } = await offlineProject("resolve-fact", ["a"]);
  const id = "resolve-fact-start";
  const [held, copy] = twice(project, id, lot("a"));
  await pushFacts(offline, [held, copy]);
  const resolved = await resolve(await decision(project, {}, `fact:${id}`));
  expect([resolved.status, indexedLots(project)]).toEqual([200, []]);

  const closed = await mutate(
    envelope(project, [lotEntry(project, lot("a"), seenLot(project, lot("a")), [held!.execution_ref])], [closeLot(lot("a"))], [])
  );
  expect(closed.body.outcome).toBe("applied");
  const state = () =>
    offlineRows(offline, "SELECT revision, resolution_id FROM roadmap_sync_conflicts WHERE conflict_id = ?", `fact:${id}`);
  const settled = state();
  await pushFacts(offline, [held, copy]);
  expect([state(), indexedLots(project)]).toEqual([settled, []]);
  await pushFacts(offline, [{ ...sendFact(project, id, "third-card"), lot_id: lot("a") }]);

  expect(state()).toEqual([{ revision: 2, resolution_id: null }]);
  expect(indexedLots(project)).toEqual([[lot("a"), `fact:${id}`]]);
}, 30_000);

// ----- the same resolution relayed by a replica, on its own route -----

/** What a replica sends for a decision its operator took over this conflict. */
function relayedBy(replica_id: string, sent: Awaited<ReturnType<typeof decision>>) {
  const { project_key, conflict_id, revision, resolution_id, resolution } = sent;
  return { replica_id, lot_resolution: { project_key, conflict_id, revision, resolution_id, resolution } };
}

const RELAY_ROUTE = "/roadmap/sync/resolve-relayed";
const relay = (body: unknown, b: TestBroker = offline) => post<ResolveBody>(`${b.url}${RELAY_ROUTE}`, body);

test("a relayed resolution is attributed to its replica, and replayed to that replica alone", async () => {
  const { project, lot, card } = await disputed("relay-apply");
  const made = lot("made");
  const create = { op: "create", lot_id: made, name: "made", color: null, created_by: "deck", created_at: "2000-01-01T00:00:00.000Z" };
  const decided = await decision(project, { meta: [create], ops: [moveCards([card("x")], lot("a"), made)] });
  const body = relayedBy(R1, decided);

  const applied = await relay(body);

  const by = "via:replica-:deck";
  expect([applied.status, applied.body.error, applied.body.outcome]).toEqual([200, undefined, "resolved"]);
  expect(applied.body.items!.map((row) => [row.id, row.lot_id, row.updated_by])).toEqual([[card("x"), made, by]]);
  expect(applied.body.lots!.at(-1)!.snapshot!.created_by).toBe(by);
  expect(offlineRows(offline, "SELECT resolved_by FROM roadmap_lot_resolutions WHERE project_key = ?", project)).toEqual([
    { resolved_by: by },
  ]);
  const retried = await relay(body);
  expect([retried.status, retried.body]).toEqual([200, { ...applied.body, replayed: true }]);
  expect(await refusedWith(project, decided)).toEqual([409, "lot_resolution_reused", undefined]);
  expect(await refusedWith(project, relayedBy(R2, decided), relay)).toEqual([409, "lot_resolution_reused", undefined]);

  const direct = await disputed("relay-direct");
  const own = await decision(direct.project);
  expect((await resolve(own)).status).toBe(200);
  expect(await refusedWith(direct.project, relayedBy(R1, own), relay)).toEqual([409, "lot_resolution_reused", undefined]);
}, 30_000);

test("the relayed door takes a replica's word on an upstream receiving offline lots, under no author of its choosing", async () => {
  const { project } = await disputed("relay-gates");
  const body = relayedBy(R1, await decision(project));
  const inside = (over: Record<string, unknown>) => ({ ...body, lot_resolution: { ...body.lot_resolution, ...over } });
  const before = [heldBy(project), factCount(offline, project)];

  for (const [sent, status, code] of [
    [{ ...body, by: "deck" }, 400, "lot_resolution_invalid"],
    [inside({ by: "deck" }), 400, "lot_resolution_invalid"],
    [inside({ resolved_by: "deck" }), 400, "lot_resolution_invalid"],
    [{ ...body, facts: [sendFact(project, "relay-gates-fact")] }, 400, "lot_resolution_invalid"],
    [{ ...body, item: {} }, 400, "lot_resolution_invalid"],
    [{ ...body, lot_resolution: null }, 400, "lot_resolution_invalid"],
    [inside({ revision: 0 }), 400, "lot_resolution_invalid"],
    [{ ...body, replica_id: "x" }, 400, undefined],
    [null, 400, undefined],
    [inside({ conflict_id: "no-such-conflict" }), 404, "lot_conflict_unknown"],
  ] as const) {
    const answer = await relay(sent);
    expect([sent, answer.status, answer.body.code]).toEqual([sent, status, code]);
  }
  const off = await relay(body, shared);
  expect([off.status, off.body.code]).toEqual([400, "lot_offline_unsupported"]);
  const replica = await relay(body, deadReplica);
  expect([replica.status, replica.body.error!.includes("replica")]).toEqual([403, true]);
  const roleless = await relay(body, noRole);
  expect([roleless.status, roleless.body.error!.includes("serve_replicas")]).toEqual([403, true]);
  const bare = (url: string) => fetch(`${url}${RELAY_ROUTE}`, { method: "POST", body: JSON.stringify(body) });
  const tokenless = await bare(openOffline.url);
  expect([tokenless.status, ((await tokenless.json()) as ResolveBody).error!.includes("broker_token")]).toEqual([403, true]);
  expect((await bare(offline.url)).status).toBe(401);
  expect([heldBy(project), factCount(offline, project)]).toEqual(before);
}, 30_000);

test("a relayed resolution moves a locked card for the replica relaying its lock, while that lock lives", async () => {
  const { project, lot, card } = await disputed("relay-lock");
  const token = crypto.randomUUID();
  const lockedAgo = (age: string) =>
    lotSql(
      offline,
      "UPDATE roadmap_items SET locked = 1, locked_by = 'holder', locked_by_token = ?, lock_relay = ?, lock_relay_seen = datetime('now', ?) WHERE id = ?",
      token,
      R1,
      age,
      card("x")
    );
  const move = await decision(project, { ops: [moveCards([card("x")], lot("a"), lot("b"))] });

  lockedAgo("+0 seconds");
  expect(await refusedWith(project, relayedBy(R2, move), relay)).toEqual(blocked("locked"));
  expect(await refusedWith(project, move)).toEqual(blocked("locked"));
  lockedAgo("-1 day");
  expect(await refusedWith(project, relayedBy(R1, move), relay)).toEqual(blocked("locked"));
  lockedAgo("+0 seconds");

  const moved = await relay(relayedBy(R1, move));
  expect([moved.status, moved.body.items!.map((row) => row.id).includes(card("x"))]).toEqual([200, true]);
  expect(JSON.stringify(moved.body)).not.toContain(token);
}, 30_000);

test("a relayed resolution body over 2097152 bytes is refused before it is parsed, whatever the broker serves", async () => {
  const { project } = await disputed("relay-bytes");
  const body = relayedBy(R1, await decision(project));
  const send = async (route: string, wire: unknown, bytes: number) => {
    const text = JSON.stringify(wire);
    const res = await fetch(`${offline.url}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: text + " ".repeat(bytes - Buffer.byteLength(text)),
    });
    return [res.status, ((await res.json()) as ResolveBody).code];
  };
  const before = heldBy(project);

  for (const b of [offline, shared]) {
    // The body never arrives: a broker that parses before it measures never answers.
    expect(await openUpload(b, "Content-Length: 2097153", "", "", RELAY_ROUTE)).toEqual({
      status: "413",
      code: "lot_resolution_too_large",
      closing: true,
      responses: 1,
    });
  }

  expect(heldBy(project)).toEqual(before);
  expect(await send("/roadmap/sync/push", { replica_id: R1, facts: [sendFact(project, "relay-bytes-fact")] }, 2_097_153)).toEqual([
    200,
    undefined,
  ]);
  expect(await send(RELAY_ROUTE, body, 2_097_152)).toEqual([200, undefined]);
}, 30_000);

test("a content push carrying a resolution is refused and writes nothing, with or without the offline flag", async () => {
  const { project } = await disputed("relay-misrouted");
  const body = relayedBy(R1, await decision(project));
  const before = [heldBy(project), factCount(offline, project)];

  for (const b of [offline, shared]) {
    for (const sent of [body, { ...body, item: {} }, { ...body, facts: [sendFact(project, "relay-misrouted-fact")] }]) {
      const answer = await post<ResolveBody>(`${b.url}/roadmap/sync/push`, sent);
      expect([sent, answer.status, answer.body.code]).toEqual([sent, 400, "lot_resolution_misrouted"]);
    }
  }

  expect([heldBy(project), factCount(offline, project)]).toEqual(before);
}, 30_000);

test("a relayed resolution naming another broker is refused before its decision is read, and one naming this broker is answered with its id", async () => {
  const { project } = await disputed("relay-target");
  const sent = await decision(project);
  const own = sent.broker_id;
  const body = relayedBy(R1, sent);
  const answered = async (wire: unknown) => {
    const answer = await relay(wire);
    return [answer.status, answer.body.code, (answer.body as { broker_id?: string }).broker_id];
  };
  const before = heldBy(project);

  for (const wire of [body, { ...body, lot_resolution: null }, { ...body, replica_id: "x" }]) {
    expect(await answered({ ...wire, expected_broker_id: "broker-somebody-else" })).toEqual([409, "lot_broker_mismatch", own]);
  }
  expect(heldBy(project)).toEqual(before);
  const stale = { ...body, lot_resolution: { ...body.lot_resolution, revision: 99 } };
  expect(await answered({ ...stale, expected_broker_id: own })).toEqual([409, "lot_conflict_stale", own]);

  expect(await answered({ ...body, expected_broker_id: own })).toEqual([200, undefined, own]);
  expect(Object.keys((await relay(body)).body)).not.toContain("broker_id");
  expect(Object.keys((await relay(stale)).body)).not.toContain("broker_id");
}, 30_000);

test("a resolution is judged in as many reads for 1000 lots as for three", async () => {
  /** A conflict of `lots` lots, resolved as it stands, then one resolved by emptying `moved` of them into one. */
  const judged = async (lots: number, moved: number) => {
    const [still, moving] = [queueProject(`resolve-still-${lots}`), queueProject(`resolve-moving-${lots}`)];
    await mutate(wideMutation(still, `still${lots}`, lots));
    await mutate(wideMutation(moving, `moving${lots}`, lots));
    const ops = Array.from({ length: moved }, (_, i) =>
      moveCards([`moving${lots}-card-${i + 1}`], `moving${lots}-lot-${i + 1}`, `moving${lots}-dst`)
    );
    const send = async (body: Record<string, unknown>) => counted("/roadmap/sync/resolve", deckAuthored(body, "/roadmap/sync/resolve"));
    return [await send(await decision(still)), await send(await decision(moving, { ops }))] as const;
  };

  const [[narrow, narrowMoving], [wide, wideMoving]] = [await judged(3, 1), await judged(1000, 400)];

  expect([narrow, wide, narrowMoving, wideMoving].map((answer) => answer.status)).toEqual([200, 200, 200, 200]);
  expect([narrow.queries > 0, wide.queries]).toEqual([true, narrow.queries]);
  expect([narrowMoving.queries > 0, wideMoving.queries]).toEqual([true, narrowMoving.queries]);
}, 60_000);

test("a resolution of 501 changes is refused on either door before any lot it names is read", async () => {
  const { project, card } = await disputed("resolve-oversize");
  const base = await decision(project);
  const asking = (change: Change) => ({ ...base, resolution: { ...base.resolution, ...change } });
  const renames = (count: number, lots: number) =>
    Array.from({ length: count }, (_, i) => renameLot(`unheard-${i % lots}`, "renamed"));
  const oversize = [
    asking({ meta: renames(501, 1) }),
    asking({ meta: renames(501, 501) }),
    asking({
      meta: renames(499, 499),
      ops: [moveCards([card("x")], "unheard-from", "unheard-to")],
      restore: [{ lot_id: "unheard-restored", members: [] }],
    }),
  ];
  const doors = [
    (sent: typeof base) => counted("/roadmap/sync/resolve", deckAuthored(sent, "/roadmap/sync/resolve")),
    (sent: typeof base) => counted(RELAY_ROUTE, relayedBy(R1, sent)),
  ];
  const before = heldBy(project);

  for (const send of doors) {
    // A stale revision is refused on the conflict row, with no lot read yet.
    const stale = await send({ ...base, revision: base.revision + 1 });
    expect([stale.status, stale.queries > 0]).toEqual([409, true]);
    for (const sent of oversize) {
      const answer = await send(sent);
      const { code, error } = answer.body as unknown as ResolveBody;
      expect([answer.status, code]).toEqual([400, "lot_resolution_invalid"]);
      expect(error).toContain("exceeds 500 operations, changes and restorations");
      expect(answer.queries, "statements asked before the size refusal").toBe(stale.queries);
    }
  }
  expect(heldBy(project)).toEqual(before);
}, 30_000);

test("a batch of lot facts waits for another writer of the database instead of failing", async () => {
  const project = queueProject("writer-wait");
  const { answer, waited } = await behindWriter(offline, () => pushFacts(offline, [sendFact(project, "writer-wait-fact")]));
  expect({ status: answer.status, accepted: answer.body.accepted, waited }).toEqual({
    status: 200,
    accepted: ["writer-wait-fact"],
    waited: true,
  });
});
