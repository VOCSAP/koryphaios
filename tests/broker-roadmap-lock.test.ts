// PLAN K2: agent work-lock on roadmap items. Covers the implicit lock on
// in_progress writes (non-'deck' authors), the 409 guard against another
// peer's status writes, the deck/force bypasses, the release on leaving
// in_progress, and the stale-lock sweep (TTL + owner gone).

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FIXTURE_OPERATOR,
  FIXTURE_OPERATOR_ID,
  startBroker,
  stopBroker,
  get,
  post,
  livePid,
  discoverRoadmapRoutes,
  type TestBroker,
  deckAuthored,
  lotAuthored,
  openBrokerDb,
  createNamedLot,
  grantLotParticipant,
  groupId,
  lotExecutionRow,
  mintRunCredential,
  registerAttestedInstance,
  seedLotExecution,
  sha256Hex,
  type NamedLot,
  type RunCredential,
} from "./_helper.ts";
import { ROADMAP_IMPORT_COLUMNS, findUncoveredRoadmapColumns, type RoadmapItem } from "../shared/types.ts";
import { buildAuthProof, deriveOperatorId, generateCredential } from "../shared/approval.ts";
import { scrubEnv } from "./_scrub-env.ts";

let broker: TestBroker;

const OTHER_OPERATOR = generateCredential();

beforeAll(async () => {
  broker = await startBroker({}, { trustedOperators: [FIXTURE_OPERATOR.publicKey, OTHER_OPERATOR.publicKey] });
});

afterAll(async () => {
  await stopBroker(broker);
});

const PK = "github.com/vocsap/lock-repo";

type UpsertRes = { item: RoadmapItem; held_by_you?: boolean };

async function add(fields: Record<string, unknown>): Promise<RoadmapItem> {
  const res = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: "test-peer",
    ...fields,
  });
  expect(res.status).toBe(200);
  return res.body.item;
}

async function patch(
  id: string,
  by: string,
  fields: Record<string, unknown>
): Promise<{ status: number; item?: RoadmapItem; error?: string }> {
  // Card 39c40571 layer 2: 'deck' names the operator and its writes must now be
  // SIGNED. Signed here rather than swapped for another author, because these
  // tests are precisely about the deck's lock exemptions -- switching the
  // author would keep them green while they stopped covering that path.
  //
  // READ THIS BEFORE ADDING A TEST. The ternary signs EVERY by:'deck' write
  // that goes through this helper, silently and without the caller asking. So
  // an assertion written here to prove that an UNSIGNED deck write is REFUSED
  // would be signed on its way out and would pass while testing the opposite.
  // Any layer-2 refusal case must post its body directly, as
  // broker-roadmap-author-auth.test.ts does.
  const body =
    by === "deck" ? deckAuthored({ id, ...fields }, "/roadmap/upsert") : { id, by, ...fields };
  const res = await post<UpsertRes & { error?: string }>(`${broker.url}/roadmap/upsert`, body);
  return { status: res.status, item: res.body.item, error: res.body.error };
}

// House pattern for every sweep-timing assertion in this file (card fc444eda
// review finding, then reused for the TTL-sweep test below on the same
// finding: a fixed `Bun.sleep` grounds the assertion in elapsed wall-clock
// time instead of the real condition, so it either wakes before the async
// sweep interval has ticked -- a flake, not a bug -- or, if padded to the
// worst case, wastes that margin on every fast run). Poll the real condition
// with a generous deadline instead: `check()` reports whether it's done and
// what it last observed; polling costs only the wall time actually used, so
// a wide ceiling is free when things are fast and honest when they are not.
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
  throw new Error(
    `pollUntil timed out after ${budgetMs}ms; last observed: ${JSON.stringify(last)}`
  );
}

// ----- implicit lock / unlock -----

test("agent write of status=in_progress locks the item under its peer_id", async () => {
  const item = await add({ title: "lock me" });
  expect(item.locked).toBe(false);
  expect(item.locked_by).toBeNull();
  expect(item.locked_at).toBeNull();

  const r = await patch(item.id, "agent-a", { status: "in_progress" });
  expect(r.status).toBe(200);
  expect(r.item!.locked).toBe(true);
  expect(r.item!.locked_by).toBe("agent-a");
  expect(r.item!.locked_at).toBeTruthy();
});

test("deck write of status=in_progress does NOT lock (submitted, not started)", async () => {
  const item = await add({ title: "deck launches" });
  const r = await patch(item.id, "deck", { status: "in_progress" });
  expect(r.status).toBe(200);
  expect(r.item!.locked).toBe(false);
  // The agent then claims the deck-launched item with a same-status write.
  const claim = await patch(item.id, "agent-b", { status: "in_progress" });
  expect(claim.status).toBe(200);
  expect(claim.item!.locked).toBe(true);
  expect(claim.item!.locked_by).toBe("agent-b");
});

test("leaving in_progress releases the lock (done / planned / archive)", async () => {
  const item = await add({ title: "finish me", status: "in_progress" });
  expect(item.locked).toBe(true); // born in_progress from an agent => locked

  const done = await patch(item.id, "test-peer", { status: "done" });
  expect(done.item!.locked).toBe(false);
  expect(done.item!.locked_by).toBeNull();
  expect(done.item!.locked_at).toBeNull();

  const again = await add({ title: "archive me", status: "in_progress" });
  const arch = await post<UpsertRes>(`${broker.url}/roadmap/archive`, {
    id: again.id,
    by: "test-peer",
  });
  expect(arch.status).toBe(200);
  expect(arch.body.item.locked).toBe(false);
});

test("explicit locked:false releases while staying in_progress; true re-claims", async () => {
  const item = await add({ title: "explicit", status: "in_progress" });
  expect(item.locked).toBe(true);

  const release = await patch(item.id, "test-peer", { locked: false });
  expect(release.item!.status).toBe("in_progress");
  expect(release.item!.locked).toBe(false);

  const reclaim = await patch(item.id, "other-peer", { locked: true });
  expect(reclaim.item!.locked).toBe(true);
  expect(reclaim.item!.locked_by).toBe("other-peer");
});

test("same-owner re-claim keeps the original locked_at", async () => {
  const item = await add({ title: "stable timestamp", status: "in_progress" });
  const first = item.locked_at;
  const r = await patch(item.id, "test-peer", { status: "in_progress" });
  expect(r.item!.locked_at).toBe(first!);
});

// A lock held on a card whose status is not in_progress is reachable (an
// import writes locked as-is). A Deck write about something else must not
// release it as a side effect.
function holdOutsideInProgress(id: string, holder: string): void {
  const db = openBrokerDb(broker.dbPath);
  db.run(
    `UPDATE roadmap_items SET locked = 1, locked_by = ?, locked_group = 'grp-held', locked_by_token = 'tok-held',
       locked_at = datetime('now'), status = 'planned' WHERE id = ?`,
    [holder, id]
  );
  db.close();
}

function heldLockColumns(id: string): Record<string, unknown> {
  const db = openBrokerDb(broker.dbPath);
  const row = db
    .query("SELECT locked, locked_by, locked_group, locked_by_token FROM roadmap_items WHERE id = ?")
    .get(id) as Record<string, unknown>;
  db.close();
  return row;
}

test.each([
  ["priority", { priority: "must" }],
  ["inactive", { inactive: true }],
  ["queue", { queue: null }],
] as const)("a deck write of %s alone keeps a lock held outside in_progress", async (_field, fields) => {
  const item = await add({ title: `held outside in_progress, deck edits ${_field}` });
  holdOutsideInProgress(item.id, "holder-peer");
  const r = await patch(item.id, "deck", fields);
  expect(r.status).toBe(200);
  expect(heldLockColumns(item.id)).toEqual({
    locked: 1,
    locked_by: "holder-peer",
    locked_group: "grp-held",
    locked_by_token: "tok-held",
  });
});

test("a deck status write still releases a lock held outside in_progress", async () => {
  const item = await add({ title: "held outside in_progress, deck moves it" });
  holdOutsideInProgress(item.id, "holder-peer");
  const r = await patch(item.id, "deck", { status: "idea" });
  expect(r.status).toBe(200);
  expect(r.item!.locked).toBe(false);
  expect(r.item!.locked_by).toBeNull();
});

test("a third party's unrelated write on a lock held outside in_progress succeeds and keeps the lock", async () => {
  const item = await add({ title: "held outside in_progress, bystander edits" });
  holdOutsideInProgress(item.id, "holder-peer");
  const r = await patch(item.id, "bystander-peer", { priority: "must" });
  expect(r.status).toBe(200);
  expect(heldLockColumns(item.id).locked_by).toBe("holder-peer");
});

// ----- guard -----

test("another peer's status write on a locked item is refused with 409", async () => {
  const item = await add({ title: "guarded", status: "in_progress" });

  const steal = await patch(item.id, "intruder", { status: "done" });
  expect(steal.status).toBe(409);
  expect(steal.error).toContain("locked by 'test-peer'");
  // Pins the ORDINARY message specifically: a regression that swapped in the
  // group-boundary wording would still 409 here (this row's locked_group is
  // null, "test-peer" never registered) but for the wrong reason.
  expect(steal.error).toContain("pass force:true");

  const claim = await patch(item.id, "intruder", { status: "in_progress" });
  expect(claim.status).toBe(409);

  const archive = await post<{ error?: string }>(`${broker.url}/roadmap/archive`, {
    id: item.id,
    by: "intruder",
  });
  expect(archive.status).toBe(409);

  // Non-status writes stay open (context enrichment by anyone).
  const enrich = await patch(item.id, "intruder", { context: "useful pointer" });
  expect(enrich.status).toBe(200);
  expect(enrich.item!.locked_by).toBe("test-peer");
});

test("a bare locked:false from a non-owner is refused with 409 (release-only steal, card e7b364dc)", async () => {
  // The guard used to gate on `body.locked === true` (claim) while the
  // resolution below honoured `body.locked !== undefined` (claim AND
  // release): an intruder could send {locked:false} ALONE -- no status
  // field -- walk past the guard, and clear locked_by. A second request
  // then claims the now-unlocked item. Proven by mutation: revert the
  // guard's `body.locked !== undefined` back to `body.locked === true` and
  // this assertion is the one that flips from 409 to 200.
  const item = await add({ title: "release-steal target", status: "in_progress" });
  expect(item.locked).toBe(true);
  expect(item.locked_by).toBe("test-peer");

  const bareRelease = await patch(item.id, "intruder", { locked: false });
  expect(bareRelease.status).toBe(409);
  expect(bareRelease.error).toContain("locked by 'test-peer'");

  const listed = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/list`, {
    project_key: PK,
  });
  const after = listed.body.items.find((i) => i.id === item.id)!;
  expect(after.locked).toBe(true);
  expect(after.locked_by).toBe("test-peer");
});

test("a bare locked:false with force:true from an unproven author is still refused with 409", async () => {
  // force is only honoured for a proven author (a real registered peer, not a
  // self-declared `by` string); an anonymous body cannot use it to launder a
  // release-steal either.
  const item = await add({ title: "release-steal target, forced", status: "in_progress" });
  expect(item.locked).toBe(true);

  const bareRelease = await patch(item.id, "intruder", { locked: false, force: true });
  expect(bareRelease.status).toBe(409);
});

// The lock-move guard is an effect check, not a field-name list:
// resolveRoadmapLock is called once, before the guard, and the guard fires when
// its resolved {locked, lockedBy} actually differs from `existing` (or
// body.status is set at all).
// A future field that feeds resolveRoadmapLock is covered automatically; one
// that bypasses it entirely is not, and needs the same audit this card did.
// /roadmap/import's locked/locked_by/locked_at are exempted by arbitration
// (card 39c40571): a --force import may write the lock columns from file
// content with no proven author.

test("owner, deck and force:true bypass the guard", async () => {
  const a = await add({ title: "owner moves", status: "in_progress" });
  const owner = await patch(a.id, "test-peer", { status: "done" });
  expect(owner.status).toBe(200);

  const b = await add({ title: "deck moves", status: "in_progress" });
  const deck = await patch(b.id, "deck", { status: "planned" });
  expect(deck.status).toBe(200);
  expect(deck.item!.locked).toBe(false);

  // Card 39c40571 layer 1: `force` is a claim of certainty, so it is now only
  // honoured for a caller that PROVED who it is. An anonymous body could
  // otherwise take any locked item by adding a single field.
  const c = await add({ title: "forced", status: "in_progress" });
  const anonymous = await patch(c.id, "intruder", { status: "planned", force: true });
  expect(anonymous.status).toBe(409);

  // force shares matchesLockScope with release: the row's own locked_group
  // must be resolved AND match the forcing caller's -- the original claim
  // below is made by a registered, grouped peer for that reason, not by the
  // bare "test-peer" string the rest of this file uses (which stamps a null
  // locked_group and would make ANY force refused, group aside).
  const claimant = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: "/tmp/forcer-claimant", git_root: null, tty: null,
    summary: "", host: "h-force-claimant", client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "default", group_secret_hash: null,
  });
  const claimed = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: claimant.body.peer_id,
    instance_token: claimant.body.instance_token,
    title: "forced, claimed by a resolved-group peer",
    status: "in_progress",
  });
  const reg = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: "/tmp/forcer", git_root: null, tty: null,
    summary: "", host: "h-force", client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "default", group_secret_hash: null,
  });
  expect(reg.status).toBe(200);
  const forced = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    id: claimed.body.item.id,
    by: reg.body.peer_id,
    instance_token: reg.body.instance_token,
    status: "planned",
    force: true,
  });
  expect(forced.status).toBe(200);
});

test("locked rejects non-boolean values", async () => {
  const item = await add({ title: "typed" });
  const bad = await patch(item.id, "test-peer", { locked: "yes" });
  expect(bad.status).toBe(400);
});

// ----- stale-lock sweep -----

const SWEEP_PINNED_DATE = "2020-01-01T00:00:00.000Z";

function pinContentDate(b: TestBroker, id: string): void {
  const db = openBrokerDb(b.dbPath);
  try {
    db.run("UPDATE roadmap_items SET content_updated_at = ? WHERE id = ?", [SWEEP_PINNED_DATE, id]);
  } finally {
    db.close();
  }
}

test("TTL sweep releases a lock with no recent write and drops status to planned", async () => {
  const b = await startBroker({
    CLAUDE_PEERS_LOCK_TTL_SEC: "2",
    CLAUDE_PEERS_LOCK_GRACE_SEC: "3600",
    CLAUDE_PEERS_LOCK_SWEEP_SEC: "1",
  });
  try {
    const res = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
      project_key: PK,
      by: "agent-ttl",
      title: "stale",
      status: "in_progress",
    });
    expect(res.body.item.locked).toBe(true);
    pinContentDate(b, res.body.item.id);

    // Backdate updated_at well past the 2s TTL, then poll for the next sweep
    // tick to observe it -- was a fixed `await Bun.sleep(2_500)` (card
    // fc444eda review finding). The TTL condition is already true from t=0
    // here (backdated -60s, well past the -2s threshold), so the only real
    // wait is for guardedInterval's 1s tick to fire and run the sweep -- an
    // unsynchronized setInterval a fixed sleep has no guarantee of catching.
    // Poll the real condition instead (pollUntil above, same discipline as
    // the owner-gone tests below): costs only the wall time actually used,
    // so a generous budget is free when the tick lands promptly.
    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE roadmap_items SET updated_at = datetime('now', '-60 seconds') WHERE id = ?", [
      res.body.item.id,
    ]);
    db.close();

    const item = await pollUntil(12_000, 300, async () => {
      const after = await post<{ items: RoadmapItem[] }>(`${b.url}/roadmap/list`, {
        project_key: PK,
      });
      const found = after.body.items.find((i) => i.id === res.body.item.id)!;
      return { done: found.locked === false, value: found };
    });
    expect(item.locked).toBe(false);
    expect(item.locked_by).toBeNull();
    expect(item.status).toBe("planned");
    expect(item.updated_by).toBe("lock-sweep");
    expect(item.content_updated_at, "the sweep moved status but dated no content").toBe(SWEEP_PINNED_DATE);
  } finally {
    await stopBroker(b);
  }
}, 20_000);

// Card edefff05: releaseStaleLocks' shared release() helper clears
// operator_id to NULL alongside locked_by/locked_at -- an arbitration (the
// sweep erases attribution the same way it erases ownership), not an
// accident, so it needs its own pinned proof. Same false-coverage trap as
// the upsert-PATCH and archive cells found on this card: a cell that only
// asserts operator_id is NULL after the sweep is indistinguishable from
// "the column was never written in the first place" unless a signed write
// stamped a real value on the row BEFORE the sweep fires.
test("TTL sweep clears operator_id alongside locked_by, but only after a signed write stamped one", async () => {
  const b = await startBroker({
    CLAUDE_PEERS_LOCK_TTL_SEC: "2",
    CLAUDE_PEERS_LOCK_GRACE_SEC: "3600",
    CLAUDE_PEERS_LOCK_SWEEP_SEC: "1",
  });
  try {
    // resolveRoadmapLock (shared/roadmap-lock.ts) exempts `by === "deck"`
    // from ever claiming the lock (its own writes are "submitted, not
    // started"), so deckAuthored() can't be used to get locked=true here.
    // `by: "operator"` is also a RESERVED_PEER_IDS name -- goes through the
    // same signed reserved-author branch of resolveRoadmapAuthor as "deck"
    // does, so operator_id still gets stamped -- but it isn't exempted from
    // claiming the lock, so it actually stays locked to poll a real release.
    const credential = FIXTURE_OPERATOR;
    const operatorId = FIXTURE_OPERATOR_ID;
    const body = {
      route: "/roadmap/upsert",
      project_key: PK,
      title: "stale-signed",
      status: "in_progress",
      by: "operator",
      public_key: credential.publicKey,
    };
    const res = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
      ...body,
      auth: buildAuthProof(credential.privateKey, body, {
        kind: "operator",
        operator_id: operatorId,
      }),
    });
    expect(res.body.item.locked).toBe(true);
    expect(res.body.item.operator_id).toBe(operatorId);

    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE roadmap_items SET updated_at = datetime('now', '-60 seconds') WHERE id = ?", [
      res.body.item.id,
    ]);
    db.close();

    const item = await pollUntil(12_000, 300, async () => {
      const after = await post<{ items: RoadmapItem[] }>(`${b.url}/roadmap/list`, {
        project_key: PK,
      });
      const found = after.body.items.find((i) => i.id === res.body.item.id)!;
      return { done: found.locked === false, value: found };
    });
    expect(item.locked).toBe(false);
    expect(item.locked_by).toBeNull();
    expect(item.operator_id).toBeUndefined();
  } finally {
    await stopBroker(b);
  }
}, 20_000);

test("owner-gone sweep releases after grace, but an active owner keeps the lock", async () => {
  const b = await startBroker({
    CLAUDE_PEERS_LOCK_TTL_SEC: "3600",
    CLAUDE_PEERS_LOCK_GRACE_SEC: "2",
    CLAUDE_PEERS_LOCK_SWEEP_SEC: "1",
  });
  try {
    // A live registered peer holds one lock; a ghost peer_id holds another.
    const reg = await post<{ instance_token: string; peer_id: string }>(`${b.url}/register`, {
      pid: livePid(), cwd: "/tmp/lock", git_root: null, tty: null,
      summary: "", host: "h-lock", client_pid: livePid(), claude_cli_pid: 1,
      project_key: PK, group_id: "default", group_secret_hash: null,
    });
    expect(reg.status).toBe(200);

    const held = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
      // Card 39c40571: writing as a REGISTERED peer now requires its token.
      // ("ghost-peer" below names no peer row, so it stays token-free.)
      project_key: PK, by: reg.body.peer_id, instance_token: reg.body.instance_token,
      title: "held", status: "in_progress",
    });
    const ghost = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
      project_key: PK, by: "ghost-peer", title: "abandoned", status: "in_progress",
    });
    // Prove the ghost lock is actually SET before waiting for it to fall --
    // otherwise a poll for "released" would pass instantly, and for the
    // wrong reason, the day locking itself breaks (card 365561ba review).
    expect(held.body.item.locked).toBe(true);
    expect(ghost.body.item.locked).toBe(true);
    pinContentDate(b, ghost.body.item.id);

    // SQLite's datetime() truncates both sides to whole seconds, so combined
    // with the 1s sweep tick the release is only guaranteed observable within
    // grace_sec + sweep_period_sec, plus up to 1s of truncation aliasing.
    // Poll the real condition (pollUntil) rather than a fixed sleep: a wide
    // ceiling costs nothing when things are fast and stays honest when they are
    // not.
    let heldAfter: RoadmapItem | undefined;
    const ghostAfter = await pollUntil(12_000, 300, async () => {
      await post(`${b.url}/heartbeat`, { instance_token: reg.body.instance_token });
      const after = await post<{ items: RoadmapItem[] }>(`${b.url}/roadmap/list`, {
        project_key: PK,
      });
      heldAfter = after.body.items.find((i) => i.id === held.body.item.id)!;
      const ghostItem = after.body.items.find((i) => i.id === ghost.body.item.id)!;
      // The live owner's lock must never be swept away while we wait for the
      // ghost's -- assert every iteration, not only at the end, so a
      // regression here can't hide behind "the ghost eventually released".
      expect(heldAfter.locked).toBe(true);
      return { done: ghostItem.locked === false, value: ghostItem };
    });
    expect(heldAfter!.status).toBe("in_progress");
    expect(ghostAfter.status).toBe("planned");
    expect(ghostAfter.updated_by).toBe("lock-sweep");
    expect(ghostAfter.content_updated_at, "the owner-gone sweep dated no content").toBe(SWEEP_PINNED_DATE);
  } finally {
    await stopBroker(b);
  }
}, 20_000);

test("owner-gone sweep (site c): a live homonym peer in a DIFFERENT group does not keep a dead true owner's lock alive", async () => {
  const b = await startBroker({
    CLAUDE_PEERS_LOCK_TTL_SEC: "3600",
    CLAUDE_PEERS_LOCK_GRACE_SEC: "2",
    CLAUDE_PEERS_LOCK_SWEEP_SEC: "1",
  });
  try {
    const host = "h-e344fa79-sweep";
    const cwd = "/tmp/e344fa79-sweep-repo";

    const trueOwner = await post<{ instance_token: string; peer_id: string }>(`${b.url}/register`, {
      pid: livePid(), cwd, git_root: null, tty: null,
      summary: "", host, client_pid: livePid(), claude_cli_pid: 1,
      project_key: PK, group_id: "e344fa79-sweep-group-a", group_secret_hash: null,
    });
    const homonym = await post<{ instance_token: string; peer_id: string }>(`${b.url}/register`, {
      pid: livePid(), cwd, git_root: null, tty: null,
      summary: "", host, client_pid: livePid(), claude_cli_pid: 1,
      project_key: PK, group_id: "e344fa79-sweep-group-b", group_secret_hash: null,
    });
    expect(homonym.body.peer_id).toBe(trueOwner.body.peer_id);

    const item = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
      project_key: PK,
      by: trueOwner.body.peer_id,
      instance_token: trueOwner.body.instance_token,
      title: "owned by the true owner, abandoned",
      status: "in_progress",
    });
    expect(item.body.item.locked).toBe(true);

    // Force the true owner's OWN peer row dormant and stale, directly via
    // sqlite -- the real dormancy path (sweepInactivePeers) floors both its
    // own interval and ACTIVE_STALE_SEC at 10s (broker.ts), which would make
    // this test slow and couple it to a second, unrelated sweep's timing.
    // Same discipline as the TTL/park tests above backdating columns no HTTP
    // route lets a caller set directly -- this test is about the OWNER-GONE
    // check alone, not about how a peer eventually becomes dormant.
    const db = openBrokerDb(b.dbPath);
    db.run(
      "UPDATE peers SET status = 'dormant', last_seen = datetime('now', '-3600 seconds') WHERE instance_token = ?",
      [trueOwner.body.instance_token]
    );
    db.close();

    const after = await pollUntil(12_000, 300, async () => {
      await post(`${b.url}/heartbeat`, { instance_token: homonym.body.instance_token });
      const listed = await post<{ items: RoadmapItem[] }>(`${b.url}/roadmap/list`, {
        project_key: PK,
      });
      const found = listed.body.items.find((i) => i.id === item.body.item.id)!;
      return { done: found.locked === false, value: found };
    });
    expect(after.status).toBe("planned");
    expect(after.locked_by).toBeNull();
    expect(after.updated_by).toBe("lock-sweep");
  } finally {
    await stopBroker(b);
  }
}, 20_000);

// A row locked before the group column existed has locked_group IS NULL (no
// backfill), and the owner-gone sweep's group term degrades to the old
// peer_id-only check on such a row.
// This proves the degrade actually releases a truly-abandoned legacy lock, not
// just that it declines to crash on NULL.
test("owner-gone sweep (site c): a legacy row (locked_group NULL, pre-migration) still releases normally once its owner is gone", async () => {
  const b = await startBroker({
    CLAUDE_PEERS_LOCK_TTL_SEC: "3600",
    CLAUDE_PEERS_LOCK_GRACE_SEC: "2",
    CLAUDE_PEERS_LOCK_SWEEP_SEC: "1",
  });
  try {
    const item = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
      project_key: PK, by: "legacy-ghost-peer", title: "locked pre-migration", status: "in_progress",
    });
    expect(item.body.item.locked).toBe(true);

    // Simulate a row written before locked_group existed: force it back to
    // NULL directly, the same way the TTL/park tests above backdate columns
    // no HTTP route lets a caller set directly.
    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE roadmap_items SET locked_group = NULL WHERE id = ?", [item.body.item.id]);
    db.close();

    // "legacy-ghost-peer" names no registered peer row at all, so it is
    // owner-gone from the very first sweep tick, exactly like the "ghost"
    // half of the sibling test above.
    const after = await pollUntil(12_000, 300, async () => {
      const listed = await post<{ items: RoadmapItem[] }>(`${b.url}/roadmap/list`, {
        project_key: PK,
      });
      const found = listed.body.items.find((i) => i.id === item.body.item.id)!;
      return { done: found.locked === false, value: found };
    });
    expect(after.status).toBe("planned");
    expect(after.updated_by).toBe("lock-sweep");
  } finally {
    await stopBroker(b);
  }
}, 20_000);

// rowToRoadmapItem is an explicit pick-list, not a `...row` rest-spread, so a
// future column stays invisible until named instead of shipping publicly the
// moment its migration runs.
// The response is read off a real round trip so operator_id -- RoadmapItem's
// one optional field -- is a real string rather than undefined: JSON.stringify
// drops an undefined key, which would otherwise read as a false positive on any
// ordinary agent-authored card.
test("card e344fa79: rowToRoadmapItem's response covers every roadmap_items column (pick-list coverage, not a rest-spread)", async () => {
  const db = openBrokerDb(broker.dbPath, { readonly: true });
  let schemaColumns: string[];
  try {
    schemaColumns = (
      db.query("PRAGMA table_info(roadmap_items)").all() as { name: string }[]
    ).map((c) => c.name);
  } finally {
    db.close();
  }
  // The probe must SEE the schema before its silence can mean anything.
  expect(schemaColumns.length).toBeGreaterThan(10);
  expect(schemaColumns).toContain("locked_group"); // the column this card added

  const credential = FIXTURE_OPERATOR;
  const operatorId = FIXTURE_OPERATOR_ID;
  const createBody = {
    route: "/roadmap/upsert",
    project_key: PK,
    title: "pick-list coverage probe",
    by: "deck",
    public_key: credential.publicKey,
  };
  const res = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    ...createBody,
    auth: buildAuthProof(credential.privateKey, createBody, { kind: "operator", operator_id: operatorId }),
  });
  expect(res.status).toBe(200);
  expect(res.body.item.operator_id).toBe(operatorId); // proves it round-tripped as a real string

  const emittedColumns = Object.keys(res.body.item);
  const { missing, extra } = findUncoveredRoadmapColumns(schemaColumns, emittedColumns);
  // Replication bookkeeping (DESIGN-OFFLINE-REPLICA): revision counters, the
  // merge base, the relay heartbeat. They belong to the sync protocol, not to
  // the card an agent or the Deck reads, so the public projection drops them
  // ON PURPOSE -- listed here one by one so a column added later still has to
  // be classified rather than silently joining them. The replication fields
  // the operator DOES see (sync_state, lock_scope, lock_contested_by) are
  // absent from this list precisely because they must be emitted, and so is
  // content_rev: the Deck Save sends it back as its compare-and-swap revision.
  // locked_by_token is the odd one out: a credential, never a sync field.
  const INTERNAL_ONLY_COLUMNS = [
    "locked_by_token",
    "rev",
    "sync_base_rev",
    "sync_base",
    "sync_dirty",
    "sync_remote",
    "lock_relay",
    "lock_relay_seen",
    "lock_release_owner",
  ];
  // Equality, not a subset check: a public column dropped from the projection
  // and an unclassified new column both land here and both fail.
  expect(missing).toEqual(INTERNAL_ONLY_COLUMNS);
  // A key with no backing column is a defect, except the one computed on read
  // from several columns.
  expect(extra).toEqual(["dispatch_state_tag"]);

  // Sanity companion, not a substitute for the two checks above: the schema
  // and ROADMAP_IMPORT_COLUMNS (a list maintained independently, for a
  // different route) must name the same columns -- including the internal
  // ones above, which /roadmap/import has to carry over or REPLACE resets
  // them. If they ever diverge, that is itself worth knowing, but it is not
  // what this test polices.
  expect(findUncoveredRoadmapColumns(schemaColumns, ROADMAP_IMPORT_COLUMNS).missing).toEqual([]);
});

// ----- park (card aaf4537d, lots 1+2) -----

// releaseStaleLocks has no route to PARK a card yet (lock-park/lock-release
// HTTP routes are lot 3, out of scope for this cell) -- these tests set
// lock_parked_at/lock_parked_by directly via sqlite, same discipline the TTL
// and owner-gone tests above already use to backdate updated_at/locked_at.
test("park TTL sweep (clause 3): releases an EXPIRED park (T-(ttl+1s)) but leaves one still within TTL (T-(ttl-1s)) alone", async () => {
  const b = await startBroker({
    CLAUDE_PEERS_LOCK_TTL_SEC: "3600",
    CLAUDE_PEERS_LOCK_GRACE_SEC: "3600",
    CLAUDE_PEERS_LOCK_PARK_TTL_SEC: "4",
    CLAUDE_PEERS_LOCK_SWEEP_SEC: "1",
  });
  try {
    const inside = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
      project_key: PK, by: "agent-park-inside", title: "parked, still fresh", status: "in_progress",
    });
    const outside = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
      project_key: PK, by: "agent-park-outside", title: "parked, expired", status: "in_progress",
    });
    expect(inside.body.item.locked).toBe(true);
    expect(outside.body.item.locked).toBe(true);
    pinContentDate(b, outside.body.item.id);

    const db = openBrokerDb(b.dbPath);
    // T-(ttl-1s): parked 3s ago against a 4s TTL -- 1s still remains, must
    // stay parked/locked.
    db.run(
      "UPDATE roadmap_items SET lock_parked_at = datetime('now', '-3 seconds'), lock_parked_by = 'operator-x' WHERE id = ?",
      [inside.body.item.id]
    );
    // T-(ttl+1s): parked 5s ago against the same 4s TTL -- 1s past expiry,
    // clause 3 must release it.
    db.run(
      "UPDATE roadmap_items SET lock_parked_at = datetime('now', '-5 seconds'), lock_parked_by = 'operator-x' WHERE id = ?",
      [outside.body.item.id]
    );
    db.close();

    const outsideAfter = await pollUntil(12_000, 300, async () => {
      const after = await post<{ items: RoadmapItem[] }>(`${b.url}/roadmap/list`, {
        project_key: PK,
      });
      const insideItem = after.body.items.find((i) => i.id === inside.body.item.id)!;
      const outsideItem = after.body.items.find((i) => i.id === outside.body.item.id)!;
      // The still-within-TTL park must never be swept while we wait for the
      // expired one's release -- assert every iteration (same discipline as
      // the owner-gone "active owner keeps the lock" test above).
      expect(insideItem.locked).toBe(true);
      expect(insideItem.lock_parked_at).toBeTruthy();
      return { done: outsideItem.locked === false, value: outsideItem };
    });
    expect(outsideAfter.status).toBe("planned");
    expect(outsideAfter.lock_parked_at).toBeNull();
    expect(outsideAfter.lock_parked_by).toBeNull();
    expect(outsideAfter.updated_by).toBe("lock-sweep");
    expect(outsideAfter.content_updated_at, "the park-expiry sweep dated no content").toBe(SWEEP_PINNED_DATE);
  } finally {
    await stopBroker(b);
  }
}, 20_000);

test("park immunity: clauses 1/2 (TTL, owner-gone) do not release a parked card even when otherwise stale, until the park itself expires", async () => {
  const b = await startBroker({
    CLAUDE_PEERS_LOCK_TTL_SEC: "1",
    CLAUDE_PEERS_LOCK_GRACE_SEC: "1",
    CLAUDE_PEERS_LOCK_PARK_TTL_SEC: "4",
    CLAUDE_PEERS_LOCK_SWEEP_SEC: "1",
  });
  try {
    // ghost-peer names no registered peer row, so clause 2's owner-gone
    // condition is met from the very first sweep tick.
    const item = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
      project_key: PK, by: "ghost-peer", title: "parked and stale", status: "in_progress",
    });
    expect(item.body.item.locked).toBe(true);

    const db = openBrokerDb(b.dbPath);
    // Both updated_at and locked_at pushed well past LOCK_TTL_SEC/
    // LOCK_GRACE_SEC=1s -- clauses 1 and 2 would release this on the very
    // next tick if the park-immunity prefix were not there.
    db.run(
      `UPDATE roadmap_items SET
         updated_at = datetime('now', '-60 seconds'),
         locked_at = datetime('now', '-60 seconds'),
         lock_parked_at = datetime('now'), lock_parked_by = 'operator-x'
       WHERE id = ?`,
      [item.body.item.id]
    );
    db.close();

    // Poll a window comfortably inside the 4s park TTL and comfortably past
    // several 1s sweep ticks -- if the immunity prefix were missing, clause 1
    // or 2 would have released this already.
    await Bun.sleep(2_500);
    const stillParked = await post<{ items: RoadmapItem[] }>(`${b.url}/roadmap/list`, {
      project_key: PK,
    });
    const found = stillParked.body.items.find((i) => i.id === item.body.item.id)!;
    expect(found.locked).toBe(true);
    expect(found.lock_parked_at).toBeTruthy();

    // Now expire the park itself and confirm clause 3 (the ONLY clause that
    // may release a parked row) takes over.
    const db2 = openBrokerDb(b.dbPath);
    db2.run("UPDATE roadmap_items SET lock_parked_at = datetime('now', '-5 seconds') WHERE id = ?", [
      item.body.item.id,
    ]);
    db2.close();

    const released = await pollUntil(12_000, 300, async () => {
      const after = await post<{ items: RoadmapItem[] }>(`${b.url}/roadmap/list`, {
        project_key: PK,
      });
      const found2 = after.body.items.find((i) => i.id === item.body.item.id)!;
      return { done: found2.locked === false, value: found2 };
    });
    expect(released.status).toBe("planned");
    expect(released.lock_parked_at).toBeNull();
  } finally {
    await stopBroker(b);
  }
}, 20_000);

test("owner-gone sweep releases a NULL-project_key peer's lock on a DIFFERENT project's card, even while that peer stays active", async () => {
  // A NULL project_key is a value in its own right, not a wildcard: the
  // owner-gone liveness check is scoped on project_key, so a project-less peer
  // only counts as live for project-less cards, never for a real project's.
  const b = await startBroker({
    CLAUDE_PEERS_LOCK_TTL_SEC: "3600",
    CLAUDE_PEERS_LOCK_GRACE_SEC: "2",
    CLAUDE_PEERS_LOCK_SWEEP_SEC: "1",
  });
  try {
    // Registers with project_key: null (e.g. a cwd with no git remote
    // configured -- shared/summarize.ts computeProjectKey() returns null in
    // that case, and server.ts /register forwards it unchanged, no fallback).
    const reg = await post<{ instance_token: string; peer_id: string }>(`${b.url}/register`, {
      pid: livePid(), cwd: "/tmp/no-remote", git_root: null, tty: null,
      summary: "", host: "h-nullproj", client_pid: livePid(), claude_cli_pid: 1,
      project_key: null, group_id: "default", group_secret_hash: null,
    });
    expect(reg.status).toBe(200);

    // Same peer authors and locks a card under an UNRELATED real project (PK).
    const orphan = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
      project_key: PK, by: reg.body.peer_id, instance_token: reg.body.instance_token,
      title: "squatted by null-project peer", status: "in_progress",
    });
    expect(orphan.body.item.locked).toBe(true);

    // Poll past the grace period while heartbeating the whole time -- proves
    // the release happens BECAUSE of the project mismatch, not because the
    // peer went stale (same polling discipline as card 365561ba, see the
    // sibling test above for the truncation-aliasing rationale; pollUntil
    // defined above).
    const orphanAfter = await pollUntil(12_000, 300, async () => {
      await post(`${b.url}/heartbeat`, { instance_token: reg.body.instance_token });
      const after = await post<{ items: RoadmapItem[] }>(`${b.url}/roadmap/list`, {
        project_key: PK,
      });
      const found = after.body.items.find((i) => i.id === orphan.body.item.id)!;
      return { done: found.locked === false, value: found };
    });
    expect(orphanAfter.status).toBe("planned");
    expect(orphanAfter.updated_by).toBe("lock-sweep");
  } finally {
    await stopBroker(b);
  }
}, 20_000);

// ----- group-aware lock ownership (card e344fa79) -----

// peers.UNIQUE(peer_id, group_id): a peer_id is unique only PER GROUP, but
// the roadmap is shared ACROSS every group on the same broker (same
// project_key, no group term in its scope -- operator ruling fc444eda).
// deriveDefaultId (broker.ts) derives its candidate from host+cwd alone and
// only consults the OTHER rows of the SAME group for collision, so the SAME
// host+cwd registered under two different group_ids mints the SAME peer_id
// in both -- measured on the live roadmap card, reproduced here.
test("a same-peer_id homonym registered in a DIFFERENT group cannot satisfy another group's lock (the accident measured on card e344fa79)", async () => {
  const host = "h-e344fa79";
  const cwd = "/tmp/e344fa79-lock-repo";

  const trueOwner = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd, git_root: null, tty: null,
    summary: "", host, client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "e344fa79-group-a", group_secret_hash: null,
  });
  expect(trueOwner.status).toBe(200);

  const homonym = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd, git_root: null, tty: null,
    summary: "", host, client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "e344fa79-group-b", group_secret_hash: null,
  });
  expect(homonym.status).toBe(200);

  // The whole premise of this test: two DIFFERENT, legitimately-registered
  // peers (different group_id, so a different row each) share the SAME
  // peer_id string.
  expect(homonym.body.peer_id).toBe(trueOwner.body.peer_id);

  const item = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: trueOwner.body.peer_id,
    instance_token: trueOwner.body.instance_token,
    title: "owned by group-a's peer",
    status: "in_progress",
  });
  expect(item.body.item.locked).toBe(true);
  expect(item.body.item.locked_by).toBe(trueOwner.body.peer_id);

  // The homonym, PROVEN (its own real instance_token, not a bare `by`
  // claim), attempts to move the card as if it were the owner. Before this
  // card, `by !== existing.locked_by` was the whole guard: same string,
  // so it read as the SAME owner and this would have been a 200.
  const stolen = await post<{ status?: number; error?: string }>(`${broker.url}/roadmap/upsert`, {
    id: item.body.item.id,
    by: homonym.body.peer_id,
    instance_token: homonym.body.instance_token,
    status: "done",
  });
  expect(stolen.status).toBe(409);
  expect(stolen.body.error).toContain(`locked by '${trueOwner.body.peer_id}'`);

  // The true owner, from its own group, is unaffected and can still move it.
  const legit = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    id: item.body.item.id,
    by: trueOwner.body.peer_id,
    instance_token: trueOwner.body.instance_token,
    status: "done",
  });
  expect(legit.status).toBe(200);
  expect(legit.body.item.locked).toBe(false);
});

test("the same accident, on /roadmap/archive: a same-peer_id homonym in a different group cannot archive another group's locked card", async () => {
  const host = "h-e344fa79-archive";
  const cwd = "/tmp/e344fa79-archive-repo";

  const trueOwner = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd, git_root: null, tty: null,
    summary: "", host, client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "e344fa79-archive-group-a", group_secret_hash: null,
  });
  const homonym = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd, git_root: null, tty: null,
    summary: "", host, client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "e344fa79-archive-group-b", group_secret_hash: null,
  });
  expect(homonym.body.peer_id).toBe(trueOwner.body.peer_id);

  const item = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: trueOwner.body.peer_id,
    instance_token: trueOwner.body.instance_token,
    title: "owned by archive group-a's peer",
    status: "in_progress",
  });
  expect(item.body.item.locked).toBe(true);

  const stolen = await post<{ status?: number; error?: string }>(`${broker.url}/roadmap/archive`, {
    id: item.body.item.id,
    by: homonym.body.peer_id,
    instance_token: homonym.body.instance_token,
  });
  expect(stolen.status).toBe(409);
});

// isSameOwnerReclaim's bare locked_by === resolvedLock.lockedBy comparison also
// decides whether locked_group is preserved from the row's prior owner or
// stamped fresh from the write's actual author.
// force shares matchesLockScope with release, so it is confined to the
// caller's own group -- a cross-group force-steal is refused before
// isSameOwnerReclaim's peer_id comparison is ever reached, closing the whole
// class this homonym scenario exercises.
test("force:true steal by a proven homonym in a DIFFERENT group is refused: force never crosses a group boundary", async () => {
  const host = "h-e344fa79-force";
  const cwd = "/tmp/e344fa79-force-repo";

  const victim = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd, git_root: null, tty: null,
    summary: "", host, client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "e344fa79-force-group-victim", group_secret_hash: null,
  });
  const intruder = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd, git_root: null, tty: null,
    summary: "", host, client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "e344fa79-force-group-intruder", group_secret_hash: null,
  });
  expect(intruder.body.peer_id).toBe(victim.body.peer_id); // the homonym setup

  const item = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: victim.body.peer_id,
    instance_token: victim.body.instance_token,
    title: "victim's card, unreachable by its cross-group homonym",
    status: "in_progress",
  });
  expect(item.body.item.locked).toBe(true);
  expect(item.body.item.locked_group).toBe("e344fa79-force-group-victim");

  // force + a PROVEN author is not enough on its own: the caller's own group
  // must also match the row's locked_group, and the intruder's does not.
  const forced = await post<UpsertRes & { error?: string }>(`${broker.url}/roadmap/upsert`, {
    id: item.body.item.id,
    status: "planned",
    by: intruder.body.peer_id,
    instance_token: intruder.body.instance_token,
    locked: true,
    force: true,
  });
  expect(forced.status).toBe(409);
  expect(forced.body.error).toContain("locked by");
  // Pins the group-boundary message specifically: a regression that fell
  // back to the ordinary message would still 409 here for the wrong reason.
  expect(forced.body.error).toContain("do not cross groups");

  // Untouched: the victim's ownership survives the refused attempt.
  const stillOwned = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    id: item.body.item.id,
    by: victim.body.peer_id,
    instance_token: victim.body.instance_token,
    context: "victim confirms it still holds the card",
  });
  expect(stillOwned.status).toBe(200);
  expect(stillOwned.body.item.locked_by).toBe(victim.body.peer_id);
  expect(stillOwned.body.item.locked_group).toBe("e344fa79-force-group-victim");
});

// A bare `locked: true` from a cross-group homonym resolves to the SAME
// peer_id string as the existing owner, so the string-level delta checks
// alone see no move -- `claimed` combined with the group-aware owner check
// is what makes the guard's entry condition fire on this shape too, with
// neither `status` nor `force` set.
test("a cross-group homonym's bare locked:true (no status, no force) is REFUSED, and the victim's identity survives", async () => {
  const host = "h-da246282-homonym";
  const cwd = "/tmp/da246282-homonym-repo";

  const victim = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd, git_root: null, tty: null,
    summary: "", host, client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "da246282-homonym-victim", group_secret_hash: null,
  });
  const intruder = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd, git_root: null, tty: null,
    summary: "", host, client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "da246282-homonym-intruder", group_secret_hash: null,
  });
  expect(intruder.body.peer_id).toBe(victim.body.peer_id); // the homonym setup

  const item = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: victim.body.peer_id,
    instance_token: victim.body.instance_token,
    title: "victim's card, unreachable by a bare locked:true from its homonym",
    status: "in_progress",
  });
  expect(item.body.item.locked).toBe(true);
  expect(item.body.item.locked_group).toBe("da246282-homonym-victim");

  // No status, no force -- only the identity-aware `claimed && !ownerMatches`
  // term catches this shape.
  const stolen = await post<UpsertRes & { error?: string }>(`${broker.url}/roadmap/upsert`, {
    id: item.body.item.id,
    by: intruder.body.peer_id,
    instance_token: intruder.body.instance_token,
    locked: true,
  });
  expect(stolen.status).toBe(409);
  expect(stolen.body.error).toContain("locked by");

  const stillOwned = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    id: item.body.item.id,
    by: victim.body.peer_id,
    instance_token: victim.body.instance_token,
    context: "victim confirms it still holds the card",
  });
  expect(stillOwned.status).toBe(200);
  expect(stillOwned.body.item.locked_by).toBe(victim.body.peer_id);
  expect(stillOwned.body.item.locked_group).toBe("da246282-homonym-victim");
});

// force's group restriction confines its REACH to the caller's own group, not
// its existence -- it keeps its ordinary meaning inside one.
test("force:true steal by a proven peer in the SAME group still succeeds and stamps the new owner's identity", async () => {
  const host = "h-force-samegroup";
  const cwd = "/tmp/force-samegroup-repo";
  const groupId = "force-samegroup";

  const owner = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd, git_root: null, tty: null,
    summary: "", host, client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: groupId, group_secret_hash: null,
  });
  const teammate = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: `${cwd}-2`, git_root: null, tty: null,
    summary: "", host: `${host}-2`, client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: groupId, group_secret_hash: null,
  });
  expect(teammate.body.peer_id).not.toBe(owner.body.peer_id);

  const item = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: owner.body.peer_id,
    instance_token: owner.body.instance_token,
    title: "locked by its owner, about to be force-taken by a same-group teammate",
    status: "in_progress",
  });
  expect(item.body.item.locked).toBe(true);

  const forced = await post<UpsertRes & { error?: string }>(`${broker.url}/roadmap/upsert`, {
    id: item.body.item.id,
    by: teammate.body.peer_id,
    instance_token: teammate.body.instance_token,
    locked: true,
    force: true,
  });
  expect(forced.status).toBe(200);
  expect(forced.body.item.locked_by).toBe(teammate.body.peer_id);
  expect(forced.body.item.locked_group).toBe(groupId);
  expect(heldLockColumns(forced.body.item.id).locked_by_token).toBe(teammate.body.instance_token);
  expect(forced.body.held_by_you).toBe(true);
});

// A signed operator is not a peer and carries no group to compare against
// (RoadmapAuthor.group_id is set only on the instance_token branch) -- the
// human signs for authority over every scope, so force bypasses the lock
// guard for them regardless of the row's own group.
test("force:true by a signed operator bypasses the lock guard on a card locked in ANOTHER group", async () => {
  const owner = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: "/tmp/operator-force-crossgroup-owner", git_root: null, tty: null,
    summary: "", host: "h-operator-force-crossgroup-owner", client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "operator-force-crossgroup-owner", group_secret_hash: null,
  });

  const item = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: owner.body.peer_id,
    instance_token: owner.body.instance_token,
    title: "locked by its owner, about to be force-taken by a signed operator",
    status: "in_progress",
  });
  expect(item.body.item.locked).toBe(true);

  const credential = FIXTURE_OPERATOR;
  const operatorId = FIXTURE_OPERATOR_ID;
  const body = {
    route: "/roadmap/upsert",
    id: item.body.item.id,
    by: "operator",
    status: "planned",
    force: true,
    public_key: credential.publicKey,
  };
  const forced = await post<UpsertRes & { error?: string }>(`${broker.url}/roadmap/upsert`, {
    ...body,
    auth: buildAuthProof(credential.privateKey, body, { kind: "operator", operator_id: operatorId }),
  });
  expect(forced.status).toBe(200);
  expect(forced.body.item.status).toBe("planned");
});

test("release:true by a signed operator across groups is refused with the operator-specific message", async () => {
  const owner = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: "/tmp/operator-release-crossgroup-owner", git_root: null, tty: null,
    summary: "", host: "h-operator-release-crossgroup-owner", client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "operator-release-crossgroup-owner", group_secret_hash: null,
  });
  const item = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: owner.body.peer_id,
    instance_token: owner.body.instance_token,
    title: "locked by its owner, release attempted by a signed operator",
    status: "in_progress",
  });

  const credential = FIXTURE_OPERATOR;
  const body = {
    route: "/roadmap/upsert",
    id: item.body.item.id,
    by: "operator",
    status: "planned",
    release: true,
    public_key: credential.publicKey,
  };
  const refused = await post<UpsertRes & { error?: string }>(`${broker.url}/roadmap/upsert`, {
    ...body,
    auth: buildAuthProof(credential.privateKey, body, { kind: "operator", operator_id: FIXTURE_OPERATOR_ID }),
  });

  expect(refused.status).toBe(409);
  expect(refused.body.error).toBe(
    `item is locked by '${owner.body.peer_id}' in a different group -- release does not cross groups; a signed operator may use force:true`
  );
});

// release/reclaim under matchesLockScope (same group only, fail-closed on
// null). Negative control included per each polarity so a fail-open
// regression on either predicate would be caught.
test("release:true from a peer in the SAME group releases a card it does not own", async () => {
  const host = "h-lot4-release-samegroup";
  const cwd = "/tmp/lot4-release-samegroup-repo";
  const groupId = "lot4-release-samegroup";

  const owner = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd, git_root: null, tty: null,
    summary: "", host, client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: groupId, group_secret_hash: null,
  });
  const teammate = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: `${cwd}-2`, git_root: null, tty: null,
    summary: "", host: `${host}-2`, client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: groupId, group_secret_hash: null,
  });

  const item = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: owner.body.peer_id,
    instance_token: owner.body.instance_token,
    title: "locked by its owner, released by a same-group teammate",
    status: "in_progress",
  });
  expect(item.body.item.locked).toBe(true);

  const released = await post<UpsertRes & { error?: string }>(`${broker.url}/roadmap/upsert`, {
    id: item.body.item.id,
    by: teammate.body.peer_id,
    instance_token: teammate.body.instance_token,
    status: "planned",
    release: true,
  });
  expect(released.status).toBe(200);
  expect(released.body.item.locked).toBe(false);
  expect(released.body.item.locked_by).toBeNull();
});

test("release:true from a peer in a DIFFERENT group is refused with the release-specific message, and ownership survives", async () => {
  const item = await (async () => {
    const owner = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
      pid: livePid(), cwd: "/tmp/lot4-release-crossgroup-owner", git_root: null, tty: null,
      summary: "", host: "h-lot4-release-crossgroup-owner", client_pid: livePid(), claude_cli_pid: 1,
      project_key: PK, group_id: "lot4-release-crossgroup-owner", group_secret_hash: null,
    });
    const stranger = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
      pid: livePid(), cwd: "/tmp/lot4-release-crossgroup-stranger", git_root: null, tty: null,
      summary: "", host: "h-lot4-release-crossgroup-stranger", client_pid: livePid(), claude_cli_pid: 1,
      project_key: PK, group_id: "lot4-release-crossgroup-stranger", group_secret_hash: null,
    });
    const created = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
      project_key: PK,
      by: owner.body.peer_id,
      instance_token: owner.body.instance_token,
      title: "locked by its owner, release attempted from a foreign group",
      status: "in_progress",
    });
    return { owner, stranger, item: created.body.item };
  })();

  const refused = await post<UpsertRes & { error?: string }>(`${broker.url}/roadmap/upsert`, {
    id: item.item.id,
    by: item.stranger.body.peer_id,
    instance_token: item.stranger.body.instance_token,
    status: "planned",
    release: true,
  });
  expect(refused.status).toBe(409);
  expect(refused.body.error).toBe(
    `item is locked by '${item.owner.body.peer_id}' in a different group -- force and release do not cross groups`
  );

  const stillOwned = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    id: item.item.id,
    by: item.owner.body.peer_id,
    instance_token: item.owner.body.instance_token,
    context: "owner confirms the refused cross-group release changed nothing",
  });
  expect(stillOwned.status).toBe(200);
  expect(stillOwned.body.item.locked).toBe(true);
  expect(stillOwned.body.item.locked_by).toBe(item.owner.body.peer_id);
});

// A row with no locked_group recorded (a bare, unregistered "by" string, as
// the add()/patch() helpers use) is not KNOWN to differ from the caller's
// group -- matchesLockScope only fails closed on it. The message must say so
// rather than assert a mismatch it never confirmed.
test("release:true on a card with no locked_group recorded gets the no-group message, never 'different group'", async () => {
  const item = await add({ title: "locked with no group on record", status: "in_progress" });
  expect(item.locked_group).toBeNull();

  const registered = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: "/tmp/release-no-group-recorded", git_root: null, tty: null,
    summary: "", host: "h-release-no-group-recorded", client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "release-no-group-recorded", group_secret_hash: null,
  });

  const refused = await post<UpsertRes & { error?: string }>(`${broker.url}/roadmap/upsert`, {
    id: item.id,
    by: registered.body.peer_id,
    instance_token: registered.body.instance_token,
    status: "planned",
    release: true,
  });
  expect(refused.status).toBe(409);
  expect(refused.body.error).toContain("no group recorded");
  expect(refused.body.error).not.toContain("different group");
});

test("release:true by a signed operator on a no-group lock names force:true as the available path", async () => {
  const item = await add({ title: "no-group lock released by signed operator", status: "in_progress" });
  expect(item.locked_group).toBeNull();

  const credential = FIXTURE_OPERATOR;
  const releaseBody = {
    route: "/roadmap/upsert",
    id: item.id,
    by: "operator",
    status: "planned",
    release: true,
    public_key: credential.publicKey,
  };
  const refused = await post<UpsertRes & { error?: string }>(`${broker.url}/roadmap/upsert`, {
    ...releaseBody,
    auth: buildAuthProof(credential.privateKey, releaseBody, { kind: "operator", operator_id: FIXTURE_OPERATOR_ID }),
  });
  expect(refused.status).toBe(409);
  expect(refused.body.error).toBe(
    `item is locked by 'test-peer' with no group recorded -- release cannot verify a group match and is refused; a signed operator may use force:true`
  );

  const forceBody = {
    route: "/roadmap/upsert",
    id: item.id,
    by: "operator",
    status: "planned",
    force: true,
    public_key: credential.publicKey,
  };
  const forced = await post<UpsertRes & { error?: string }>(`${broker.url}/roadmap/upsert`, {
    ...forceBody,
    auth: buildAuthProof(credential.privateKey, forceBody, { kind: "operator", operator_id: FIXTURE_OPERATOR_ID }),
  });
  expect(forced.status).toBe(200);
  expect(forced.body.item.locked).toBe(false);
});

// release:true ALONE (no status, no locked) must actually release -- not a
// silent no-op. Without the implicit nextStatus synthesis, resolveRoadmapLock
// sees zero delta and the write goes through leaving the card locked, which
// is worse than a refusal: the caller believes it acted.
test("release:true alone (no status field) actually releases: locked drops and status returns to planned", async () => {
  const groupId = "release-alone";
  const owner = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: "/tmp/release-alone-owner", git_root: null, tty: null,
    summary: "", host: "h-release-alone-owner", client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: groupId, group_secret_hash: null,
  });
  const teammate = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: "/tmp/release-alone-teammate", git_root: null, tty: null,
    summary: "", host: "h-release-alone-teammate", client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: groupId, group_secret_hash: null,
  });

  const item = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: owner.body.peer_id,
    instance_token: owner.body.instance_token,
    title: "locked by its owner, released bare by a same-group teammate",
    status: "in_progress",
  });
  expect(item.body.item.locked).toBe(true);

  const released = await post<UpsertRes & { error?: string }>(`${broker.url}/roadmap/upsert`, {
    id: item.body.item.id,
    by: teammate.body.peer_id,
    instance_token: teammate.body.instance_token,
    release: true,
  });
  expect(released.status).toBe(200);
  expect(released.body.item.locked).toBe(false);
  expect(released.body.item.locked_by).toBeNull();
  // THE MUTANT THIS PINS: drop the implicit nextStatus synthesis and this
  // reads "in_progress" (the write becomes a genuine silent no-op).
  expect(released.body.item.status).toBe("planned");
});

// The implicit nextStatus synthesis above is gated on existing.locked and on
// body.locked being fully absent -- without either gate it would reach far
// past a genuine "let go": an unproven bystander's bare release:true could
// reopen a settled card, or an owner's own explicit locked:false (documented
// to release while STAYING in_progress) would be silently overridden.
test("release:true alone on a DONE, unlocked card from an unproven author changes nothing", async () => {
  const item = await add({ title: "settled work, not locked", status: "in_progress" });
  const done = await patch(item.id, "test-peer", { status: "done" });
  expect(done.item!.locked).toBe(false);
  expect(done.item!.status).toBe("done");

  const attempt = await patch(item.id, "unproven-bystander", { release: true });
  expect(attempt.status).toBe(200);
  expect(attempt.item!.status).toBe("done");
});

test("release:true alone on an ARCHIVED, unlocked card does not restore it", async () => {
  const item = await add({ title: "archived work, not locked", status: "in_progress" });
  const archived = await patch(item.id, "test-peer", { status: "archived" });
  expect(archived.item!.locked).toBe(false);
  expect(archived.item!.status).toBe("archived");
  expect(archived.item!.deleted_at).not.toBeNull();

  const attempt = await patch(item.id, "unproven-bystander", { release: true });
  expect(attempt.status).toBe(200);
  expect(attempt.item!.status).toBe("archived");
  expect(attempt.item!.deleted_at).not.toBeNull();
});

test("release:true + locked:false from the owner stays in_progress, matching locked:false's own documented meaning", async () => {
  const groupId = "release-locked-false";
  const owner = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: "/tmp/release-locked-false-owner", git_root: null, tty: null,
    summary: "", host: "h-release-locked-false-owner", client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: groupId, group_secret_hash: null,
  });

  const item = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: owner.body.peer_id,
    instance_token: owner.body.instance_token,
    title: "owner releases its own lock while staying in_progress",
    status: "in_progress",
  });
  expect(item.body.item.locked).toBe(true);

  const released = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    id: item.body.item.id,
    by: owner.body.peer_id,
    instance_token: owner.body.instance_token,
    locked: false,
    release: true,
  });
  expect(released.status).toBe(200);
  expect(released.body.item.locked).toBe(false);
  // THE MUTANT THIS PINS: a releaseAlone that ignores body.locked === false
  // would force this to "planned" instead.
  expect(released.body.item.status).toBe("in_progress");
});

// Under the release bypass, only a target status of planned or in_progress
// is admitted -- release changes custody, it never closes or archives a card
// out from under its owner. force keeps its full reach (any status) as long
// as it stays inside the group.
test.each(["done", "archived"] as const)(
  "release:true + status:%s from a same-group teammate is REFUSED with the release-specific message",
  async (targetStatus) => {
    const groupId = `release-refuses-${targetStatus}`;
    const owner = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
      pid: livePid(), cwd: `/tmp/release-refuses-${targetStatus}-owner`, git_root: null, tty: null,
      summary: "", host: `h-release-refuses-${targetStatus}-owner`, client_pid: livePid(), claude_cli_pid: 1,
      project_key: PK, group_id: groupId, group_secret_hash: null,
    });
    const teammate = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
      pid: livePid(), cwd: `/tmp/release-refuses-${targetStatus}-teammate`, git_root: null, tty: null,
      summary: "", host: `h-release-refuses-${targetStatus}-teammate`, client_pid: livePid(), claude_cli_pid: 1,
      project_key: PK, group_id: groupId, group_secret_hash: null,
    });

    const item = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
      project_key: PK,
      by: owner.body.peer_id,
      instance_token: owner.body.instance_token,
      title: `locked by its owner, a same-group teammate tries to ${targetStatus} it via release`,
      status: "in_progress",
    });
    expect(item.body.item.locked).toBe(true);

    const refused = await post<UpsertRes & { error?: string }>(`${broker.url}/roadmap/upsert`, {
      id: item.body.item.id,
      by: teammate.body.peer_id,
      instance_token: teammate.body.instance_token,
      status: targetStatus,
      release: true,
    });
    expect(refused.status).toBe(409);
    // THE MUTANT THIS PINS: admitting the target status under release would
    // still return 409 from a DIFFERENT cause only by accident -- pin the
    // release-specific wording, not just the status code.
    expect(refused.body.error).toContain("release");
    expect(refused.body.error).toContain("custody");

    const stillOwned = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
      id: item.body.item.id,
      by: owner.body.peer_id,
      instance_token: owner.body.instance_token,
      context: `owner confirms the refused release-to-${targetStatus} changed nothing`,
    });
    expect(stillOwned.status).toBe(200);
    expect(stillOwned.body.item.status).toBe("in_progress");
    expect(stillOwned.body.item.locked).toBe(true);
  }
);

// release + an explicit claim (`locked: true`) in the SAME call is a
// reprise, not a disguised steal -- allowed under matchesLockScope, on the
// condition that all three lock-identity columns re-stamp to the new holder.
// Asserting on all three, not just one, is what would catch a mutant that
// stamps locked_by but forgets locked_group or locked_by_token.
test("release:true + locked:true from a same-group teammate is a reprise: re-stamps locked_by/locked_group/locked_by_token, and the ousted owner's next write 409s", async () => {
  const groupId = "reprise-samegroup";
  const owner = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: "/tmp/lot4-reprise-owner", git_root: null, tty: null,
    summary: "", host: "h-lot4-reprise-owner", client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: groupId, group_secret_hash: null,
  });
  const successor = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: "/tmp/lot4-reprise-successor", git_root: null, tty: null,
    summary: "", host: "h-lot4-reprise-successor", client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: groupId, group_secret_hash: null,
  });

  const item = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: owner.body.peer_id,
    instance_token: owner.body.instance_token,
    title: "locked by its owner, about to be reclaimed by a same-group successor",
    status: "in_progress",
  });
  expect(heldLockColumns(item.body.item.id).locked_by_token).toBe(owner.body.instance_token);

  const reprise = await post<UpsertRes & { error?: string }>(`${broker.url}/roadmap/upsert`, {
    id: item.body.item.id,
    by: successor.body.peer_id,
    instance_token: successor.body.instance_token,
    locked: true,
    release: true,
  });
  expect(reprise.status).toBe(200);
  expect(reprise.body.item.locked).toBe(true);
  expect(reprise.body.item.locked_by).toBe(successor.body.peer_id);
  expect(reprise.body.item.locked_group).toBe(groupId);
  expect(heldLockColumns(item.body.item.id).locked_by_token).toBe(successor.body.instance_token);
  expect(reprise.body.held_by_you).toBe(true);

  // The loud 409 that makes this safe: a bare context edit stays open to
  // everyone by design (guard fires on status/lock moves only), so the
  // ousted owner must be caught on an actual status write -- the shape an
  // agent unaware of the reprise would genuinely send to close its own card.
  const ousted = await post<UpsertRes & { error?: string }>(`${broker.url}/roadmap/upsert`, {
    id: item.body.item.id,
    by: owner.body.peer_id,
    instance_token: owner.body.instance_token,
    status: "done",
  });
  expect(ousted.status).toBe(409);
});

test("card e344fa79, review round 3 (ROUTE-LEVEL): the Deck's ORDINARY signed write on a locked card preserves locked_by/locked_group -- the routine path, and the one review measured most expensive to break", async () => {
  const host = "h-e344fa79-ordinary-deck";
  const cwd = "/tmp/e344fa79-ordinary-deck-repo";

  const owner = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd, git_root: null, tty: null,
    summary: "", host, client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "e344fa79-ordinary-deck-group", group_secret_hash: null,
  });

  const item = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: owner.body.peer_id,
    instance_token: owner.body.instance_token,
    title: "locked by its owner, about to receive an ordinary Deck save",
    status: "in_progress",
  });
  expect(item.body.item.locked).toBe(true);
  expect(item.body.item.locked_group).toBe("e344fa79-ordinary-deck-group");

  // Neither `status` nor `locked` in this body -- THAT is what makes it
  // ORDINARY (no lock-relevant field moves, so resolveRoadmapLock's claim
  // branches never fire and `claimed` resolves to false).
  const credential = FIXTURE_OPERATOR;
  const operatorId = FIXTURE_OPERATOR_ID;
  const ordinaryBody = {
    route: "/roadmap/upsert",
    id: item.body.item.id,
    by: "deck",
    context: "an unrelated edit, saved by the Deck while the card stays locked",
    public_key: credential.publicKey,
  };
  const saved = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    ...ordinaryBody,
    auth: buildAuthProof(credential.privateKey, ordinaryBody, { kind: "operator", operator_id: operatorId }),
  });
  expect(saved.status).toBe(200);
  expect(saved.body.item.locked).toBe(true);
  expect(saved.body.item.locked_by).toBe(owner.body.peer_id);
  expect(saved.body.item.locked_group).toBe("e344fa79-ordinary-deck-group");
});

test("card e344fa79, review round 3 (ROUTE-LEVEL): an ORDINARY write from a peer in a DIFFERENT group, on a card it does not own, preserves the true owner's locked_by/locked_group", async () => {
  const owner = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: "/tmp/repo", git_root: null, tty: null,
    summary: "", host: "h-e344fa79-ord-owner", client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "e344fa79-ordinary-tp-group-owner", group_secret_hash: null,
  });
  const thirdParty = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: "/tmp/repo", git_root: null, tty: null,
    summary: "", host: "h-e344fa79-ord-third", client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "e344fa79-ordinary-tp-group-third", group_secret_hash: null,
  });
  expect(thirdParty.body.peer_id).not.toBe(owner.body.peer_id); // a genuine third party, not a homonym

  const item = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: owner.body.peer_id,
    instance_token: owner.body.instance_token,
    title: "locked by its owner, about to receive an ordinary third-party save",
    status: "in_progress",
  });
  expect(item.body.item.locked).toBe(true);
  expect(item.body.item.locked_group).toBe("e344fa79-ordinary-tp-group-owner");

  // Neither `status` nor `locked` -- the guard lets this through (nothing
  // lock-relevant moves), and it must not reassign locked_by/locked_group
  // to the third party's own identity.
  const saved = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    id: item.body.item.id,
    by: thirdParty.body.peer_id,
    instance_token: thirdParty.body.instance_token,
    context: "an unrelated edit from a third party while the card stays locked",
  });
  expect(saved.status).toBe(200);
  expect(saved.body.item.locked).toBe(true);
  expect(saved.body.item.locked_by).toBe(owner.body.peer_id);
  expect(saved.body.item.locked_group).toBe("e344fa79-ordinary-tp-group-owner");
});

test("card 4441e883 (Trou A1): a proven author's claim stamps locked_by_token = its own instance_token, read off the live route", async () => {
  const reg = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: "/tmp/4441e883-a1", git_root: null, tty: null,
    summary: "", host: "h-4441e883-a1", client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "default", group_secret_hash: null,
  });
  expect(reg.status).toBe(200);

  const created = await add({ title: "A1: claimed via a proven author" });
  expect(heldLockColumns(created.id).locked_by_token).toBeNull();

  const claim = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    id: created.id,
    by: reg.body.peer_id,
    instance_token: reg.body.instance_token,
    status: "in_progress",
  });
  expect(claim.status).toBe(200);
  expect(claim.body.item.locked).toBe(true);
  expect(claim.body.item.locked_by).toBe(reg.body.peer_id);
  expect(heldLockColumns(created.id).locked_by_token).toBe(reg.body.instance_token);
  expect(claim.body.held_by_you).toBe(true);
});

test("card 4441e883 (Trou A2, the negative control that carries the weight): an ordinary third-party write on an already-locked card preserves the true owner's proven token, never overwrites or nulls it", async () => {
  const owner = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: "/tmp/4441e883-a2-owner", git_root: null, tty: null,
    summary: "", host: "h-4441e883-a2-owner", client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "4441e883-a2-group-owner", group_secret_hash: null,
  });
  const thirdParty = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: "/tmp/4441e883-a2-third", git_root: null, tty: null,
    summary: "", host: "h-4441e883-a2-third", client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "4441e883-a2-group-third", group_secret_hash: null,
  });
  expect(thirdParty.body.peer_id).not.toBe(owner.body.peer_id); // a genuine third party

  const item = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: owner.body.peer_id,
    instance_token: owner.body.instance_token,
    title: "A2: locked by its owner, about to receive an ordinary third-party save",
    status: "in_progress",
  });
  expect(item.body.item.locked).toBe(true);
  expect(heldLockColumns(item.body.item.id).locked_by_token).toBe(owner.body.instance_token);

  // Neither `status` nor `locked` -- an ORDINARY write, exactly the shape the
  // sibling locked_group test above uses. Must not reassign locked_by_token
  // to the third party's own proven token, and must not null it either.
  const saved = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    id: item.body.item.id,
    by: thirdParty.body.peer_id,
    instance_token: thirdParty.body.instance_token,
    context: "an unrelated edit from a third party while the card stays locked",
  });
  expect(saved.status).toBe(200);
  expect(saved.body.item.locked).toBe(true);
  expect(saved.body.item.locked_by).toBe(owner.body.peer_id);
  expect(heldLockColumns(item.body.item.id).locked_by_token).toBe(owner.body.instance_token);
  expect(saved.body.held_by_you).toBe(false);
  expect(JSON.stringify(saved.body)).not.toContain(owner.body.instance_token);

  const ownersNextWrite = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    id: item.body.item.id,
    by: owner.body.peer_id,
    instance_token: owner.body.instance_token,
    context: "the owner writes again after the third party edit",
  });
  expect(ownersNextWrite.body.held_by_you).toBe(true);
});

async function registerPeer(tag: string, groupId: string): Promise<{ instance_token: string; peer_id: string }> {
  const reg = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: `/tmp/${tag}`, git_root: null, tty: null,
    summary: "", host: `h-${tag}`, client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: groupId, group_secret_hash: null,
  });
  expect(reg.status).toBe(200);
  return reg.body;
}

test("the upsert response tells a proven holder it holds the work-lock, and tells anyone else or an unproven writer it does not", async () => {
  const holder = await registerPeer("held-by-you-holder", "held-by-you-group-a");
  const other = await registerPeer("held-by-you-other", "held-by-you-group-b");

  const claimed = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: holder.peer_id,
    instance_token: holder.instance_token,
    title: "held_by_you: claimed by a proven holder",
    status: "in_progress",
  });
  expect(claimed.body.held_by_you).toBe(true);

  const othersWrite = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    id: claimed.body.item.id,
    by: other.peer_id,
    instance_token: other.instance_token,
    context: "an ordinary edit from a peer that does not hold the lock",
  });
  expect(othersWrite.status).toBe(200);
  expect(othersWrite.body.item.locked).toBe(true);
  expect(othersWrite.body.held_by_you).toBe(false);

  const holdersNextWrite = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    id: claimed.body.item.id,
    by: holder.peer_id,
    instance_token: holder.instance_token,
    context: "the holder writes again after a third party edited the card",
  });
  expect(holdersNextWrite.body.held_by_you).toBe(true);

  const unprovenClaim = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: "unproven-claimant",
    title: "held_by_you: locked by a writer with no instance_token",
    status: "in_progress",
  });
  expect(unprovenClaim.body.item.locked).toBe(true);
  expect(unprovenClaim.body.held_by_you).toBe(false);
});

// A route in neither table below, and not probed by the guard, is unclassified: a new route defaults to "must be probed".
const ROUTES_WITHOUT_CARD: Record<string, string> = {
  "/roadmap/context-document/get": "returns one context document, no card",
  "/roadmap/context-document/list": "returns a document count or documents, no card",
  "/roadmap/context-document/sync/pull": "returns documents to a replica, no card",
  "/roadmap/context-document/sync/push": "returns one document, no card",
  "/roadmap/dispatch-atomic": "returns id, title and kind per card, after the write released the lock",
  "/roadmap/import": "returns the imported count and the skipped ids",
  "/roadmap/import-lots": "returns the imported count, lot ids and card ids, no card",
  "/roadmap/lock-park": "returns peer ids",
  "/roadmap/lock-release": "returns peer ids",
  "/roadmap/lot/close": "returns the lot record and card ids, no card",
  "/roadmap/lot/create": "returns the lot record, no card",
  "/roadmap/lot/rename": "returns the lot record, no card",
  "/roadmap/lot/execution/grant": "returns the lot id, the epoch and a peer id, no card",
  "/roadmap/lot/execution/resume": "returns the lot id and an epoch, no card",
  "/roadmap/lot/execution/close": "returns the lot id, an epoch and card ids, no card",
  "/roadmap/lot/execution/confirm-branch": "returns the lot id and a digest, no card",
  "/roadmap/lot/execution/remove-send": "returns the lot id, a card id and a count, no card",
  "/roadmap/lot/list": "returns lot records, no card",
  "/roadmap/sync/status": "returns counters",
};

// Served only by an upstream or a replica broker, which this file's broker is not.
const ROUTES_PROBED_ELSEWHERE: Record<string, string> = {
  "/roadmap/sync/pull": "tests/broker-roadmap-sync-routes.test.ts compares the stored token value to the pulled page",
  "/roadmap/sync/push": "tests/broker-roadmap-sync-routes.test.ts compares it to the refused push reply",
  "/roadmap/sync/lock": "same rowToSyncRow projection as pull and push",
  "/roadmap/sync/queue-delta": "same rowToSyncRow projection as pull and push",
  "/roadmap/sync/conflicts": "tests/broker-roadmap-replica.test.ts compares both sides of a card conflict, the upstream lot reading is probed below",
  "/roadmap/sync/resolve":
    "tests/broker-roadmap-replica.test.ts compares it to the card reply, tests/broker-roadmap-sync-routes.test.ts to the lot reply",
  "/roadmap/sync/resolve-relayed": "tests/broker-roadmap-sync-routes.test.ts compares the stored token value to its reply",
};

test("a lock holder's instance_token value appears in no roadmap response, and every roadmap route is probed or classified", async () => {
  const LEAK_PK = "github.com/vocsap/token-leak-repo";
  const groupId = "token-leak-group";
  const holder = await registerPeer("token-leak-holder", groupId);
  const teammate = await registerPeer("token-leak-teammate", groupId);
  const stranger = await registerPeer("token-leak-stranger", "token-leak-other-group");
  const proof = (peer: { instance_token: string; peer_id: string }) => ({ by: peer.peer_id, instance_token: peer.instance_token });

  const seen: { route: string; text: string; rendersCard: boolean }[] = [];
  const call = async (route: string, body: unknown, cardId: string | null): Promise<UpsertRes> => {
    const res = await post<UpsertRes>(`${broker.url}${route}`, body);
    const text = JSON.stringify(res.body);
    seen.push({ route, text, rendersCard: res.status === 200 && cardId !== null && text.includes(cardId) });
    return res.body;
  };

  const queued = await call("/roadmap/upsert", {
    project_key: LEAK_PK, ...proof(holder), title: "token leak: locked and queued", status: "in_progress", queue: 1,
  }, null);
  const spare = await call("/roadmap/upsert", {
    project_key: LEAK_PK, ...proof(holder), title: "token leak: locked, to be archived", status: "in_progress",
  }, null);
  const documented = await call("/roadmap/upsert", {
    project_key: LEAK_PK, ...proof(holder), title: "token leak: locked, to be deported", status: "in_progress", context: "a context to deport",
  }, null);
  expect(heldLockColumns(queued.item.id).locked_by_token, "the premise: the stored column holds the token").toBe(holder.instance_token);

  await call("/roadmap/list", { project_key: LEAK_PK, include_archived: true }, queued.item.id);
  await call("/roadmap/upsert", { id: queued.item.id, ...proof(stranger), context: "an ordinary edit by a stranger" }, queued.item.id);
  await call("/roadmap/append-context", { id: queued.item.id, ...proof(stranger), text: "appended by a stranger" }, queued.item.id);
  await call("/roadmap/context-document/deport", { id: documented.item.id, project_key: LEAK_PK, ...proof(holder), targets: ["body"] }, documented.item.id);
  await call("/roadmap/reorder", { project_key: LEAK_PK, ...proof(teammate), ids: [queued.item.id], waves: [[queued.item.id]] }, queued.item.id);
  await call("/roadmap/lot/execution/state", deckAuthored({ project_key: LEAK_PK, lot_id: "default" }), queued.item.id);
  await call("/roadmap/lot/move", { project_key: LEAK_PK, ...proof(teammate), ids: [queued.item.id], from: "default", to: null }, queued.item.id);
  await call("/roadmap/archive", { id: queued.item.id, ...proof(stranger) }, queued.item.id);
  await call("/roadmap/archive", { id: spare.item.id, ...proof(holder) }, spare.item.id);
  const ordered = await createNamedLot(broker, LEAK_PK, "token leak", [{ title: "token leak: ordered while locked" }]);
  const orderedId = ordered.ids[0]!;
  const lockDb = openBrokerDb(broker.dbPath);
  lockDb.run("UPDATE roadmap_items SET locked = 1, locked_by = ?, locked_by_token = ? WHERE id = ?", [
    holder.peer_id,
    holder.instance_token,
    orderedId,
  ]);
  lockDb.close();
  const rev = (await call("/roadmap/lot/execution/state", deckAuthored({ project_key: LEAK_PK, lot_id: ordered.lotId }), null)) as unknown as { queue_rev: number };
  await call(
    "/roadmap/lot/order",
    await lotAuthored(broker, "/roadmap/lot/order", {
      project_key: LEAK_PK,
      lot_id: ordered.lotId,
      waves: [[orderedId]],
      expected_queue_rev: rev.queue_rev,
    }),
    orderedId
  );

  const exported = await get(`${broker.url}/roadmap/export?project_key=${encodeURIComponent(LEAK_PK)}`);
  const exportedText = JSON.stringify(exported.body);
  seen.push({ route: "/roadmap/export", text: exportedText, rendersCard: exported.status === 200 && exportedText.includes(queued.item.id) });

  const cfgDir = mkdtempSync(join(tmpdir(), "cp-leak-cfg-"));
  try {
    const cli = Bun.spawn(["bun", join(import.meta.dir, "..", "cli.ts"), "roadmap-export", LEAK_PK], {
      env: scrubEnv(cfgDir, { CLAUDE_PEERS_BROKER_URL: broker.url }),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(cli.stdout).text(), new Response(cli.stderr).text(), cli.exited]);
    expect(code, err).toBe(0);
    expect(out, "the CLI export must name the locked card, or its leak check proves nothing").toContain(queued.item.id);
    seen.push({ route: "cli roadmap-export", text: out, rendersCard: false });
  } finally {
    rmSync(cfgDir, { recursive: true, force: true });
  }

  const discovered = discoverRoadmapRoutes(readFileSync(join(import.meta.dir, "..", "broker.ts"), "utf8"));
  const probed = new Set(seen.filter((s) => s.rendersCard).map((s) => s.route));
  const classified = { ...ROUTES_WITHOUT_CARD, ...ROUTES_PROBED_ELSEWHERE };
  expect(
    discovered.filter((route) => !probed.has(route) && !(route in classified)),
    "roadmap routes neither probed here nor classified"
  ).toEqual([]);
  expect(
    Object.keys(classified).filter((route) => !discovered.includes(route) || probed.has(route)),
    "classified routes that no longer exist, or that are probed after all"
  ).toEqual([]);
  expect(Object.entries(classified).filter(([, why]) => why.trim() === ""), "a classification without a reason").toEqual([]);

  const leaking = seen.filter((s) => s.text.includes(holder.instance_token)).map((s) => s.route);
  expect(leaking, "responses carrying the holder's instance_token").toEqual([]);
});

test("no lot conflict an upstream serves carries a peer's instance_token, even one stored inside it", async () => {
  const LEAK_PK = "github.com/vocsap/conflict-leak-repo";
  const bearer = crypto.randomUUID();
  const upstream = await startBroker({
    CLAUDE_PEERS_BROKER_TOKEN: bearer,
    CLAUDE_PEERS_SERVE_REPLICAS: "1",
    CLAUDE_PEERS_LOT_OFFLINE: "1",
  });
  try {
    const call = async <T>(route: string, body: unknown): Promise<{ status: number; body: T }> => {
      const res = await fetch(`${upstream.url}${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as T };
    };
    const holder = await call<{ instance_token: string; peer_id: string }>("/register", {
      pid: livePid(), cwd: "/tmp/conflict-leak", git_root: null, tty: null,
      summary: "", host: "h-conflict-leak", client_pid: livePid(), claude_cli_pid: 1,
      project_key: LEAK_PK, group_id: "conflict-leak-group", group_secret_hash: null,
    });
    const held = holder.body.instance_token;
    const card = await call<UpsertRes>("/roadmap/upsert", {
      project_key: LEAK_PK, by: holder.body.peer_id, instance_token: held, title: "held while a lot conflicts",
      status: "in_progress",
    });
    const cardId = card.body.item.id;
    const db = openBrokerDb(upstream.dbPath);
    const lock = db.query("SELECT locked_by_token FROM roadmap_items WHERE id = ?").get(cardId);
    expect(lock, "the premise: the stored column holds the token").toEqual({ locked_by_token: held });
    const mutation = await call<{ conflict_id: string; outcome: string }>("/roadmap/sync/queue-delta", {
      replica_id: "replica-leak", project_key: LEAK_PK, mutation_id: crypto.randomUUID(), version: 3,
      lots: [{ lot_id: "leak-lot", base: null, execution_refs: [] }, { lot_id: "default" }],
      meta: [],
      ops: [{ op: "move_members", ids: [cardId], from: "default", to: "leak-lot" }],
    });
    expect(mutation.body.outcome, JSON.stringify(mutation.body)).toBe("conflict");
    db.run(
      `UPDATE roadmap_sync_conflicts SET
         bases = json_set(bases, '$[0].instance_token', ?1),
         branches = json_set(branches, '$[0].instance_token', ?1, '$[0].mutation.instance_token', ?1)`,
      [held]
    );
    db.close();
    const asked = { project_key: LEAK_PK, lot_offline_protocol: 1 };

    const answers = [
      await call("/roadmap/sync/conflicts", asked),
      await call("/roadmap/sync/conflicts", { ...asked, conflict_id: mutation.body.conflict_id }),
      await call("/roadmap/sync/pull", { replica_id: "replica-leak", since_rev: 1_000_000, lot_offline_protocol: 1 }),
    ];

    for (const answer of answers) {
      const text = JSON.stringify(answer.body);
      expect([answer.status, text.includes(cardId), text.includes(held)]).toEqual([200, true, false]);
    }
  } finally {
    await stopBroker(upstream);
  }
}, 30_000);

// ----- lot execution guard, ahead of the work-lock -----

describe("a card of a named lot under execution", () => {
  type Attested = { peer_id: string; instance_token: string };
  let group: { id: string; hash: string };
  let run: RunCredential;
  let controller: Attested;
  let worker: Attested;
  let secondLead: Attested;

  const attestOn = async (b: TestBroker, credential: RunCredential, cwd: string): Promise<Attested> => {
    const res = await registerAttestedInstance(b, credential, "test-host", cwd, { project_key: PK });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  };
  const attest = (cwd: string) => attestOn(broker, run, cwd);

  const writeOn = (b: TestBroker, peer: Attested, id: string, fields: Record<string, unknown>) =>
    post<UpsertRes & { error?: string }>(`${b.url}/roadmap/upsert`, {
      id,
      by: peer.peer_id,
      instance_token: peer.instance_token,
      ...fields,
    });
  const write = (peer: Attested, id: string, fields: Record<string, unknown>) => writeOn(broker, peer, id, fields);

  const heldLot = async (...titles: string[]): Promise<NamedLot & { ids: string[] }> => {
    const lot = await createNamedLot(broker, PK, titles[0]!, titles.map((title) => ({ title })));
    seedLotExecution(broker, lot, { run, controller });
    return lot;
  };

  const byOtherOperator = (payload: Record<string, unknown>, route: string) => {
    const body = { route, ...payload, by: "deck", public_key: OTHER_OPERATOR.publicKey };
    const operator_id = deriveOperatorId(OTHER_OPERATOR.publicKey);
    return { ...body, auth: buildAuthProof(OTHER_OPERATOR.privateKey, body, { kind: "operator", operator_id }) };
  };

  const ageController = (b: TestBroker, peer: Attested, silentSec: number, status: "active" | "dormant") => {
    const db = openBrokerDb(b.dbPath);
    db.run("UPDATE peers SET status = ?, last_seen = ? WHERE instance_token = ?", [
      status,
      new Date(Date.now() - silentSec * 1000).toISOString(),
      peer.instance_token,
    ]);
    db.close();
  };

  beforeAll(async () => {
    const phrase = "lot-lock-group";
    group = { id: await groupId(phrase), hash: await sha256Hex(phrase) };
    run = await mintRunCredential(broker, group, PK);
    controller = await attest("/work/lot-lock-lead");
    worker = await attest("/work/lot-lock-worker");
    secondLead = await attest("/work/lot-lock-second-lead");
  });

  test("no agent or unwindowed operator write starts an execution; preparing the lot stays free", async () => {
    const lot = await createNamedLot(broker, PK, "prepared", [{ title: "claim me" }, { title: "close me" }]);

    const claimed = await write(controller, lot.ids[0]!, { status: "in_progress" });
    expect(claimed.status, JSON.stringify(claimed.body)).toBe(409);
    expect(claimed.body.error).toStartWith("lot_execution_not_started:");
    const deck = await post<{ error?: string }>(
      `${broker.url}/roadmap/upsert`,
      deckAuthored({ id: lot.ids[0]!, status: "in_progress", run_ref: run.run, group_id: group.id }, "/roadmap/upsert")
    );
    expect(deck.status, JSON.stringify(deck.body)).toBe(409);
    expect(lotExecutionRow(broker, lot)).toBeNull();

    const closed = await write(secondLead, lot.ids[1]!, { status: "done" });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
  });

  test("a card of the default lot is taken as before", async () => {
    const item = await add({ title: "default lot card", status: "planned", queue: 1 });
    const claimed = await write(secondLead, item.id, { status: "in_progress" });
    expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
  });

  test("force walks past the work-lock, never past the execution", async () => {
    const lot = await heldLot("forced");
    expect((await write(controller, lot.ids[0]!, { status: "in_progress" })).status).toBe(200);

    for (const fields of [
      { status: "done", force: true },
      { status: "in_progress", force: true },
      { locked: false, force: true },
      { kind: "bug", force: true },
      { release: true },
    ]) {
      const refused = await write(secondLead, lot.ids[0]!, fields);
      expect([fields, refused.status]).toEqual([fields, 409]);
      expect(refused.body.error).toStartWith("lot_execution_held:");
    }
  });

  test("text stays writable to anyone, and restating in_progress is a claim", async () => {
    const lot = await heldLot("texts");
    expect((await write(controller, lot.ids[0]!, { status: "in_progress" })).status).toBe(200);

    const text = await write(secondLead, lot.ids[0]!, { description: "noted by a bystander", tags: ["seen"] });
    expect(text.status, JSON.stringify(text.body)).toBe(200);
    const restated = await write(secondLead, lot.ids[0]!, { status: "in_progress", description: "again" });
    expect(restated.status, JSON.stringify(restated.body)).toBe(409);
    expect(restated.body.error).toStartWith("lot_execution_held:");
    // The Deck editor resends the stored status with every save.
    const edited = await post(
      `${broker.url}/roadmap/upsert`,
      deckAuthored({ id: lot.ids[0]!, status: "in_progress", title: "retitled by the operator" }, "/roadmap/upsert")
    );
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  });

  test("a directive's command, targets and dependencies move only for a holder", async () => {
    const card = { kind: "directive", directive: "clear", target_peer_ids: ["peer-a"] };
    const lot = await createNamedLot(broker, PK, "execution fields", [{ title: "steered" }]);
    const db = openBrokerDb(broker.dbPath);
    db.run("UPDATE roadmap_items SET kind = 'directive', directive = 'clear', target_peer_ids = ? WHERE id = ?", [
      JSON.stringify(card.target_peer_ids),
      lot.ids[0]!,
    ]);
    db.close();
    seedLotExecution(broker, lot, { run, controller });
    const dependency = await add({ title: "a dependency" });
    const id = lot.ids[0]!;

    for (const fields of [{ directive: "compact" }, { target_peer_ids: ["peer-b"] }, { depends_on: [dependency.id] }]) {
      const refused = await write(secondLead, id, fields);
      expect([fields, refused.status, refused.body.error?.split(":")[0]]).toEqual([fields, 409, "lot_execution_held"]);
    }
    const echoed = await write(secondLead, id, { ...card, depends_on: [], title: "retitled with the same fields" });
    expect(echoed.status, JSON.stringify(echoed.body)).toBe(200);
    expect(echoed.body.item).toMatchObject({ directive: "clear", target_peer_ids: ["peer-a"], depends_on: [] });

    const held = await write(controller, id, { target_peer_ids: ["peer-b"], depends_on: [dependency.id] });
    expect(held.status, JSON.stringify(held.body)).toBe(200);
    // Judged on what the write would store: a null directive keeps the command, an id prefix names the same card.
    const resolved = await write(secondLead, id, {
      directive: null,
      target_peer_ids: ["peer-b"],
      depends_on: [dependency.id.slice(0, 8)],
    });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body.item).toMatchObject({ directive: "clear", depends_on: [dependency.id] });
  });

  test("a worker claims only once granted", async () => {
    const lot = await heldLot("mandate");
    const refused = await write(worker, lot.ids[0]!, { status: "in_progress" });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);

    grantLotParticipant(broker, lot, worker.instance_token);

    const claimed = await write(worker, lot.ids[0]!, { status: "in_progress" });
    expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
    expect(claimed.body.item.locked_by).toBe(worker.peer_id);
  });

  test("archive, park and release meet the same execution", async () => {
    const lot = await heldLot("other doors");
    expect((await write(controller, lot.ids[0]!, { status: "in_progress" })).status).toBe(200);
    const peers = { project_key: PK, peer_ids: [controller.peer_id] };

    const refused = await post<{ error?: string }>(`${broker.url}/roadmap/archive`, {
      id: lot.ids[0]!,
      by: secondLead.peer_id,
      instance_token: secondLead.instance_token,
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toStartWith("lot_execution_held:");

    for (const route of ["/roadmap/lock-park", "/roadmap/lock-release"]) {
      const foreign = await post<Record<string, string[]>>(`${broker.url}${route}`, byOtherOperator(peers, route));
      expect([route, foreign.status, foreign.body.failed]).toEqual([route, 200, [controller.peer_id]]);
    }
    const parked = await post<{ parked: string[] }>(`${broker.url}/roadmap/lock-park`, deckAuthored(peers, "/roadmap/lock-park"));
    expect(parked.body.parked).toEqual([controller.peer_id]);
    const released = await post<{ released: string[] }>(`${broker.url}/roadmap/lock-release`, deckAuthored(peers, "/roadmap/lock-release"));
    expect(released.body.released).toEqual([controller.peer_id]);

    const byOperator = await post(`${broker.url}/roadmap/archive`, deckAuthored({ id: lot.ids[0]! }, "/roadmap/archive"));
    expect(byOperator.status, JSON.stringify(byOperator.body)).toBe(200);
  });

  test("no one moves a card out of a held lot or into it, its controller and operator included", async () => {
    const held = await heldLot("frozen membership");
    const prepared = await createNamedLot(broker, PK, "still prepared", [{ title: "free to move" }]);
    const loose = await add({ title: "waiting outside" });
    const move = (body: Record<string, unknown>) =>
      post<{ error?: string }>(`${broker.url}/roadmap/lot/move`, { project_key: PK, ...body });
    const asController = { by: controller.peer_id, instance_token: controller.instance_token };

    for (const [side, body] of [
      ["source", { ids: held.ids, from: held.lotId, to: null }],
      ["source to another lot", { ids: held.ids, from: held.lotId, to: prepared.lotId }],
      ["destination from a lot", { ids: prepared.ids, from: prepared.lotId, to: held.lotId }],
      ["destination from no lot", { ids: [loose.id], from: null, to: held.lotId }],
    ] as const) {
      const asOperator = await lotAuthored(broker, "/roadmap/lot/move", { project_key: PK, ...body });
      for (const res of [await move({ ...asController, ...body }), await move(asOperator)]) {
        expect([side, res.status, res.body.error?.split(":")[0]]).toEqual([side, 409, "lot_execution_held"]);
      }
    }

    const free = await move({ ...asController, ids: prepared.ids, from: prepared.lotId, to: null });
    expect(free.status, JSON.stringify(free.body)).toBe(200);
  });

  test("a controller silent for less than the delay still holds the lot", async () => {
    const quiet = await attest("/work/lot-lock-quiet-lead");
    const lot = await createNamedLot(broker, PK, "short silence", [{ title: "still held" }]);
    seedLotExecution(broker, lot, { run, controller: quiet });
    grantLotParticipant(broker, lot, worker.instance_token);
    ageController(broker, quiet, 120, "dormant");

    const claimed = await write(worker, lot.ids[0]!, { status: "in_progress" });

    expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
    expect(lotExecutionRow(broker, lot)?.state).toBe("running");
  });

  test("a controller that unregistered leaves the lot interrupted at the next claim", async () => {
    const leaving = await attest("/work/lot-lock-leaving-lead");
    const lot = await createNamedLot(broker, PK, "gone", [{ title: "orphaned" }]);
    seedLotExecution(broker, lot, { run, controller: leaving });
    grantLotParticipant(broker, lot, worker.instance_token);
    expect((await post(`${broker.url}/unregister`, { instance_token: leaving.instance_token })).status).toBe(200);

    const refused = await write(worker, lot.ids[0]!, { status: "in_progress" });

    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toStartWith("lot_execution_interrupted:");
    expect(lotExecutionRow(broker, lot)).toEqual({ state: "interrupted", interrupted_reason: "controller-gone" });
  });

  test("the sweep interrupts a silent holder, and its return does not resume the lot", async () => {
    const b = await startBroker({ CLAUDE_PEERS_LOT_EXECUTION_TTL_SEC: "1", CLAUDE_PEERS_LOCK_SWEEP_SEC: "1" });
    try {
      const shortRun = await mintRunCredential(b, group, PK);
      const lead = await attestOn(b, shortRun, "/work/lot-lock-swept-lead");
      const lot = await createNamedLot(b, PK, "swept", [{ title: "left behind" }]);
      seedLotExecution(b, lot, { run: shortRun, controller: lead });
      ageController(b, lead, 60, "dormant");

      const row = await pollUntil(10_000, 100, async () => {
        const value = lotExecutionRow(b, lot);
        return { done: value?.state !== "running", value };
      });
      expect(row).toEqual({ state: "interrupted", interrupted_reason: "controller-silent" });

      ageController(b, lead, 0, "active");
      const refused = await writeOn(b, lead, lot.ids[0]!, { status: "in_progress" });
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.error).toStartWith("lot_execution_interrupted:");
    } finally {
      await stopBroker(b);
    }
  }, 30_000);

  test("a broker restarted on the same database interrupts an expired holder before its first tick", async () => {
    const first = await startBroker();
    let second: TestBroker | null = null;
    try {
      const shortRun = await mintRunCredential(first, group, PK);
      const lead = await attestOn(first, shortRun, "/work/lot-lock-restarted-lead");
      const lot = await createNamedLot(first, PK, "restarted", [{ title: "across a restart" }]);
      seedLotExecution(first, lot, { run: shortRun, controller: lead });
      ageController(first, lead, 3600, "dormant");
      first.proc.kill();
      await first.proc.exited;

      second = await startBroker({ CLAUDE_PEERS_DB: first.dbPath });

      // The default sweep period is a minute: only the startup pass can have run.
      expect(lotExecutionRow(first, lot)?.state).toBe("interrupted");
    } finally {
      if (second) await stopBroker(second);
      await stopBroker(first);
    }
  }, 60_000);

  test("a replica broker refuses to take a card of a named lot", async () => {
    const b = await startBroker({
      CLAUDE_PEERS_BROKER_URL: "http://127.0.0.1:1",
      CLAUDE_PEERS_OFFLINE_REPLICA: "1",
    });
    try {
      const created = await post<UpsertRes>(`${b.url}/roadmap/upsert`, {
        project_key: PK,
        by: "test-peer",
        title: "mirrored lot card",
      });
      const db = openBrokerDb(b.dbPath);
      db.run("UPDATE roadmap_items SET lot_id = 'mirrored-lot' WHERE id = ?", [created.body.item.id]);
      db.close();

      const refused = await post<{ error?: string }>(`${b.url}/roadmap/upsert`, {
        id: created.body.item.id,
        by: "test-peer",
        status: "in_progress",
      });

      expect(refused.status, JSON.stringify(refused.body)).toBe(403);
      expect(refused.body.error).toStartWith("lot_execution_replica:");
    } finally {
      await stopBroker(b);
    }
  }, 30_000);
});

test("a lock sweep period outside 1..86400 or not an integer falls back to the default, and says so", async () => {
  // Above 2^31 ms a setInterval fires every few milliseconds instead of never.
  const warning = "CLAUDE_PEERS_LOCK_SWEEP_SEC is not an integer between 1 and 86400";
  const logOf = (b: TestBroker): string => readFileSync(join(b.tmpDir, "logs", "broker.log"), "utf8");
  const cases = [
    ["86401", true],
    ["3000000000", true],
    ["0", true],
    ["-5", true],
    ["abc", true],
    ["1.5", true],
    ["86400", false],
    ["1", false],
  ] as const;
  const probes = await Promise.allSettled(cases.map(([value]) => startBroker({ CLAUDE_PEERS_LOCK_SWEEP_SEC: value })));
  try {
    cases.forEach(([value, warned], index) => {
      const probe = probes[index]!;
      if (probe.status === "rejected") throw probe.reason;
      expect(logOf(probe.value).includes(warning), `value ${value}`).toBe(warned);
    });
  } finally {
    await Promise.all(probes.map((probe) => (probe.status === "fulfilled" ? stopBroker(probe.value) : undefined)));
  }
}, 60_000);

test("every unusable timer period of a broker is named in a warning, bounded, and arms no runaway timer", async () => {
  const periods = [
    ["CLAUDE_PEERS_DORMANT_SWEEP_SEC", "0", "1 and 86400, using 1"],
    ["CLAUDE_PEERS_CLEAN_INTERVAL_SEC", "-5", "1 and 86400, using 1"],
    ["CLAUDE_PEERS_PURGE_INTERVAL_SEC", "1", "60 and 86400, using 60"],
    ["CLAUDE_PEERS_SYNC_TICK_MS", "150", "200 and 86400000, using 200"],
    ["CLAUDE_PEERS_DISPATCH_WAIT_MAX_SEC", "0", "1 and 86400, using 1"],
    ["CLAUDE_PEERS_LOCK_SWEEP_SEC", "0", "1 and 86400, using 60"],
    ["CLAUDE_PEERS_DELEGATION_SWEEP_SEC", "3000000000", "1 and 86400, using 15"],
    ["CLAUDE_PEERS_LOT_EXECUTION_TTL_SEC", "0", "1 and 86400, using 600"],
  ] as const;
  // A replica, the only mode that arms the sync timer; nothing listens upstream.
  const b = await startBroker({
    ...Object.fromEntries(periods.map(([name, value]) => [name, value])),
    CLAUDE_PEERS_BROKER_URL: "http://127.0.0.1:1",
    CLAUDE_PEERS_BROKER_TOKEN: "x".repeat(32),
    CLAUDE_PEERS_OFFLINE_REPLICA: "1",
  });
  try {
    const lines = readFileSync(join(b.tmpDir, "logs", "broker.log"), "utf8").split("\n");
    const missing = periods
      .map(([name, , verdict]) => `${name} is not an integer between ${verdict}`)
      .filter((warning) => !lines.some((line) => line.includes("WARN") && new RegExp(`${warning}(?!\\d)`).test(line)));
    expect(missing, "variables without their own bounds and fallback warning").toEqual([]);
    const boot = lines.find((line) => line.includes("listening on")) ?? "";
    expect(boot.match(/(sweep_interval|purge_interval|sync_tick)=\w+/g)?.sort()).toEqual([
      "purge_interval=60s",
      "sweep_interval=1s",
      "sync_tick=200ms",
    ]);
    const stderr = readdirSync(b.tmpDir)
      .filter((file) => file.startsWith("broker-stderr"))
      .map((file) => readFileSync(join(b.tmpDir, file), "utf8"))
      .join("");
    expect(stderr.match(/Timeout\w+Warning/g), "timers armed with an unusable delay").toBeNull();
  } finally {
    await stopBroker(b);
  }
}, 60_000);
