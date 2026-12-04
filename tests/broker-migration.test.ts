import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBroker, stopBroker, post, type TestBroker, openBrokerDb } from "./_helper.ts";
import { Database } from "bun:sqlite";
import type { RoadmapItem } from "../shared/types.ts";

const brokers: TestBroker[] = [];
const seededDirs: string[] = [];
afterAll(async () => {
  for (const b of brokers) await stopBroker(b);
  for (const d of seededDirs) rmSync(d, { recursive: true, force: true });
});

test("broker boots on a db whose roadmap_context_documents predates the sync columns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-legacy-docs-"));
  seededDirs.push(dir);
  const dbPath = join(dir, "peers.db");
  const seed = new Database(dbPath);
  seed.run(
    "CREATE TABLE roadmap_context_documents (id TEXT PRIMARY KEY, roadmap_item_id TEXT NOT NULL, project_key TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL)"
  );
  seed.close();

  const b = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  brokers.push(b);

  const db = openBrokerDb(dbPath, { readonly: true });
  const cols = (db.query("PRAGMA table_info(roadmap_context_documents)").all() as { name: string }[]).map(
    (c) => c.name
  );
  const index = db
    .query("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_roadmap_context_documents_sync_rev'")
    .get();
  db.close();
  expect(cols, "legacy roadmap_context_documents was not migrated with the sync columns").toEqual(
    expect.arrayContaining(["sync_rev", "sync_dirty"])
  );
  expect(index, "sync_rev index missing after migrating a legacy roadmap_context_documents").toBeTruthy();
});

test("the Inbox provenance migration extends an older database twice over and keeps every historical NULL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-legacy-inbox-"));
  seededDirs.push(dir);
  const dbPath = join(dir, "peers.db");
  const seed = new Database(dbPath);
  seed.run(`CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, from_token TEXT NOT NULL, to_token TEXT NOT NULL,
    group_id TEXT NOT NULL, text TEXT NOT NULL, sent_at TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0)`);
  seed.run(`CREATE TABLE IF NOT EXISTS pending_approvals (
    id TEXT PRIMARY KEY, operator_id TEXT NOT NULL, origin_host TEXT NOT NULL DEFAULT '', origin_user TEXT NOT NULL DEFAULT '',
    project_key TEXT NOT NULL DEFAULT '', group_id TEXT NOT NULL DEFAULT '', from_peer TEXT NOT NULL DEFAULT '',
    session_ref TEXT NOT NULL DEFAULT '', tile_ref TEXT NOT NULL DEFAULT '', reply_route TEXT NOT NULL DEFAULT 'pty',
    reply_token TEXT NOT NULL DEFAULT '', reply_group TEXT NOT NULL DEFAULT '', last_wait_at TEXT,
    producer_secret_hash TEXT NOT NULL DEFAULT '', questions_json TEXT, answers_json TEXT, kind TEXT NOT NULL,
    title TEXT NOT NULL, question TEXT NOT NULL, options_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'pending',
    answered_via TEXT, answer_kind TEXT, answer_text TEXT, created_at TEXT NOT NULL, notif_expires_at TEXT NOT NULL,
    answered_at TEXT, delivered_at TEXT)`);
  seed.run(`CREATE TABLE approval_session_tokens (
    token_id TEXT PRIMARY KEY, operator_id TEXT NOT NULL, public_key TEXT NOT NULL, session_ref TEXT NOT NULL,
    created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT, project_key TEXT NOT NULL DEFAULT '')`);
  const now = new Date().toISOString();
  seed.run("INSERT INTO messages (from_token, to_token, group_id, text, sent_at) VALUES ('old-from', '__operator__', 'g-old', 'old note', ?)", [now]);
  seed.run(
    "INSERT INTO pending_approvals (id, operator_id, project_key, kind, title, question, created_at, notif_expires_at) VALUES ('old-approval', 'op-old', 'github.com/old/repo', 'permission', 't', 'q', ?, ?)",
    [now, now]
  );
  seed.run(
    "INSERT INTO approval_session_tokens (token_id, operator_id, public_key, session_ref, created_at, expires_at, project_key) VALUES ('old-token', 'op-old', 'pk', 'tile-1', ?, ?, 'github.com/old/repo')",
    [now, now]
  );
  seed.close();

  const b1 = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  const b2 = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  brokers.push(b2, b1);

  const db = openBrokerDb(dbPath, { readonly: true });
  const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
  const oldMessage = db
    .query(
      `SELECT inbox_operator_id, inbox_run_ref, inbox_group_id, inbox_project_key, author_instance_ref,
              author_peer_id_snapshot, source_kind, provenance_version FROM messages WHERE text = 'old note'`
    )
    .get();
  const oldApproval = db
    .query(
      `SELECT inbox_run_ref, inbox_group_id, author_instance_ref, author_peer_id_snapshot, source_kind, provenance_version
         FROM pending_approvals WHERE id = 'old-approval'`
    )
    .get();
  const oldCloseColumns = db
    .query(`SELECT close_reason, closed_by_authority, closed_by_instance_ref, closed_by_peer_id_snapshot FROM pending_approvals WHERE id = 'old-approval'`)
    .get();
  const oldInformational = db.query(`SELECT informational FROM pending_approvals WHERE id = 'old-approval'`).get();
  const oldRecommended = db.query(`SELECT recommended_option FROM pending_approvals WHERE id = 'old-approval'`).get();
  const registryRows = (db.query("SELECT COUNT(*) AS n FROM inbox_message_entries").get() as { n: number }).n;
  const oldToken = db
    .query(
      `SELECT inbox_purpose, inbox_version, run_ref, group_id, parent_token_id, caller_ref, authority, tile_hash
         FROM approval_session_tokens WHERE token_id = 'old-token'`
    )
    .get();
  db.close();

  // Each SELECT above names every added column, so a missing one throws before this line.
  expect(tables).toEqual(expect.arrayContaining(["inbox_instance_bindings", "operator_inbox_run_sessions", "inbox_message_entries"]));
  // Mutant: a backfill that promotes a historical message into the registry.
  expect(registryRows, "the registry starts empty: no historical message becomes an entry").toBe(0);
  expect(oldCloseColumns).toEqual({ close_reason: null, closed_by_authority: null, closed_by_instance_ref: null, closed_by_peer_id_snapshot: null });
  // Mutant: the column added with DEFAULT 1, or without a default.
  expect(oldInformational, "a historical approval is a blocking question, never an information").toEqual({ informational: 0 });
  expect(oldRecommended, "a historical approval recommends nothing").toEqual({ recommended_option: null });
  const nulls = (keys: string[]) => Object.fromEntries(keys.map((k) => [k, null]));
  expect(oldMessage, "a historical message is never promoted").toEqual(
    nulls(["inbox_operator_id", "inbox_run_ref", "inbox_group_id", "inbox_project_key", "author_instance_ref", "author_peer_id_snapshot", "source_kind", "provenance_version"])
  );
  expect(oldApproval, "a historical approval is never attested").toEqual(
    nulls(["inbox_run_ref", "inbox_group_id", "author_instance_ref", "author_peer_id_snapshot", "source_kind", "provenance_version"])
  );
  expect(oldToken, "a historical token stays legacy").toEqual(
    nulls(["inbox_purpose", "inbox_version", "run_ref", "group_id", "parent_token_id", "caller_ref", "authority", "tile_hash"])
  );
});

test("the sender context columns extend an older messages table twice over and leave every old row NULL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-legacy-context-"));
  seededDirs.push(dir);
  const dbPath = join(dir, "peers.db");
  const seed = new Database(dbPath);
  seed.run(`CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, from_token TEXT NOT NULL, to_token TEXT NOT NULL,
    group_id TEXT NOT NULL, text TEXT NOT NULL, sent_at TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0)`);
  seed.run("INSERT INTO messages (from_token, to_token, group_id, text, sent_at) VALUES ('old-from', 'old-to', 'g-old', 'old note', ?)", [
    new Date().toISOString(),
  ]);
  seed.close();

  const b1 = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  const b2 = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  brokers.push(b2, b1);

  const db = openBrokerDb(dbPath, { readonly: true });
  const columns = db.query("PRAGMA table_info(messages)").all() as { name: string; type: string; dflt_value: string | null }[];
  const oldRow = db.query("SELECT from_context_pct, from_context_observed_at FROM messages WHERE text = 'old note'").get();
  db.close();

  const added = Object.fromEntries(
    columns.filter((c) => c.name.startsWith("from_context_")).map((c) => [c.name, { type: c.type, dflt_value: c.dflt_value }])
  );
  expect(added, "two nullable columns without a default, added once each").toEqual({
    from_context_pct: { type: "REAL", dflt_value: null },
    from_context_observed_at: { type: "INTEGER", dflt_value: null },
  });
  expect(oldRow, "a historical message has no sample, which is not a reading of 0").toEqual({
    from_context_pct: null,
    from_context_observed_at: null,
  });
});

test("the offline lot tables, columns and index are added to an older database, twice over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-legacy-lot-sync-"));
  seededDirs.push(dir);
  const dbPath = join(dir, "peers.db");
  const first = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  brokers.push(first);
  first.proc.kill();
  await first.proc.exited;

  const added = [
    "roadmap_lot_sync_state",
    "roadmap_lot_facts",
    "roadmap_sync_conflicts",
    "roadmap_sync_conflict_lots",
    "roadmap_lot_tombstones",
    "roadmap_lot_resolutions",
    "roadmap_lot_pending_facts",
    "roadmap_lot_fact_cites",
    "roadmap_lot_fact_heads",
    "roadmap_lot_origin_quarantine",
  ];
  const downgrade = openBrokerDb(dbPath);
  downgrade.run("DROP TRIGGER IF EXISTS roadmap_lot_tombstone_ad");
  for (const { name } of downgrade
    .query(
      `SELECT name FROM sqlite_master WHERE type = 'trigger'
          AND (name LIKE 'roadmap\\_lot\\_coord\\_%' ESCAPE '\\' OR name LIKE 'roadmap\\_lot\\_pending\\_%' ESCAPE '\\')`
    )
    .all() as { name: string }[]) {
    downgrade.run(`DROP TRIGGER ${name}`);
  }
  for (const table of added) downgrade.run(`DROP TABLE ${table}`);
  downgrade.run("DROP INDEX idx_roadmap_lot_executions_ref");
  downgrade.run("ALTER TABLE roadmap_lot_executions DROP COLUMN execution_ref");
  downgrade.run("ALTER TABLE roadmap_queue_outbox DROP COLUMN bases");
  downgrade.run(
    `INSERT INTO roadmap_lot_executions
       (project_key, lot_id, epoch, state, operator_id, group_id, run_ref, controller_ref, controller_peer_id, started_at)
     VALUES ('github.com/test/legacy', 'lot', 1, 'closed', 'op', 'g', 'run', 'ref', 'peer', 'then')`
  );
  downgrade.close();

  const b1 = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  const b2 = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  brokers.push(b2, b1);

  const db = openBrokerDb(dbPath);
  try {
    const columns = (table: string) =>
      (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((column) => column.name);
    expect(added.filter((table) => columns(table).length === 0)).toEqual([]);
    expect(db.query("SELECT tbl_name FROM sqlite_master WHERE type = 'trigger' AND name = 'roadmap_lot_tombstone_ad'").all()).toEqual([
      { tbl_name: "roadmap_lots" },
    ]);
    expect(columns("roadmap_queue_outbox")).toContain("bases");
    expect(columns("roadmap_lot_sync_state")).toContain("kept_at");
    expect(columns("roadmap_lot_facts")).toContain("replica_id");
    expect(columns("roadmap_lot_facts")).toContain("written_here");
    expect(
      (db.query("PRAGMA index_info(idx_roadmap_lot_facts_own)").all() as { name: string }[]).map((column) => column.name),
      "the facts written here are read through an index"
    ).toEqual(["written_here", "seq"]);
    expect(columns("roadmap_sync_conflicts").filter((column) => column === "created_seq" || column === "merged_into")).toEqual([
      "created_seq",
      "merged_into",
    ]);
    expect(db.query("SELECT epoch, execution_ref FROM roadmap_lot_executions").all()).toEqual([
      { epoch: 1, execution_ref: null },
    ]);

    const execution = (epoch: number, ref: string | null) =>
      db.run(
        `INSERT INTO roadmap_lot_executions
           (project_key, lot_id, epoch, state, operator_id, group_id, run_ref, controller_ref, controller_peer_id, started_at, execution_ref)
         VALUES ('github.com/test/legacy', 'lot', ?, 'closed', 'op', 'g', 'run', 'ref', 'peer', 'then', ?)`,
        [epoch, ref]
      );
    execution(2, null);
    execution(3, "execution-a");
    expect(() => execution(4, "execution-a")).toThrow("UNIQUE");

    const fact = (fingerprint: string) =>
      db.run(
        `INSERT INTO roadmap_lot_facts (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload)
         VALUES ('fact', ?, 'broker', 'github.com/test/legacy', 'lot', 'execution-a', 'close', '[]', '{}')`,
        [fingerprint]
      );
    fact("first");
    expect(() => fact("second")).toThrow("UNIQUE");
  } finally {
    db.close();
  }
}, 30_000);

test("offline lots refuses legacy execution origin collisions: each is recorded at startup, no fact removed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-legacy-lot-origins-"));
  seededDirs.push(dir);
  const dbPath = join(dir, "peers.db");
  const flags = { CLAUDE_PEERS_BROKER_TOKEN: randomUUID(), CLAUDE_PEERS_SERVE_REPLICAS: "1", CLAUDE_PEERS_LOT_OFFLINE: "1" };
  const stop = async (b: TestBroker) => {
    b.proc.kill();
    await b.proc.exited;
  };
  const first = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  brokers.push(first);
  await stop(first);

  const withDb = <T>(read: (db: Database) => T): T => {
    const db = openBrokerDb(dbPath);
    try {
      return read(db);
    } finally {
      db.close();
    }
  };
  const quarantine = () =>
    withDb((db) =>
      db
        .query(
          "SELECT lot_id, execution_ref, held_origin, other_origin, source, refusals FROM roadmap_lot_origin_quarantine ORDER BY lot_id"
        )
        .all()
    );
  withDb((db) => {
    const fact = (id: string, lot: string, ref: string, origin: string) =>
      db.run(
        `INSERT INTO roadmap_lot_facts (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload)
         VALUES (?, 'print', ?, 'github.com/test/legacy', ?, ?, 'close', '[]', '{}')`,
        [id, origin, lot, ref]
      );
    fact("one", "lot-a", "exec-a", "broker-one");
    fact("two", "lot-a", "exec-a", "broker-two");
    fact("cased-one", "lot-b", "exec-b", "broker-one");
    fact("cased-two", "lot-b", "exec-b", "BROKER-ONE");
    fact("elsewhere", "lot-c", "exec-a", "broker-two");
  });

  const off = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  brokers.push(off);
  await stop(off);
  expect(quarantine(), "without offline lots nothing is judged").toEqual([]);

  // A run nothing proves live, which the startup sweep interrupts by writing a fact of its own.
  withDb((db) => {
    db.run(
      `INSERT INTO roadmap_lot_executions
         (project_key, lot_id, epoch, state, operator_id, group_id, run_ref, controller_ref, controller_peer_id, started_at, execution_ref)
       VALUES ('github.com/test/legacy', 'lot-a', 1, 'running', 'op', 'g', 'run', 'ref', 'peer', 'then', 'exec-a')`
    );
    db.run("CREATE TABLE quarantine_seen_by_interrupt (n INTEGER)");
    db.run(
      `CREATE TRIGGER witness_interrupt AFTER INSERT ON roadmap_lot_facts WHEN NEW.kind = 'interrupt'
         BEGIN INSERT INTO quarantine_seen_by_interrupt SELECT COUNT(*) FROM roadmap_lot_origin_quarantine; END`
    );
  });

  const recorded = {
    lot_id: "lot-a",
    execution_ref: "exec-a",
    held_origin: "broker-one",
    other_origin: "broker-two",
    source: "startup",
    refusals: 0,
  };
  for (const start of ["first", "second"]) {
    const on = await startBroker({ CLAUDE_PEERS_DB: dbPath, ...flags });
    brokers.push(on);
    const log = readFileSync(join(on.env.CLAUDE_PEERS_LOG_DIR!, "broker.log"), "utf8");
    await stop(on);
    expect(quarantine(), `${start} start`).toEqual([recorded]);
    expect(log).toContain("1 execution(s) stored under two origins");
  }
  expect(
    withDb((db) => db.query("SELECT n FROM quarantine_seen_by_interrupt").all()),
    "the collision is recorded before the startup sweep writes its interruption"
  ).toEqual([{ n: 1 }]);
  expect(withDb((db) => db.query("SELECT COUNT(*) AS n FROM roadmap_lot_facts").get()), "the five stored and the interruption").toEqual({
    n: 6,
  });

  withDb((db) => {
    db.run("UPDATE roadmap_lot_origin_quarantine SET source = 'push-refused', push_refused = 1, refusals = 3");
    db.run(
      "CREATE TRIGGER refuse_quarantine BEFORE UPDATE ON roadmap_lot_origin_quarantine BEGIN SELECT RAISE(ABORT, 'refused by the test'); END"
    );
  });
  const started = startBroker({ CLAUDE_PEERS_DB: dbPath, ...flags }).then((b) => brokers.push(b));
  await expect(started, "a collision that cannot be recorded stops the start").rejects.toThrow();
  withDb((db) => db.run("DROP TRIGGER refuse_quarantine"));
  const promoted = await startBroker({ CLAUDE_PEERS_DB: dbPath, ...flags });
  brokers.push(promoted);
  await stop(promoted);
  expect(quarantine(), "a stored collision suspends the lot a refused push had only recorded").toEqual([
    { ...recorded, refusals: 3 },
  ]);
  expect(withDb((db) => db.query("SELECT push_refused FROM roadmap_lot_origin_quarantine").all()), "the refused push stays told").toEqual([
    { push_refused: 1 },
  ]);
}, 60_000);

test("the open conflicts of an older database are indexed by lot, sized and given their creating replica, its pulled ones indexed, its facts left undated, twice over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-legacy-conflict-index-"));
  seededDirs.push(dir);
  const dbPath = join(dir, "peers.db");
  const first = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  brokers.push(first);
  first.proc.kill();
  await first.proc.exited;

  const downgrade = openBrokerDb(dbPath);
  downgrade.run("DROP TABLE roadmap_sync_conflict_lots");
  downgrade.run("DROP INDEX idx_roadmap_sync_conflicts_open");
  downgrade.run("DROP INDEX idx_roadmap_lot_upstream_conflicts_open");
  for (const trigger of ["derived_ai", "derived_au", "change_ai", "change_au"]) {
    downgrade.run(`DROP TRIGGER roadmap_sync_conflict_${trigger}`);
  }
  downgrade.run("DROP TRIGGER roadmap_lot_tombstone_ad");
  downgrade.run("DROP INDEX idx_roadmap_sync_conflicts_change");
  downgrade.run("DROP INDEX idx_roadmap_lot_tombstones_seq");
  downgrade.run("ALTER TABLE roadmap_lot_tombstones DROP COLUMN seq");
  downgrade.run("ALTER TABLE roadmap_sync_conflicts DROP COLUMN resolution_id");
  for (const column of ["created_by_replica", "branch_count", "branch_bytes", "execution_refs", "fingerprints", "change_seq"]) {
    downgrade.run(`ALTER TABLE roadmap_sync_conflicts DROP COLUMN ${column}`);
  }
  for (const [lot, deletedAt] of [["purged-late", "2026-03-01"], ["purged-early", "2026-02-01"]] as const) {
    downgrade.run(
      `INSERT INTO roadmap_lot_tombstones (project_key, lot_id, closed_at, final_queue_rev, deleted_at)
       VALUES ('github.com/test/legacy', ?, '2026-01-01', 0, ?)`,
      [lot, deletedAt]
    );
  }
  const shape = '[{"replica_id":"replica-one","note":"界"},{"replica_id":"replica-two"}]';
  const copies = JSON.stringify([
    { fingerprint: "f", fact: { execution_ref: "run-b" } },
    { fingerprint: "g", fact: { execution_ref: "run-a" } },
    { fingerprint: "h", fact: { execution_ref: "run-b" } },
    { fingerprint: "i", fact: null },
  ]);
  for (const [id, lots, branches, mergedInto] of [
    ["open-shape", '["a","b"]', shape, null],
    ["merged-shape", '["c"]', '[{"replica_id":"replica-two"}]', "open-shape"],
    ["fact:open", '["a"]', copies, null],
    ["fact:other", "[]", '[{"fingerprint":"z","fact":null}]', null],
  ] as const) {
    downgrade.run(
      `INSERT INTO roadmap_sync_conflicts (conflict_id, project_key, revision, lot_ids, card_ids, bases, branches, reasons, merged_into)
       VALUES (?, 'github.com/test/legacy', 1, ?, '[]', '[]', ?, '[]', ?)`,
      [id, lots, branches, mergedInto]
    );
  }
  downgrade.run("ALTER TABLE roadmap_lot_facts DROP COLUMN received_at");
  downgrade.run(
    `INSERT INTO roadmap_lot_facts (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload)
     VALUES ('held', 'f', 'broker', 'github.com/test/legacy', 'a', 'run-a', 'close', '[]', '{}')`
  );
  downgrade.close();

  const b1 = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  const b2 = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  brokers.push(b2, b1);

  const db = openBrokerDb(dbPath);
  try {
    expect(
      db
        .query(
          `SELECT l.partial, i.name FROM pragma_index_list('roadmap_lot_upstream_conflicts') l, pragma_index_info(l.name) i
            WHERE l.name = 'idx_roadmap_lot_upstream_conflicts_open' ORDER BY i.seqno`
        )
        .all(),
      "the open pulled conflicts are indexed"
    ).toEqual([
      { partial: 1, name: "project_key" },
      { partial: 1, name: "conflict_id" },
      { partial: 1, name: "revision" },
    ]);
    expect(db.query("SELECT lot_id, conflict_id FROM roadmap_sync_conflict_lots ORDER BY lot_id, conflict_id").all()).toEqual([
      { lot_id: "a", conflict_id: "fact:open" },
      { lot_id: "a", conflict_id: "open-shape" },
      { lot_id: "b", conflict_id: "open-shape" },
    ]);
    expect(
      db.query("SELECT conflict_id, created_by_replica, resolution_id FROM roadmap_sync_conflicts ORDER BY conflict_id").all()
    ).toEqual([
      { conflict_id: "fact:open", created_by_replica: null, resolution_id: null },
      { conflict_id: "fact:other", created_by_replica: null, resolution_id: null },
      { conflict_id: "merged-shape", created_by_replica: "replica-two", resolution_id: null },
      { conflict_id: "open-shape", created_by_replica: "replica-one", resolution_id: null },
    ]);
    const derived = () =>
      db
        .query(
          "SELECT conflict_id, branch_count, branch_bytes, execution_refs, fingerprints FROM roadmap_sync_conflicts ORDER BY conflict_id"
        )
        .all();
    const expected = [
      {
        conflict_id: "fact:open",
        branch_count: 4,
        branch_bytes: Buffer.byteLength(copies),
        execution_refs: '["run-a","run-b"]',
        fingerprints: '["f","g","h","i"]',
      },
      { conflict_id: "fact:other", branch_count: 1, branch_bytes: 33, execution_refs: "[]", fingerprints: '["z"]' },
      { conflict_id: "merged-shape", branch_count: 1, branch_bytes: 30, execution_refs: "[]", fingerprints: "[]" },
      {
        conflict_id: "open-shape",
        branch_count: 2,
        branch_bytes: Buffer.byteLength(shape),
        execution_refs: "[]",
        fingerprints: "[]",
      },
    ];
    expect(derived()).toEqual(expected);
    expect(db.query("SELECT fact_id, received_at FROM roadmap_lot_facts").all()).toEqual([{ fact_id: "held", received_at: null }]);

    expect(db.query("SELECT conflict_id, change_seq FROM roadmap_sync_conflicts ORDER BY change_seq").all()).toEqual([
      { conflict_id: "open-shape", change_seq: 1 },
      { conflict_id: "merged-shape", change_seq: 2 },
      { conflict_id: "fact:open", change_seq: 3 },
      { conflict_id: "fact:other", change_seq: 4 },
    ]);
    expect(db.query("SELECT lot_id, seq FROM roadmap_lot_tombstones ORDER BY seq").all()).toEqual([
      { lot_id: "purged-early", seq: 1 },
      { lot_id: "purged-late", seq: 2 },
    ]);

    // One derived column of each row drifts while its branches stay as they are.
    db.run("UPDATE roadmap_sync_conflicts SET fingerprints = '[]' WHERE conflict_id = 'fact:other'");
    db.run("UPDATE roadmap_sync_conflicts SET execution_refs = '[\"run-a\"]' WHERE conflict_id = 'fact:open'");
    db.run("UPDATE roadmap_sync_conflicts SET branch_bytes = 1 WHERE conflict_id = 'merged-shape'");
    db.run("UPDATE roadmap_sync_conflicts SET branch_count = 1 WHERE conflict_id = 'open-shape'");
    brokers.push(await startBroker({ CLAUDE_PEERS_DB: dbPath }));
    expect(derived()).toEqual(expected);
  } finally {
    db.close();
  }
}, 30_000);

test("the own facts the sent cursor of a database has passed are marked shared at each start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-legacy-shared-facts-"));
  seededDirs.push(dir);
  const dbPath = join(dir, "peers.db");
  const start = async () => {
    const broker = await startBroker({ CLAUDE_PEERS_DB: dbPath });
    brokers.push(broker);
    broker.proc.kill();
    await broker.proc.exited;
  };
  await start();

  const downgrade = openBrokerDb(dbPath);
  downgrade.run("DROP INDEX idx_roadmap_lot_facts_unshared");
  downgrade.run("ALTER TABLE roadmap_lot_facts DROP COLUMN shared");
  for (const [id, writtenHere] of [["own-passed", 1], ["pulled", 0], ["own-waiting", 1]] as const) {
    downgrade.run(
      `INSERT INTO roadmap_lot_facts (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload, written_here)
       VALUES (?, 'f', 'broker', 'github.com/test/legacy', 'a', 'run-a', 'close', '[]', '{}', ?)`,
      [id, writtenHere]
    );
  }
  const cursorOn = (db: ReturnType<typeof openBrokerDb>, fact: string) =>
    db.run(
      `INSERT OR REPLACE INTO roadmap_sync_meta (key, value)
       SELECT 'lot_facts_sent_seq', CAST(seq AS TEXT) FROM roadmap_lot_facts WHERE fact_id = ?`,
      [fact]
    );
  cursorOn(downgrade, "pulled");
  downgrade.close();
  const marks = (): unknown[] => {
    const db = openBrokerDb(dbPath);
    try {
      return db.query("SELECT fact_id, shared FROM roadmap_lot_facts ORDER BY seq").all();
    } finally {
      db.close();
    }
  };

  await start();
  expect(marks()).toEqual([
    { fact_id: "own-passed", shared: 1 },
    { fact_id: "pulled", shared: 0 },
    { fact_id: "own-waiting", shared: 0 },
  ]);

  // A broker without the column moves the cursor alone.
  const older = openBrokerDb(dbPath);
  cursorOn(older, "own-waiting");
  older.close();
  await start();
  expect(marks()).toEqual([
    { fact_id: "own-passed", shared: 1 },
    { fact_id: "pulled", shared: 0 },
    { fact_id: "own-waiting", shared: 1 },
  ]);
}, 30_000);

test("every lot of an older database gets a state row and a change number, twice over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-legacy-lot-changes-"));
  seededDirs.push(dir);
  const dbPath = join(dir, "peers.db");
  const first = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  brokers.push(first);
  first.proc.kill();
  await first.proc.exited;

  const downgrade = openBrokerDb(dbPath);
  for (const { name } of downgrade
    .query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'roadmap\\_lot\\_coord\\_%' ESCAPE '\\'")
    .all() as { name: string }[]) {
    downgrade.run(`DROP TRIGGER ${name}`);
  }
  downgrade.run("DROP INDEX idx_roadmap_lot_sync_state_change");
  downgrade.run("ALTER TABLE roadmap_lot_sync_state DROP COLUMN change_seq");
  downgrade.run("ALTER TABLE roadmap_lot_sync_state DROP COLUMN kept_at");
  for (const lot of ["b-moved", "a-unmoved"]) {
    downgrade.run(
      `INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at)
       VALUES ('github.com/test/legacy', ?, 'lot', 'deck', '2026-01-01T00:00:00.000Z')`,
      [lot]
    );
  }
  for (const [lot, revision] of [["b-moved", 7], ["c-without-a-lot", 2]] as const) {
    downgrade.run(
      "INSERT INTO roadmap_lot_sync_state (project_key, lot_id, coordination_rev) VALUES ('github.com/test/legacy', ?, ?)",
      [lot, revision]
    );
  }
  downgrade.close();

  const b1 = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  const b2 = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  brokers.push(b2, b1);

  const db = openBrokerDb(dbPath);
  try {
    expect(
      db.query("SELECT lot_id, coordination_rev, change_seq FROM roadmap_lot_sync_state ORDER BY change_seq").all()
    ).toEqual([
      { lot_id: "a-unmoved", coordination_rev: 0, change_seq: 1 },
      { lot_id: "b-moved", coordination_rev: 7, change_seq: 2 },
      { lot_id: "c-without-a-lot", coordination_rev: 2, change_seq: 3 },
    ]);
    expect(db.query("SELECT COUNT(*) AS n FROM roadmap_lot_sync_state WHERE kept_at IS NULL").get()).toEqual({ n: 3 });
  } finally {
    db.close();
  }
}, 30_000);

test("migration adds claude_cli_pid column to peers", async () => {
  const b = await startBroker();
  brokers.push(b);
  const db = openBrokerDb(b.dbPath, { readonly: true });
  const cols = db.query("PRAGMA table_info(peers)").all() as { name: string }[];
  db.close();
  expect(cols.some((c) => c.name === "claude_cli_pid")).toBe(true);
});

test("migration is idempotent on already-migrated db", async () => {
  const b1 = await startBroker();
  brokers.push(b1);
  // Restart the broker against the same DB path -- migration must not throw.
  // Note: b2.dbPath is stale (helper computes a fresh tmpDir regardless of envOverrides);
  // the broker process uses b1.dbPath via the CLAUDE_PEERS_DB env override.
  const b2 = await startBroker({ CLAUDE_PEERS_DB: b1.dbPath });
  brokers.push(b2);
  // If we got here, the second broker came up successfully.
  expect(b2.port).toBeGreaterThan(0);
});

test("first card in an empty roadmap survives a 2nd broker startup (card 5ce394ca)", async () => {
  const b1 = await startBroker();
  // Second startup against the same, still-empty db: the FTS triggers get
  // dropped and recreated a second time, which is what exposes the trigger-
  // ordering bug (roadmap_rev_ai firing before roadmap_fts_ai on an INSERT).
  const b2 = await startBroker({ CLAUDE_PEERS_DB: b1.dbPath });
  // b2 pushed before b1: both hold the SAME db file open (b1.dbPath via the
  // env override above), and afterAll stops brokers in array order. Stopping
  // b1 first would delete the shared tmpDir while b2 still has the file open,
  // leaking the directory on Windows (which cannot remove an open file).
  brokers.push(b2, b1);

  const res = await post<{ item: RoadmapItem; error?: string }>(`${b2.url}/roadmap/upsert`, {
    project_key: "github.com/vocsap/broker-migration-test",
    title: "first card in an empty roadmap",
    by: "broker-migration-fixture",
  });
  expect(res.status, `first card insert into an empty roadmap failed: ${res.status} ${JSON.stringify(res.body)}`).toBe(
    200
  );
  expect(res.body.item?.id, "upsert response is missing the created item's id").toBeTruthy();
});

test("roadmap_fts_au's AFTER UPDATE OF columns match the fts5 DDL columns (card 5ce394ca)", async () => {
  const b = await startBroker();
  brokers.push(b);
  const db = openBrokerDb(b.dbPath, { readonly: true });
  const tableSql = (
    db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'roadmap_fts'").get() as {
      sql: string;
    }
  ).sql;
  const triggerSql = (
    db.query("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'roadmap_fts_au'").get() as {
      sql: string;
    }
  ).sql;
  db.close();

  // fts5 column args sit between the opening paren and `content=`. SQLite
  // strips "IF NOT EXISTS" from the sql it stores, so this parse never
  // depends on that fragment surviving -- it only ever sees the column list.
  const tableCols = tableSql
    .slice(tableSql.indexOf("(") + 1, tableSql.indexOf("content="))
    .split(",")
    .map((c) => c.trim())
    .filter((c) => c.length > 0);

  const ofMatch = triggerSql.match(/UPDATE OF (.+?) ON roadmap_items/);
  expect(
    ofMatch,
    `roadmap_fts_au trigger sql did not match the expected "UPDATE OF ... ON roadmap_items" shape: ${triggerSql}`
  ).toBeTruthy();
  const triggerCols = (ofMatch as RegExpMatchArray)[1].split(",").map((c) => c.trim());

  expect(
    triggerCols,
    `roadmap_fts_au's AFTER UPDATE OF columns (${triggerCols.join(", ")}) must match the fts5 DDL columns (${tableCols.join(", ")}) -- a mismatch silently stops reindexing whichever column is missing from the OF clause`
  ).toEqual(tableCols);
});

test("content_updated_at is added without backfill or default: a card born before it stays NULL across two starts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-legacy-content-date-"));
  seededDirs.push(dir);
  const dbPath = join(dir, "peers.db");
  const first = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  brokers.push(first);
  const PK = "github.com/vocsap/claude-peers-mcp";
  const born = await post<{ item: RoadmapItem }>(`${first.url}/roadmap/upsert`, { project_key: PK, by: "seed", title: "born before the column" });
  expect(born.status).toBe(200);
  first.proc.kill();
  await first.proc.exited;

  const downgrade = openBrokerDb(dbPath);
  const triggers = downgrade
    .query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'roadmap_items'")
    .all() as { name: string }[];
  for (const t of triggers) downgrade.run(`DROP TRIGGER "${t.name}"`);
  downgrade.run("ALTER TABLE roadmap_items DROP COLUMN content_updated_at");
  downgrade.close();

  const b1 = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  const b2 = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  brokers.push(b2, b1);
  const fresh = await post<{ item: RoadmapItem }>(`${b2.url}/roadmap/upsert`, { project_key: PK, by: "seed", title: "born after the column" });

  const db = openBrokerDb(dbPath, { readonly: true });
  const column = (db.query("PRAGMA table_info(roadmap_items)").all() as { name: string; dflt_value: string | null; notnull: number }[]).find(
    (c) => c.name === "content_updated_at"
  );
  const old = db.query("SELECT content_updated_at FROM roadmap_items WHERE id = ?").get(born.body.item.id) as { content_updated_at: string | null };
  db.close();

  expect(column, "the migration adds the column to a table that lacks it").toBeDefined();
  expect([null, "NULL"], "no default: a default would date every historical card").toContain(column!.dflt_value);
  expect(old.content_updated_at, "a card born before the column has an unknown date").toBeNull();
  expect(fresh.body.item.content_updated_at, "a card born after the column is dated").toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});
