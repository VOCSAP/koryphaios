// PLAN-v0.4 C3-M3: the Deck's roadmap client (desktop/src/main/roadmap-service).
// Verifies the project-key mirror stays consistent with server.ts (same remote
// normalization, same local: fallback) and drives the real broker routes.

import { test, expect, spyOn, beforeAll, afterAll } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";

import {
  groupId,
  livePid,
  openBrokerDb,
  post,
  scrubEnv,
  sha256Hex,
  startBroker,
  stopBroker,
  createNamedLot,
  FIXTURE_OPERATOR,
  mintRunCredential,
  registerAttestedInstance,
  runInboxProof,
  type TestBroker
} from "./_helper.ts";
import { reachedWithin } from "./_bounded-await.ts";
import { onDeckError } from "../desktop/src/main/log.ts";
import {
  fetchAtomicDispatchCapability,
  fetchDispatchRequests,
  resolveDispatchRequest
} from "../desktop/src/main/broker-client.ts";
import {
  atomicOperationId,
  brokerAtomicPort,
  createAssigner,
  createDispatcher,
  createDispatchWatcher,
  deckWatcherDeps,
  dispatchWave,
  windowSigner,
  runAssign,
  runDispatchRequestPoll,
  settleUnconfirmed,
  type AssignDeps,
  type AtomicPort,
  type AtomicWaveDeps,
  type DispatchWatcher
} from "../desktop/src/main/dispatch.ts";
import { queuedItems, wavesOf } from "../desktop/src/shared/workflow.ts";
import type { AtomicDispatchIntent } from "../shared/types.ts";
import {
  normalizeRemoteUrl,
  appendRoadmapContext,
  computeDeckProjectKey,
  configureRoadmapSigner,
  closeLotExecution,
  createRoadmapLot,
  deleteRoadmapLot,
  listRoadmapLots,
  moveRoadmapLot,
  orderRoadmapLot,
  renameRoadmapLot,
  removeLotSend,
  resumeLotExecution,
  setRoadmapRequestTimeout,
  fetchLotExecutionState,
  fetchLotConflictDetail,
  fetchLotConflicts,
  fetchRoadmapSyncStatus,
  LOT_BRANCH_LIST_MAX,
  LOT_DONE_ELSEWHERE_MAX,
  invalidateRoadmapSigner,
  resetRoadmapSigner,
  listRoadmap,
  postAtomicDispatch,
  upsertRoadmap,
  archiveRoadmap,
  reorderRoadmap,
  resolveRoadmapConflict,
  RoadmapRequestError
} from "../desktop/src/main/roadmap-service.ts";
import { createLotGestures } from "../desktop/src/main/lot-gestures.ts";
import {
  createLotResolutionGestures,
  lotResolutionBroker,
  type LotResolutionGestureDeps
} from "../desktop/src/main/lot-resolution-gestures.ts";
import { idleSweepRequest, operatorStopRequest } from "../desktop/src/main/roadmap-release-request.ts";
import {
  assignInProgress,
  markDirectiveDone,
  requestOperatorStop,
  unqueueDispatched,
  type GuardedWriteIo,
  type GuardedWriteResult
} from "../desktop/src/main/roadmap-guarded-write.ts";
import type { RoadmapItem, RoadmapUpsertFields } from "../desktop/src/shared/types";
import { isRoadmapStaleSaveError } from "../shared/roadmap-append.ts";
import { canonicalAutonomousDelta, parseAutonomousDelta } from "../shared/roadmap-lot-sync.ts";
import { normalizeRemoteUrl as coreNormalize } from "../shared/summarize.ts";
import { buildAuthProof, deriveOperatorId, generateCredential, INBOX_GATES } from "../shared/approval.ts";

let broker: TestBroker;
const tmpDirs: string[] = [];

// Card 39c40571 layer 2: these writes are authored by 'deck', so the broker
// demands an operator signature. Configuring the loader here exercises the same
// seam index.ts uses in the app, end to end against a real broker: a green
// round-trip below proves the Deck half and the broker half agree on the proof.
const deckOperator = generateCredential();

function signAs(operator: ReturnType<typeof generateCredential>): void {
  configureRoadmapSigner(() => (payload) => {
    const signed = { ...payload, public_key: operator.publicKey };
    return {
      public_key: operator.publicKey,
      auth: buildAuthProof(operator.privateKey, signed, {
        kind: "operator",
        operator_id: deriveOperatorId(operator.publicKey)
      })
    };
  });
}

beforeAll(async () => {
  broker = await startBroker({}, { trustedOperators: [deckOperator.publicKey, FIXTURE_OPERATOR.publicKey] });
  signAs(deckOperator);
});

afterAll(async () => {
  await stopBroker(broker);
  for (const d of tmpDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
});

function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), "cp-roadmap-"));
  tmpDirs.push(d);
  return d;
}

// ----- project key mirror -----

test("normalizeRemoteUrl mirrors the core implementation on the doc examples", () => {
  const cases = [
    "git@github.com:vocsap/claude-peers-mcp.git",
    "https://github.com/vocsap/claude-peers-mcp.git",
    "ssh://git@gitlab.com:2222/group/proj.git",
    "git://host/only",
    "plainstring"
  ];
  for (const c of cases) {
    expect(normalizeRemoteUrl(c)).toBe(coreNormalize(c));
  }
  expect(normalizeRemoteUrl("git@github.com:vocsap/claude-peers-mcp.git")).toBe(
    "github.com/vocsap/claude-peers-mcp"
  );
});

test("computeDeckProjectKey uses the normalized origin remote of a git dir", () => {
  const dir = tmpDir();
  execFileSync("git", ["init", "-q"], { cwd: dir, env: scrubEnv(dir) });
  execFileSync("git", ["remote", "add", "origin", "git@github.com:acme/widget.git"], { cwd: dir, env: scrubEnv(dir) });
  expect(computeDeckProjectKey(dir)).toBe("github.com/acme/widget");
});

test("computeDeckProjectKey falls back to local:<hash of git root>, matching server.ts", () => {
  const dir = tmpDir();
  execFileSync("git", ["init", "-q"], { cwd: dir, env: scrubEnv(dir) });
  // server.ts fallback: local: + sha256(gitRoot ?? cwd)[:16]. git may report a
  // symlink-resolved root (e.g. /private/var on macOS), so hash the same value
  // the service actually read.
  const gitRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: dir,
    encoding: "utf-8",
    env: scrubEnv(dir)
  }).trim();
  const expected = `local:${createHash("sha256").update(gitRoot, "utf-8").digest("hex").slice(0, 16)}`;
  expect(computeDeckProjectKey(dir)).toBe(expected);
});

test("computeDeckProjectKey on a non-git dir hashes the dir itself", () => {
  const dir = tmpDir();
  const expected = `local:${createHash("sha256").update(dir, "utf-8").digest("hex").slice(0, 16)}`;
  expect(computeDeckProjectKey(dir)).toBe(expected);
});

// ----- broker round-trip (operator writes stamped by='deck') -----

test("list/upsert/archive round-trip against a live broker", async () => {
  const endpoint = { url: broker.url, token: null };
  const key = "github.com/acme/deck-test";

  const created = await upsertRoadmap(endpoint, key, {
    title: "From the Deck",
    kind: "idea",
    priority: "should"
  });
  expect(created.created_by).toBe("deck");
  expect(created.kind).toBe("idea");

  const items = await listRoadmap(endpoint, key, {});
  expect(items.map((i) => i.id)).toContain(created.id);

  const patched = await upsertRoadmap(endpoint, key, {
    id: created.id,
    status: "in_progress"
  });
  expect(patched.status).toBe("in_progress");
  expect(patched.title).toBe("From the Deck");

  const archived = await archiveRoadmap(endpoint, created.id);
  expect(archived.status).toBe("archived");
  const after = await listRoadmap(endpoint, key, {});
  expect(after.map((i) => i.id)).not.toContain(created.id);
  const withArchived = await listRoadmap(endpoint, key, { include_archived: true });
  expect(withArchived.map((i) => i.id)).toContain(created.id);
});

// The broker stamps a content date with `new Date().toISOString()`, one
// millisecond at a time: two writes served in the same millisecond carry the
// same date, so a date that must differ is written only after the clock has
// passed the one it is compared with.
// The wall clock is only the condition waited on: the budget runs on the
// monotonic clock, which a wall clock set backwards cannot stall.
interface ClockPastIo {
  now: () => string;
  yieldTurn: () => Promise<void>;
  elapsedMs: () => number;
}
const realClockPastIo: ClockPastIo = {
  now: () => new Date().toISOString(),
  yieldTurn: () => new Promise((resolve) => setImmediate(resolve)),
  elapsedMs: () => performance.now(),
};

async function clockPast(date: string | null, io: ClockPastIo = realClockPastIo): Promise<void> {
  if (date === null) throw new Error("a write that must move the content date returned none");
  const deadline = io.elapsedMs() + 1_000;
  while (io.now() <= date) {
    if (io.elapsedMs() > deadline) throw new Error(`the clock did not move past ${date}`);
    await io.yieldTurn();
  }
}

test("clockPast waits while the clock still reads the date it is compared with", async () => {
  const date = "2026-01-01T00:00:00.000Z";
  const reads = [date, date, "2026-01-01T00:00:00.001Z"];
  let turns = 0;
  await clockPast(date, {
    now: () => reads.shift() ?? "2026-01-01T00:00:00.002Z",
    yieldTurn: async () => {
      turns += 1;
    },
    elapsedMs: () => 0,
  });
  expect(turns, "one turn for each read that still shows the date").toBe(2);
});

test("clockPast refuses a missing date and gives up on its own budget", async () => {
  await expect(clockPast(null)).rejects.toThrow("returned none");
  const date = "2026-01-01T00:00:00.000Z";
  let elapsed = 0;
  let turns = 0;
  const outcome = await reachedWithin(
    clockPast(date, {
      now: () => date,
      yieldTurn: () =>
        new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
          elapsed += 500;
          turns += 1;
        }),
      elapsedMs: () => elapsed,
    }).then(
      () => "returned",
      (error: unknown) => String(error)
    ),
    "clockPast on a clock that never moves"
  );
  expect(outcome).toContain("did not move past");
  expect(turns, "it gives up at the first check after 1000 ms, not at 1000 ms and not later").toBe(3);
});

test("the real clockPast budget runs on a clock that a wall clock set backwards cannot move", () => {
  const wallClock = Date.now;
  Date.now = () => -1;
  try {
    const first = realClockPastIo.elapsedMs();
    const second = realClockPastIo.elapsedMs();
    expect(first, "the budget clock does not read the wall clock").toBeGreaterThanOrEqual(0);
    expect(second).toBeGreaterThanOrEqual(first);
  } finally {
    Date.now = wallClock;
  }
});

test("the real clockPast hands the turn to the event loop, not to a microtask", async () => {
  let ran = false;
  setImmediate(() => {
    ran = true;
  });
  await realClockPastIo.yieldTurn();
  expect(ran, "a turn of the event loop passed before the wait ended").toBe(true);
});

test("the idle sweep keeps a card's content date, the operator stop and the dispatch writes move it", async () => {
  const endpoint = { url: broker.url, token: null };
  const key = "github.com/acme/deck-content-date";
  const dateOf = async (id: string): Promise<string | null> =>
    (await listRoadmap(endpoint, key, {})).find((i) => i.id === id)!.content_updated_at;

  const created = await upsertRoadmap(endpoint, key, { title: "Content date", kind: "idea", status: "idea" });
  expect(typeof created.content_updated_at).toBe("string");

  await clockPast(created.content_updated_at);
  const planned = await upsertRoadmap(endpoint, key, { id: created.id, queue: null, status: "planned" });
  expect(planned.content_updated_at).not.toBe(created.content_updated_at);
  await clockPast(planned.content_updated_at);
  const dequeued = await upsertRoadmap(endpoint, key, { id: created.id, queue: null, status: "planned" });
  expect(dequeued.content_updated_at).toBe(planned.content_updated_at);

  await clockPast(planned.content_updated_at);
  const assigned = await upsertRoadmap(endpoint, key, { id: created.id, status: "in_progress", queue: null });
  expect(assigned.content_updated_at).not.toBe(planned.content_updated_at);

  const locked = await upsertRoadmap(endpoint, key, { id: created.id, locked: true });
  expect(locked.locked).toBe(true);
  await clockPast(assigned.content_updated_at);
  const swept = await upsertRoadmap(endpoint, key, idleSweepRequest(locked));
  expect(swept.status).toBe("planned");
  expect(swept.content_updated_at).toBe(assigned.content_updated_at);
  expect(await dateOf(created.id)).toBe(assigned.content_updated_at);

  const reassigned = await upsertRoadmap(endpoint, key, { id: created.id, status: "in_progress", queue: null });
  await clockPast(reassigned.content_updated_at);
  const stopped = await upsertRoadmap(endpoint, key, operatorStopRequest(reassigned));
  expect(stopped.status).toBe("planned");
  expect(stopped.content_updated_at).not.toBe(reassigned.content_updated_at);

  await clockPast(stopped.content_updated_at);
  const appended = await appendRoadmapContext(endpoint, created.id, "directive report");
  expect(appended.content_updated_at).not.toBe(stopped.content_updated_at);

  await upsertRoadmap(endpoint, key, { id: created.id, queue: 1 });
  await clockPast(appended.content_updated_at);
  const done = await upsertRoadmap(endpoint, key, { id: created.id, queue: null, status: "done" });
  expect(done.status).toBe("done");
  expect(typeof done.content_updated_at, "the write that closes the card still dates its content").toBe("string");
  expect(done.content_updated_at).not.toBe(appended.content_updated_at);
});

// upsertRoadmap relies on `...fields` spread to carry inactive onto the wire; a
// pick-list there would silently drop the field with no type or runtime error,
// so only a real round trip proves it survives.
test("appendRoadmapContext signs and persists a Deck-authored context note", async () => {
  const endpoint = { url: broker.url, token: null };
  const key = "github.com/acme/deck-context-append";
  const created = await upsertRoadmap(endpoint, key, { title: "context target" });

  const appended = await appendRoadmapContext(endpoint, created.id, "unresolved directive target");
  expect(appended.context).toContain("unresolved directive target");
  expect(appended.updated_by).toBe("deck");

  const stored = (await listRoadmap(endpoint, key, {})).find((item) => item.id === created.id);
  expect(stored?.context).toContain("unresolved directive target");
});

test("a Deck Save carrying a revision an append moved is rejected as a stale save the renderer recognizes", async () => {
  const endpoint = { url: broker.url, token: null };
  const key = "github.com/acme/deck-stale-save";
  const opened = await upsertRoadmap(endpoint, key, { title: "stale save target", context: "operator context" });
  expect(opened.content_rev).toBeNumber();

  await appendRoadmapContext(endpoint, opened.id, "concurrent agent fact");
  const rejection = await upsertRoadmap(endpoint, key, {
    id: opened.id,
    context: "operator context, edited",
    expected_content_rev: opened.content_rev
  }).then(
    () => null,
    (e: unknown) => e
  );

  expect(rejection).toBeInstanceOf(RoadmapRequestError);
  expect((rejection as RoadmapRequestError).status).toBe(409);
  expect(isRoadmapStaleSaveError(String(rejection))).toBe(true);
  const stored = (await listRoadmap(endpoint, key, {})).find((item) => item.id === opened.id);
  expect(stored?.context).toContain("concurrent agent fact");
  expect(stored?.context).not.toContain("edited");
});

test("a Deck Save merged onto an agent's claim keeps the agent's lock", async () => {
  const endpoint = { url: broker.url, token: null };
  const key = "github.com/acme/deck-save-after-claim";
  const opened = await upsertRoadmap(endpoint, key, { title: "claimed meanwhile", status: "planned" });

  const claim = await post<{ item?: { locked: boolean; locked_by: string | null } }>(`${broker.url}/roadmap/upsert`, {
    id: opened.id,
    by: "agent-x",
    status: "in_progress",
  });
  expect(claim.status).toBe(200);
  const claimed = (await listRoadmap(endpoint, key, {})).find((item) => item.id === opened.id)!;
  expect({ locked: claimed.locked, locked_by: claimed.locked_by }).toEqual({ locked: true, locked_by: "agent-x" });

  const saved = await upsertRoadmap(endpoint, key, {
    id: opened.id,
    title: "title edited by the operator",
    status: "in_progress",
    expected_content_rev: claimed.content_rev,
  });

  expect(saved.title).toBe("title edited by the operator");
  expect({ locked: saved.locked, locked_by: saved.locked_by }).toEqual({ locked: true, locked_by: "agent-x" });
});

test("upsertRoadmap threads `inactive` through to the broker, same call shape as toggleInactive", async () => {
  const endpoint = { url: broker.url, token: null };
  const key = "github.com/acme/deck-inactive-test";

  const created = await upsertRoadmap(endpoint, key, { title: "parked from the Deck" });
  expect(created.inactive).toBe(false);

  // Exactly the shape RoadmapView.tsx's toggleInactive() sends: only `id`
  // and `inactive`, nothing else.
  const parked = await upsertRoadmap(endpoint, key, { id: created.id, inactive: true });
  expect(parked.inactive).toBe(true);
  expect(parked.title).toBe("parked from the Deck"); // untouched field survives too

  const reactivated = await upsertRoadmap(endpoint, key, { id: created.id, inactive: false });
  expect(reactivated.inactive).toBe(false);

  // Belt-and-suspenders: re-read through the OTHER read path (listRoadmap),
  // so a bug that only affected the upsert response's own echo, not the
  // stored row, would not hide behind it.
  const parkedAgain = await upsertRoadmap(endpoint, key, { id: created.id, inactive: true });
  expect(parkedAgain.inactive).toBe(true);
  const items = await listRoadmap(endpoint, key, {});
  const stored = items.find((i) => i.id === created.id);
  expect(stored?.inactive).toBe(true);
});

test("broker errors surface as thrown messages", async () => {
  const endpoint = { url: broker.url, token: null };
  await expect(upsertRoadmap(endpoint, "k", { title: "" })).rejects.toThrow(/title/);
  await expect(archiveRoadmap(endpoint, "unknown-id")).rejects.toThrow(/unknown/);
});

// This broker is no replica: a proof its author gate accepts is then refused for the deployment, so that
// refusal tells the signed route was /roadmap/sync/resolve (another route is a 403, none a 400).
test("resolveRoadmapConflict signs the route of the door it posts to", async () => {
  const endpoint = { url: broker.url, token: null };
  await expect(resolveRoadmapConflict(endpoint, "no-such-card", "local")).rejects.toThrow(/replica broker only/);
});

// Waves (roadmap card 42edc88b phase 1): the optional param threads through
// to the broker, byte-identical wire shape (no `waves` key) when omitted --
// but the broker requires the field, so omitting it is refused.
test("reorderRoadmap threads an optional waves param through to the broker", async () => {
  const endpoint = { url: broker.url, token: null };
  const key = "github.com/acme/deck-waves-test";

  const a = await upsertRoadmap(endpoint, key, { title: "wave a" });
  const b = await upsertRoadmap(endpoint, key, { title: "wave b" });

  const items = await reorderRoadmap(endpoint, key, [a.id, b.id], [[a.id, b.id]]);
  const byId = new Map(items.map((i) => [i.id, i]));
  expect(byId.get(a.id)?.queue).toBe(1);
  expect(byId.get(b.id)?.queue).toBe(1);

  // Omitting waves is refused by the broker (D1), not silently flattened.
  await expect(reorderRoadmap(endpoint, key, [a.id, b.id])).rejects.toThrow(/waves/);
});

// Card 39c40571 layer 2, DECK-SIDE negative control.
//
// Every test above passes BECAUSE a signer is configured, which means they
// cannot tell a working signature from a broker that stopped asking. Removing
// the signer must therefore turn the very same call into a refusal, and the
// message must be specific enough for a reader to tell an ACTIVE guard from an
// ABSENT one -- the two are indistinguishable from the outside otherwise, and
// a broker process can be hours older than the code it was started from.
test("with no signer configured, an operator-authored write is refused, loudly", async () => {
  const endpoint = { url: broker.url, token: null };
  const key = "github.com/acme/deck-unsigned-test";

  // First prove the probe SEES: signed, this exact call works.
  const ok = await upsertRoadmap(endpoint, key, { title: "signed write" });
  expect(ok.id.length).toBeGreaterThan(10);

  resetRoadmapSigner();
  try {
    await expect(
      upsertRoadmap(endpoint, key, { title: "unsigned write" })
    ).rejects.toThrow(/sign the write with the operator credential/);
  } finally {
    configureRoadmapSigner(() => (payload) => {
      const signed = { ...payload, public_key: deckOperator.publicKey };
      return {
        public_key: deckOperator.publicKey,
        auth: buildAuthProof(deckOperator.privateKey, signed, {
          kind: "operator",
          operator_id: deriveOperatorId(deckOperator.publicKey)
        })
      };
    });
  }
});

const deckSigner = (payload: Record<string, unknown>) => {
  const signed = { ...payload, public_key: deckOperator.publicKey };
  return {
    public_key: deckOperator.publicKey,
    auth: buildAuthProof(deckOperator.privateKey, signed, {
      kind: "operator",
      operator_id: deriveOperatorId(deckOperator.publicKey)
    })
  };
};

async function withSignerLoader(loader: Parameters<typeof configureRoadmapSigner>[0], run: () => Promise<void>): Promise<void> {
  configureRoadmapSigner(loader);
  try {
    await run();
  } finally {
    configureRoadmapSigner(() => deckSigner);
  }
}

test("an async signer loader signs the write: the request waits for the signature", async () => {
  const endpoint = { url: broker.url, token: null };
  const key = "github.com/acme/deck-async-signer-test";
  await withSignerLoader(
    async () => {
      await Promise.resolve();
      return deckSigner;
    },
    async () => {
      expect((await upsertRoadmap(endpoint, key, { title: "async signed" })).id.length).toBeGreaterThan(10);
    }
  );
});

test("two concurrent first signatures share one load of the signer", async () => {
  const endpoint = { url: broker.url, token: null };
  const key = "github.com/acme/deck-concurrent-signer-test";
  let loads = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await withSignerLoader(
    async () => {
      loads += 1;
      await gate;
      return deckSigner;
    },
    async () => {
      const pending = [
        upsertRoadmap(endpoint, key, { title: "first" }),
        upsertRoadmap(endpoint, key, { title: "second" })
      ];
      release();
      const both = await Promise.all(pending);
      expect(both.map((item) => item.title).sort()).toEqual(["first", "second"]);
      expect(loads).toBe(1);
      await upsertRoadmap(endpoint, key, { title: "third" });
      expect(loads, "a loaded signer is cached for the next writes").toBe(1);
    }
  );
});

test("a loader that has no signer yet is asked again on the next write", async () => {
  const endpoint = { url: broker.url, token: null };
  const key = "github.com/acme/deck-retry-signer-test";
  let loads = 0;
  await withSignerLoader(
    async () => {
      loads += 1;
      return loads === 1 ? null : deckSigner;
    },
    async () => {
      await expect(upsertRoadmap(endpoint, key, { title: "too early" })).rejects.toThrow(/sign the write with the operator credential/);
      expect((await upsertRoadmap(endpoint, key, { title: "retried" })).id.length).toBeGreaterThan(10);
      expect(loads).toBe(2);
    }
  );
});

const identityTaggedSigner = (identity: string, used: string[]) => (payload: Record<string, unknown>) => {
  used.push(identity);
  return deckSigner(payload);
};

function gate(): { opened: Promise<void>; open: () => void } {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

test("after the signer is invalidated, the next write signs with the identity the loader now returns", async () => {
  const endpoint = { url: broker.url, token: null };
  const key = "github.com/acme/deck-invalidate-signer-test";
  const used: string[] = [];
  let onDisk = "old";
  await withSignerLoader(
    () => identityTaggedSigner(onDisk, used),
    async () => {
      await upsertRoadmap(endpoint, key, { title: "before enrolment" });
      onDisk = "new";
      invalidateRoadmapSigner();
      await upsertRoadmap(endpoint, key, { title: "after enrolment" });
      expect(used, "each write is signed by the identity on disk when its signer was loaded").toEqual(["old", "new"]);
    }
  );
});

test("a signer load that started before the invalidation does not put the old identity back in the cache", async () => {
  const endpoint = { url: broker.url, token: null };
  const key = "github.com/acme/deck-invalidate-inflight-test";
  const used: string[] = [];
  let onDisk = "old";
  let loads = 0;
  let firstLoadStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    firstLoadStarted = resolve;
  });
  let releaseFirstLoad: () => void = () => {};
  const firstLoadGate = new Promise<void>((resolve) => {
    releaseFirstLoad = resolve;
  });
  const secondLoad = gate();
  await withSignerLoader(
    async () => {
      loads += 1;
      const load = loads;
      const identity = onDisk;
      if (load === 1) {
        firstLoadStarted();
        await firstLoadGate;
      }
      if (load === 2) secondLoad.open();
      return identityTaggedSigner(identity, used);
    },
    async () => {
      const inFlight = upsertRoadmap(endpoint, key, { title: "signed while the enrolment lands" });
      await started;
      onDisk = "new";
      invalidateRoadmapSigner();
      try {
        const afterEnrolment = upsertRoadmap(endpoint, key, { title: "after enrolment" });
        await reachedWithin(secondLoad.opened, "a signer load after the invalidation", 1500);
        await afterEnrolment;
      } finally {
        releaseFirstLoad();
      }
      await inFlight;
      await upsertRoadmap(endpoint, key, { title: "after the old load settled" });
      expect(used, "the write that loaded the old signer keeps it; every later write signs with the new identity").toEqual([
        "new",
        "old",
        "new"
      ]);
      expect(loads, "the late old load must not force a third load either").toBe(2);
    }
  );
});

test("an old signer load settling late does not clear the load of the new generation: a later write joins it", async () => {
  const endpoint = { url: broker.url, token: null };
  const key = "github.com/acme/deck-invalidate-late-settle-test";
  let loads = 0;
  const firstStarted = gate();
  const firstRelease = gate();
  const secondStarted = gate();
  const secondRelease = gate();
  await withSignerLoader(
    async () => {
      loads += 1;
      const load = loads;
      if (load === 1) {
        firstStarted.open();
        await firstRelease.opened;
      }
      if (load === 2) {
        secondStarted.open();
        await secondRelease.opened;
      }
      return deckSigner;
    },
    async () => {
      try {
        const first = upsertRoadmap(endpoint, key, { title: "first, old load" });
        await reachedWithin(firstStarted.opened, "the first signer load started", 1500);
        invalidateRoadmapSigner();
        const second = upsertRoadmap(endpoint, key, { title: "second, load after the invalidation" });
        await reachedWithin(secondStarted.opened, "the signer load after the invalidation started", 1500);
        firstRelease.open();
        await reachedWithin(first, "the write holding the old load settled", 1500);
        const third = upsertRoadmap(endpoint, key, { title: "third, while the second load is pending" });
        secondRelease.open();
        await reachedWithin(Promise.all([second, third]), "the writes of the new generation settled", 1500);
        expect(loads, "the third write joins the pending load instead of starting another").toBe(2);
      } finally {
        firstRelease.open();
        secondRelease.open();
      }
    }
  );
});

type GuardedSite = {
  name: string;
  create: RoadmapUpsertFields;
  run: (snapshot: RoadmapItem, io: GuardedWriteIo) => Promise<GuardedWriteResult>;
  applied: Partial<RoadmapItem>;
};

const GUARDED_SITES: GuardedSite[] = [
  {
    name: "directive done-write",
    create: { kind: "directive", directive: "clear", status: "planned", queue: 1 },
    run: markDirectiveDone,
    applied: { status: "done", queue: null }
  },
  { name: "dispatch unqueue", create: { status: "idea", queue: 1 }, run: unqueueDispatched, applied: { status: "planned", queue: null } },
  { name: "assignment", create: { status: "planned", queue: 1 }, run: assignInProgress, applied: { status: "in_progress", queue: null } },
  { name: "operator stop", create: { status: "in_progress" }, run: requestOperatorStop, applied: { status: "planned" } }
];

for (const site of GUARDED_SITES) {
  const setup = async (concurrent: (endpoint: { url: string; token: null }, id: string) => Promise<unknown>) => {
    const endpoint = { url: broker.url, token: null };
    const key = "github.com/acme/guarded-" + site.name.replace(/\W+/g, "-") + "-" + Math.random().toString(36).slice(2, 8);
    const created = await upsertRoadmap(endpoint, key, { title: "guarded target", ...site.create });
    const snapshot = (await listRoadmap(endpoint, key, {})).find((i) => i.id === created.id)!;
    await concurrent(endpoint, created.id);
    const traces: string[] = [];
    const io: GuardedWriteIo = {
      read: async (id) => (await listRoadmap(endpoint, key, {})).find((i) => i.id === id) ?? null,
      write: (fields) => upsertRoadmap(endpoint, key, fields),
      trace: (line) => traces.push(line)
    };
    const result = await site.run(snapshot, io);
    const stored = (await listRoadmap(endpoint, key, { include_archived: true })).find((i) => i.id === created.id)!;
    return { result, stored, traces };
  };

  test(`${site.name}: a card done between the read and the write stays done`, async () => {
    const { result, stored, traces } = await setup((endpoint, id) => upsertRoadmap(endpoint, "ignored", { id, status: "done" }));
    expect(result).toEqual({ written: false, reason: "ineligible" });
    expect(stored.status).toBe("done");
    expect(traces).toHaveLength(1);
  });

  test(`${site.name}: a card archived between the read and the write stays archived`, async () => {
    const { result, stored } = await setup((endpoint, id) => archiveRoadmap(endpoint, id));
    expect(result).toEqual({ written: false, reason: "gone" });
    expect(stored.status).toBe("archived");
  });

  test(`${site.name}: a title edited between the read and the write still gets the decision, once`, async () => {
    const { result, stored } = await setup((endpoint, id) => upsertRoadmap(endpoint, "ignored", { id, title: "renamed meanwhile" }));
    expect(result.written).toBe(true);
    expect(stored).toMatchObject({ title: "renamed meanwhile", ...site.applied });
  });
}

let atomicSeq = 0;

type PostWrap = (
  real: AtomicPort["post"],
  action: "execute" | "resolve",
  intent: AtomicDispatchIntent,
  n: number
) => ReturnType<AtomicPort["post"]>;

async function atomicScenario() {
  atomicSeq += 1;
  const secret = `lot-i-${atomicSeq}-${broker.port}`;
  const group = { id: await groupId(secret), hash: await sha256Hex(secret) };
  const register = async (name: string) =>
    (
      await post<{ peer_id: string; instance_token: string }>(`${broker.url}/register`, {
        pid: livePid(),
        cwd: `/lot-i/${name}${atomicSeq}`,
        git_root: null,
        tty: null,
        summary: "",
        host: `h${name}${atomicSeq}`,
        client_pid: 1,
        project_key: null,
        group_id: group.id,
        group_secret_hash: group.hash
      })
    ).body;
  const lead = await register("lead");
  const worker = await register("worker");
  const endpoint = { url: broker.url, token: null };
  const project = `github.com/vocsap/lot-i-${atomicSeq}`;
  const capability = (await fetchAtomicDispatchCapability(endpoint))!;
  const posted: { action: string; operationId: string }[] = [];
  const portWith = (wrap?: PostWrap): AtomicPort => ({
    capability,
    projectKey: project,
    groupId: group.id,
    runRef: null,
    newOperationId: () => atomicOperationId(Date.now(), randomUUID(), capability),
    post: (action, intent) => {
      posted.push({ action, operationId: intent.operation_id });
      const real: AtomicPort["post"] = (a, i) => postAtomicDispatch(endpoint, { action: a, intent: i, groupSecretHash: group.hash });
      return wrap ? wrap(real, action, intent, posted.length) : real(action, intent);
    }
  });
  const queued = async (count: number): Promise<RoadmapItem[]> => {
    for (let n = 0; n < count; n++) {
      await upsertRoadmap(endpoint, project, { title: `lot I card ${atomicSeq}.${n}`, status: "planned", queue: 1 });
    }
    return queuedItems(await listRoadmap(endpoint, project, {}));
  };
  const reread = async (): Promise<RoadmapItem[]> => {
    const items = await listRoadmap(endpoint, project, {});
    const ids = wavesOf(queuedItems(items))[0] ?? [];
    return ids.map((id) => items.find((i) => i.id === id)!).filter((i) => i.kind !== "directive");
  };
  const messagesTo = (token: string): { id: number; text: string }[] => {
    const db = openBrokerDb(broker.dbPath, { readonly: true });
    try {
      return db.query("SELECT id, text FROM messages WHERE to_token = ? ORDER BY id").all(token) as { id: number; text: string }[];
    } finally {
      db.close();
    }
  };
  const waveDeps = (port: AtomicPort): AtomicWaveDeps => ({
    port,
    target: () => ({ peerId: lead.peer_id, kind: "lead" }),
    reread,
    journal: () => {},
    warn: () => {}
  });
  const legacyMustNotRun = {
    announce: async (): Promise<number> => {
      throw new Error("legacy announce must not run");
    },
    upsert: async (): Promise<void> => {
      throw new Error("legacy upsert must not run");
    },
    warn: (): void => {}
  };
  const assignDeps = (port: AtomicPort): AssignDeps => ({
    local: true,
    atomic: port,
    read: async (id) => (await listRoadmap(endpoint, project, {})).find((i) => i.id === id) ?? null,
    announce: async () => {
      throw new Error("legacy announce must not run");
    },
    write: async () => {
      throw new Error("legacy write must not run");
    },
    journal: () => {},
    warn: () => {},
    traceError: () => {},
    reportError: () => {}
  });
  return { endpoint, project, lead, worker, posted, portWith, queued, messagesTo, waveDeps, legacyMustNotRun, assignDeps };
}

test("a wave goes through the route: cards written and one message stored for the lead in one dispatch", async () => {
  const s = await atomicScenario();
  const items = await s.queued(2);
  const out = await dispatchWave(items, { atomic: s.waveDeps(s.portWith()), legacy: s.legacyMustNotRun, trace: () => {} });
  expect(out.result).toMatchObject({ sent: true, delivery: "sent", count: 2 });
  expect(out.dispatched.map((i) => i.id)).toEqual(items.map((i) => i.id));
  const after = await listRoadmap(s.endpoint, s.project, {});
  expect(after.map((i) => [i.status, i.queue])).toEqual([["planned", null], ["planned", null]]);
  expect(s.messagesTo(s.lead.instance_token)).toHaveLength(1);
  expect(s.messagesTo(s.worker.instance_token)).toHaveLength(0);
});

test("a card closed between the read and the execute is never announced and nothing moves", async () => {
  const s = await atomicScenario();
  const items = await s.queued(2);
  await upsertRoadmap(s.endpoint, s.project, { id: items[1]!.id, status: "done", queue: null });
  const out = await dispatchWave(items, { atomic: s.waveDeps(s.portWith()), legacy: s.legacyMustNotRun, trace: () => {} });
  expect(out.result).toMatchObject({ sent: false, delivery: "not-sent", reason: "ineligible" });
  expect(out.result.notSent?.map((m) => m.id)).toEqual([items[1]!.id]);
  expect(out.dispatched).toEqual([]);
  expect(s.messagesTo(s.lead.instance_token)).toHaveLength(0);
  const first = (await listRoadmap(s.endpoint, s.project, {})).find((i) => i.id === items[0]!.id)!;
  expect([first.status, first.queue]).toEqual(["planned", 1]);
});

test("a card edited between the read and the execute: one re-read, a new operation id, then the wave is sent", async () => {
  const s = await atomicScenario();
  const items = await s.queued(2);
  await upsertRoadmap(s.endpoint, s.project, { id: items[0]!.id, title: "renamed meanwhile" });
  const out = await dispatchWave(items, { atomic: s.waveDeps(s.portWith()), legacy: s.legacyMustNotRun, trace: () => {} });
  expect(out.result).toMatchObject({ sent: true, delivery: "sent", count: 2 });
  expect(s.posted.map((p) => p.action)).toEqual(["execute", "execute"]);
  expect(s.posted[1]!.operationId).not.toBe(s.posted[0]!.operationId);
  expect(s.messagesTo(s.lead.instance_token)).toHaveLength(1);
});

test("a lost execute answer is settled by resolve under the same operation id and yields ONE message", async () => {
  const s = await atomicScenario();
  const items = await s.queued(2);
  const port = s.portWith(async (real, action, intent, n) => {
    const answer = await real(action, intent);
    return n === 1 ? { delivery: "unknown", operation_id: intent.operation_id, reason: "transport" } : answer;
  });
  const out = await dispatchWave(items, { atomic: s.waveDeps(port), legacy: s.legacyMustNotRun, trace: () => {} });
  expect(s.posted.map((p) => p.action)).toEqual(["execute", "resolve"]);
  expect(s.posted[1]!.operationId).toBe(s.posted[0]!.operationId);
  expect(out.result).toMatchObject({ sent: true, delivery: "sent", count: 2 });
  expect(out.dispatched).toHaveLength(2);
  expect(s.messagesTo(s.lead.instance_token)).toHaveLength(1);
});

test("a delivery that stays unknown is not resent: no second message, the operation is kept, a later resolve settles it", async () => {
  const s = await atomicScenario();
  const items = await s.queued(1);
  const lostAlways = s.portWith(async (real, action, intent, n) => {
    if (n === 1) await real(action, intent);
    return { delivery: "unknown", operation_id: intent.operation_id, reason: "transport" };
  });
  const out = await dispatchWave(items, { atomic: s.waveDeps(lostAlways), legacy: s.legacyMustNotRun, trace: () => {} });
  expect(out.result).toMatchObject({ sent: false, delivery: "unknown", reason: "unconfirmed" });
  expect(out.dispatched).toEqual([]);
  expect(s.messagesTo(s.lead.instance_token)).toHaveLength(1);
  const settled = await settleUnconfirmed(out.pending!, s.portWith(), false);
  expect(settled).toMatchObject({ state: "sent", members: [{ id: items[0]!.id }] });
  expect(s.messagesTo(s.lead.instance_token)).toHaveLength(1);
});

test("an assignment goes through the route: the chosen peer, not the lead, hears it and the card moves to in_progress", async () => {
  const s = await atomicScenario();
  const [item] = await s.queued(1);
  const result = await runAssign(item!.id, s.worker.peer_id, s.assignDeps(s.portWith()));
  expect(result).toEqual({ sent: true, delivery: "sent" });
  const after = (await listRoadmap(s.endpoint, s.project, {})).find((i) => i.id === item!.id)!;
  expect([after.status, after.queue]).toEqual(["in_progress", null]);
  expect(s.messagesTo(s.worker.instance_token)).toHaveLength(1);
  expect(s.messagesTo(s.lead.instance_token)).toHaveLength(0);
});

test("an assignment of a card closed since the read announces nothing", async () => {
  const s = await atomicScenario();
  const [item] = await s.queued(1);
  const deps = s.assignDeps(s.portWith());
  const read = deps.read;
  let first = true;
  deps.read = async (id) => {
    const seen = await read(id);
    if (first) {
      first = false;
      await upsertRoadmap(s.endpoint, s.project, { id, status: "done", queue: null });
    }
    return seen;
  };
  expect(await runAssign(item!.id, s.worker.peer_id, deps)).toEqual({ sent: false, delivery: "not-sent", reason: "ineligible" });
  expect(s.messagesTo(s.worker.instance_token)).toHaveLength(0);
});

test("the broker capability is read from /health: served, absent on an old broker, and an unreachable broker rejects", async () => {
  const served = await fetchAtomicDispatchCapability({ url: broker.url, token: null });
  expect(served).toMatchObject({ version: 1, max_members: expect.any(Number) });
  const old = Bun.serve({ port: 0, fetch: () => Response.json({ status: "ok" }) });
  try {
    expect(await fetchAtomicDispatchCapability({ url: `http://127.0.0.1:${old.port}`, token: null })).toBeNull();
  } finally {
    old.stop(true);
  }
  const closed = Bun.serve({ port: 0, fetch: () => new Response("x") });
  const closedUrl = `http://127.0.0.1:${closed.port}`;
  closed.stop(true);
  await expect(fetchAtomicDispatchCapability({ url: closedUrl, token: null })).rejects.toThrow();
});

const POST_OP = "1000:00000000-0000-4000-8000-000000000001";
const POST_INTENT: AtomicDispatchIntent = {
  broker_id: "11111111-aaaa-bbbb-cccc-222222222222",
  operation_id: POST_OP,
  project_key: "github.com/vocsap/post-atomic",
  group_id: "group-1",
  mode: "wave",
  target_kind: "lead",
  to_peer_id: "lead-1",
  members: [{ id: "aaaaaaaa-0000-0000-0000-00000000000a", expected_content_rev: 1, expected_dispatch_state_tag: "a".repeat(64) }]
};

async function postAgainst(
  respond: () => Response,
  action: "execute" | "resolve" = "execute"
): Promise<{ answer: unknown; sent: Record<string, unknown> | null }> {
  let sent: Record<string, unknown> | null = null;
  const stub = Bun.serve({
    port: 0,
    fetch: async (req) => {
      sent = (await req.json()) as Record<string, unknown>;
      return respond();
    }
  });
  try {
    const answer = await postAtomicDispatch({ url: `http://127.0.0.1:${stub.port}`, token: null }, { action, intent: POST_INTENT, groupSecretHash: "h".repeat(8) }).catch(
      (e: Error) => e
    );
    return { answer, sent };
  } finally {
    stub.stop(true);
  }
}

const json = (status: number, body: unknown): Response => Response.json(body, { status });
const sentCards = () => POST_INTENT.members.map((m) => ({ id: m.id, title: "A", kind: "feature" }));
const unknownAnswer = (reason: string) => ({ delivery: "unknown", operation_id: POST_OP, reason });

test("postAtomicDispatch signs the request as the operator with the intent and the group hash", async () => {
  const { sent } = await postAgainst(() => json(200, { delivery: "sent", operation_id: POST_OP, message_id: 3, cards: [] }), "resolve");
  expect(sent).toMatchObject({ by: "deck", action: "resolve", group_secret_hash: "hhhhhhhh", intent: { operation_id: POST_OP } });
  expect(typeof (sent as { auth?: unknown }).auth).toBe("object");
});

test("postAtomicDispatch returns the broker's recorded outcome, sent or not-sent", async () => {
  const sentBody = { delivery: "sent", operation_id: POST_OP, message_id: 3, cards: [{ id: POST_INTENT.members[0]!.id, title: "A", kind: "feature" }] };
  expect((await postAgainst(() => json(200, sentBody))).answer).toEqual(sentBody);
  const refused = { delivery: "not-sent", operation_id: POST_OP, reason: "card-changed", card_ids: ["a"] };
  expect((await postAgainst(() => json(409, refused))).answer).toEqual(refused);
});

test.each([
  "card-locked",
  "lot_execution_held",
  "lot_execution_interrupted",
  "lot_execution_not_started",
  "lot_execution_unproven",
  "lot_execution_grantee",
  "lot_execution_controller",
  "lot_execution_stale",
  "lot_execution_replica",
  "lot_execution_concurrent",
  "lot_frontier_too_wide",
  "lot_executions_full"
])("postAtomicDispatch reads the %s refusal as not sent", async (reason) => {
  const refused = { delivery: "not-sent", operation_id: POST_OP, reason, card_ids: ["a"] };
  expect((await postAgainst(() => json(409, refused))).answer as unknown).toEqual(refused);
});

test.each<[string, () => Response, ReturnType<typeof unknownAnswer>]>([
  ["a broker that is not the one asked", () => json(409, { code: "dispatch-broker-mismatch", error: "x" }), unknownAnswer("broker-mismatch")],
  ["an operation past its deadline", () => json(409, { code: "dispatch-operation-expired", error: "x" }), unknownAnswer("expired")],
  ["a resolve whose result was purged", () => json(200, unknownAnswer("expired")), unknownAnswer("expired")],
  ["a broker error with a body", () => json(500, { error: "boom" }), unknownAnswer("transport")],
  ["a broker error with no JSON", () => new Response("<html>bad gateway</html>", { status: 502 }), unknownAnswer("transport")],
  ["a success with no JSON", () => new Response("ok", { status: 200 }), unknownAnswer("invalid-response")],
  ["an outcome for another operation", () => json(200, { delivery: "sent", operation_id: "9999:other", message_id: 1, cards: [] }), unknownAnswer("invalid-response")],
  ["a sent outcome with a card missing", () => json(200, { delivery: "sent", operation_id: POST_OP, message_id: 1, cards: [] }), unknownAnswer("invalid-response")],
  [
    "a sent outcome with a card too many",
    () => json(200, { delivery: "sent", operation_id: POST_OP, message_id: 1, cards: [...sentCards(), { id: "eeeeeeee-0000-0000-0000-00000000000e", title: "S", kind: "feature" }] }),
    unknownAnswer("invalid-response")
  ],
  [
    "a sent outcome with a card listed twice",
    () => json(200, { delivery: "sent", operation_id: POST_OP, message_id: 1, cards: [...sentCards(), ...sentCards()] }),
    unknownAnswer("invalid-response")
  ]
])("postAtomicDispatch reads %s as unknown, never as a refusal", async (_name, respond, expected) => {
  expect((await postAgainst(respond)).answer).toEqual(expected);
});

test("postAtomicDispatch reads a lost connection as unknown transport", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.reject(new TypeError("connection refused"))) as unknown as typeof fetch;
  try {
    const answer = await postAtomicDispatch({ url: "http://127.0.0.1:1", token: null }, { action: "execute", intent: POST_INTENT, groupSecretHash: null });
    expect(answer as unknown).toEqual(unknownAnswer("transport"));
  } finally {
    globalThis.fetch = realFetch;
  }
});

const stalled: [string, () => Response | Promise<Response>][] = [
  ["no answer", () => new Promise<Response>(() => {})],
  ["a body that never ends", () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("{")) }), { status: 200 })]
];

test.each(stalled)("a dispatch whose post gets %s ends unknown at the deadline and frees the single flight", async (_name, respond) => {
  const stub = Bun.serve({ port: 0, fetch: respond });
  const endpoint = { url: `http://127.0.0.1:${stub.port}`, token: null };
  const posted: string[] = [];
  const dispatcher = createDispatcher({
    openRun: async () => ({
      port: {
        capability: { version: 1, broker_id: POST_INTENT.broker_id, max_operation_ms: 600_000, max_members: 5, registry_capacity: 5 },
        projectKey: POST_INTENT.project_key,
        groupId: POST_INTENT.group_id,
        runRef: null,
        newOperationId: () => POST_OP,
        post: (action, intent) => {
          posted.push(action);
          return postAtomicDispatch(endpoint, { action, intent, groupSecretHash: null }, 100);
        }
      },
      list: async () => [{ id: "a", title: "A", kind: "feature", status: "planned", queue: 1, content_rev: 1, dispatch_state_tag: "a".repeat(64) } as RoadmapItem],
      state: undefined as never,
      lotName: undefined as never,
      directives: undefined as never,
      legacy: undefined as never
    }),
    target: () => ({ peerId: "lead-1", kind: "lead" }),
    track: () => {},
    journal: () => {},
    warn: () => {},
    trace: () => {},
    traceError: () => {},
    reportError: () => {}
  });
  try {
    const result = await reachedWithin(dispatcher.dispatch(false), "the bounded dispatch");
    expect(result).toMatchObject({ sent: false, delivery: "unknown", reason: "unconfirmed" });
    expect(posted).toEqual(["execute", "resolve"]);
    expect(dispatcher.inFlight()).toBe(false);
  } finally {
    stub.stop(true);
  }
});

test.each<[string, () => Response, number, string]>([
  ["a same-id different-intent mismatch", () => json(409, { code: "dispatch-operation-mismatch", error: "other intent" }), 409, "other intent"],
  ["an invalid request", () => json(400, { code: "dispatch-invalid-request", error: "bad intent" }), 400, "bad intent"],
  ["a full registry", () => json(503, { code: "dispatch-capacity-exceeded", error: "registry full" }), 503, "registry full"],
  ["an unsigned write", () => json(401, { error: "sign the write" }), 401, "sign the write"],
  ["a refusal with no JSON", () => new Response("denied", { status: 403 }), 403, "roadmap request failed: 403"]
])("postAtomicDispatch throws on %s, since nothing was executed", async (_name, respond, status, message) => {
  const { answer } = await postAgainst(respond);
  expect(answer).toBeInstanceOf(RoadmapRequestError);
  expect([(answer as RoadmapRequestError).status, (answer as Error).message]).toEqual([status, message]);
});

test("the send register of a real wave is read back, and a watcher started afterwards waits on it", async () => {
  const s = await atomicScenario();
  const items = await s.queued(2);
  await dispatchWave(items, { atomic: s.waveDeps(s.portWith()), legacy: s.legacyMustNotRun, trace: () => {} });
  const ids = items.map((i) => i.id).sort();
  const state = await fetchLotExecutionState(s.endpoint, s.project, "default");
  expect([state.lot_id, state.closed_epoch, state.execution, state.queue]).toEqual(["default", 0, null, []]);
  expect(state.open_sends.map((x) => x.card_id).sort()).toEqual(ids);
  expect(state.open_sends.map((x) => [x.mode, x.own, x.epoch, x.target_peer_id])).toEqual(
    ids.map(() => ["wave", true, 0, s.lead.peer_id])
  );

  await upsertRoadmap(s.endpoint, s.project, { title: "the head behind the barrier", status: "planned", queue: 2 });
  let dispatched = 0;
  const errors: unknown[] = [];
  const journal: string[] = [];
  const watcher = createDispatchWatcher(
    deckWatcherDeps({
      endpoint: () => s.endpoint,
      projectKey: () => s.project,
      window: () => null,
      dispatch: async () => {
        dispatched++;
        return { sent: false };
      },
      journal: { add: (_kind, line) => journal.push(line) },
      warn: () => {},
      reportError: (_source, _message, error) => void errors.push(error),
      traceError: () => {}
    })
  );
  await watcher.tick();
  await upsertRoadmap(s.endpoint, s.project, { id: ids[0]!, status: "done" });
  await watcher.tick();
  const afterOne = dispatched;
  await archiveRoadmap(s.endpoint, ids[1]!);
  await watcher.tick();
  expect(errors).toEqual([]);
  expect(journal).toContain(`dispatched item archived: "${items.find((i) => i.id === ids[1])!.title}"`);
  expect([afterOne, dispatched]).toEqual([0, 1]);
  expect((await fetchLotExecutionState(s.endpoint, s.project, "default")).open_sends).toEqual([]);
});

test("a card of a named lot keeps its lot, and its rank is read from the lot state", async () => {
  const endpoint = { url: broker.url, token: null };
  const project = "github.com/vocsap/lot-state";
  const created = await upsertRoadmap(endpoint, project, { title: "named card", status: "planned" });
  const db = openBrokerDb(broker.dbPath);
  try {
    db.run(
      "INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at, color) VALUES (?, 'lot-state', 'State', 'deck', ?, NULL, 0)",
      [project, new Date().toISOString()]
    );
    db.run("UPDATE roadmap_items SET lot_id = 'lot-state', queue = 3 WHERE id = ?", [created.id]);
  } finally {
    db.close();
  }
  const [card] = await listRoadmap(endpoint, project, {});
  expect([card!.lot_id, card!.queue]).toEqual(["lot-state", null]);
  const state = await fetchLotExecutionState(endpoint, project, "lot-state");
  expect(state.queue).toEqual([
    { card_id: created.id, queue: 3, content_rev: card!.content_rev!, dispatch_state_tag: card!.dispatch_state_tag! }
  ]);
});

const REGISTER_SEND = {
  card_id: "aaaaaaaa-0000-0000-0000-00000000000a",
  epoch: 2,
  mode: "wave",
  target_peer_id: "lead-1",
  sent_at: "2026-11-27T10:00:00.000Z",
  claimed_at: null,
  own: true
};
const REGISTER_ANSWER = {
  lot_id: "lot-1",
  closed_epoch: 1,
  execution: {
    epoch: 2,
    state: "interrupted",
    group_id: "group-1",
    controller_peer_id: "lead-1",
    started_at: "2026-11-27T09:00:00.000Z",
    interrupted_at: "2026-11-27T11:00:00.000Z",
    interrupted_reason: "run_ended",
    own: true
  },
  open_sends: [REGISTER_SEND],
  queue: [{ card_id: "bbbbbbbb-0000-0000-0000-00000000000b", queue: 1, content_rev: 4, dispatch_state_tag: "a".repeat(64) }]
};

async function readRegisterFrom(body: unknown, status = 200) {
  let sent: Record<string, unknown> = {};
  const stub = Bun.serve({
    port: 0,
    fetch: async (req) => {
      sent = (await req.json()) as Record<string, unknown>;
      return Response.json(body, { status });
    }
  });
  try {
    const answer = await fetchLotExecutionState({ url: `http://127.0.0.1:${stub.port}`, token: null }, "p", "lot-1").catch(
      (e: Error) => e
    );
    return { answer, sent };
  } finally {
    stub.stop(true);
  }
}

test("fetchLotExecutionState signs the read as the operator and returns a readable answer unchanged", async () => {
  const { answer, sent } = await readRegisterFrom(REGISTER_ANSWER);
  expect(answer as unknown).toEqual(REGISTER_ANSWER);
  expect(sent).toMatchObject({ by: "deck", project_key: "p", lot_id: "lot-1" });
  expect(typeof sent.auth).toBe("object");
});

test("a window read proves the project and the lot alone, under the operator's own signature", async () => {
  const signedByRun: [Record<string, unknown>, string][] = [];
  const signedByOperator: Record<string, unknown>[] = [];
  const proof = { kind: "session" } as never;
  configureRoadmapSigner(() => (payload) => {
    signedByOperator.push({ ...payload });
    return { public_key: "key", auth: {} } as never;
  });
  const bodies: Record<string, unknown>[] = [];
  const stub = Bun.serve({
    port: 0,
    fetch: async (req) => {
      bodies.push((await req.json()) as Record<string, unknown>);
      return Response.json({ ...REGISTER_ANSWER, lot_id: (bodies.at(-1) as { lot_id: string }).lot_id });
    }
  });
  try {
    const source = deckWatcherDeps({
      endpoint: () => ({ url: `http://127.0.0.1:${stub.port}`, token: null }),
      projectKey: () => "p",
      window: (payload, gate) => {
        signedByRun.push([{ ...payload }, gate]);
        return proof;
      },
      dispatch: async () => ({ sent: false }),
      journal: { add: () => {} },
      warn: () => {},
      reportError: () => {},
      traceError: () => {}
    }).openRead();
    const { signal } = new AbortController();
    await source.state("lot-1", signal);
    await source.state("default", signal);
    expect(signedByRun).toEqual([[{ project_key: "p", lot_id: "lot-1" }, INBOX_GATES.lotExecutionState]]);
    expect(signedByOperator.map((p) => p.window_auth)).toEqual([proof, undefined]);
    expect(bodies.map((b) => "window_auth" in b)).toEqual([true, false]);
    expect(bodies.flatMap((b) => ["run_ref", "group_id"].filter((k) => k in b))).toEqual([]);
  } finally {
    stub.stop(true);
    signAs(deckOperator);
  }
});

test("a window with no proof to give reads the lot state without one", async () => {
  let sent: Record<string, unknown> = {};
  const stub = Bun.serve({
    port: 0,
    fetch: async (req) => {
      sent = (await req.json()) as Record<string, unknown>;
      return Response.json(REGISTER_ANSWER);
    }
  });
  try {
    await fetchLotExecutionState({ url: `http://127.0.0.1:${stub.port}`, token: null }, "p", "lot-1", undefined, () => null);
    expect(sent).not.toHaveProperty("window_auth");
  } finally {
    stub.stop(true);
  }
});

test("fetchLotExecutionState keeps the queue revision an order signs", async () => {
  const { answer } = await readRegisterFrom({ ...REGISTER_ANSWER, queue_rev: 0 });
  expect(answer as unknown).toEqual({ ...REGISTER_ANSWER, queue_rev: 0 });
});

const FOREIGN = { execution_ref: "run-b", origin_broker_id: "foreign-broker-01" };
const BRANCHES = {
  concurrent: ["run-a", "run-b"],
  concurrent_total: 2,
  awaiting: ["run-c"],
  awaiting_total: 1,
  foreign: [FOREIGN],
  foreign_total: 1,
  digest: "0f".repeat(32),
  confirmed: false,
  suspended: true
};

test("fetchLotExecutionState keeps the branches a broker with offline lots tells of the lot", async () => {
  const { answer } = await readRegisterFrom({ ...REGISTER_ANSWER, branches: BRANCHES });
  expect(answer as unknown).toEqual({ ...REGISTER_ANSWER, branches: BRANCHES });
  const empty = { concurrent: [], concurrent_total: 0, awaiting: [], awaiting_total: 0, foreign: [], foreign_total: 0 };
  const confirmed = { ...BRANCHES, ...empty, confirmed: true, suspended: false };
  expect(((await readRegisterFrom({ ...REGISTER_ANSWER, branches: confirmed })).answer as { branches: unknown }).branches).toEqual(confirmed);
});

const executions = (count: number): string[] => Array.from({ length: count }, (_, i) => `run-${i}`);
const foreignExecutions = (count: number) => executions(count).map((execution_ref) => ({ ...FOREIGN, execution_ref }));

/** The three lists as a broker serves them for lists of these lengths: cut to the bound beside their totals. */
const servedLists = (concurrent: number, awaiting: number, foreign: number) => ({
  concurrent: executions(Math.min(concurrent, LOT_BRANCH_LIST_MAX)),
  concurrent_total: concurrent,
  awaiting: executions(Math.min(awaiting, LOT_BRANCH_LIST_MAX)),
  awaiting_total: awaiting,
  foreign: foreignExecutions(Math.min(foreign, LOT_BRANCH_LIST_MAX)),
  foreign_total: foreign
});

test.each<[string, number, number, number]>([
  ["exactly the bound", LOT_BRANCH_LIST_MAX, LOT_BRANCH_LIST_MAX, LOT_BRANCH_LIST_MAX],
  ["one concurrent execution past the bound", LOT_BRANCH_LIST_MAX + 1, 1, 1],
  ["one awaiting execution past the bound", 1, LOT_BRANCH_LIST_MAX + 1, 1],
  ["one foreign execution past the bound", 1, 1, LOT_BRANCH_LIST_MAX + 1],
  ["thousands in every list", 5000, 3000, 4000]
])("fetchLotExecutionState reads a lot telling %s, each total as the broker counts it", async (_name, concurrent, awaiting, foreign) => {
  const told = { ...BRANCHES, ...servedLists(concurrent, awaiting, foreign) };
  const { answer } = await readRegisterFrom({ ...REGISTER_ANSWER, branches: told });
  expect((answer as { branches: unknown }).branches).toEqual(told);
});

test.each<[string, Record<string, unknown>]>([
  ["a third list", { abandoned: executions(LOT_BRANCH_LIST_MAX + 1) }],
  ["a count it does not know", { abandoned_total: 40 }]
])("fetchLotExecutionState marks branches holding %s as not wholly read, and still reads the lot's suspension", async (_name, extra) => {
  const { answer } = await readRegisterFrom({ ...REGISTER_ANSWER, branches: { ...BRANCHES, ...extra } });
  expect(answer as unknown).toEqual({ ...REGISTER_ANSWER, branches: { ...BRANCHES, unread_fields: true } });
});

test("fetchLotExecutionState keeps references and origins as long and as short as their grammars allow", async () => {
  const longest = "r".repeat(64);
  const foreign = [
    { execution_ref: longest, origin_broker_id: "b".repeat(64) },
    { execution_ref: "run-b", origin_broker_id: "b".repeat(8) }
  ];
  const told = { ...BRANCHES, concurrent: [longest, "run-b"], foreign, foreign_total: 2 };
  const { answer } = await readRegisterFrom({ ...REGISTER_ANSWER, branches: told });
  expect((answer as { branches: unknown }).branches).toEqual(told);
});

test("fetchLotExecutionState keeps the reference and the declared origin of a foreign execution alone", async () => {
  const told = { ...BRANCHES, foreign: [{ ...FOREIGN, operator_id: "dropped" }] };
  const { answer } = await readRegisterFrom({ ...REGISTER_ANSWER, branches: told });
  expect((answer as { branches: { foreign: unknown } }).branches.foreign).toStrictEqual([FOREIGN]);
});

const DATED_FOREIGN = [
  { execution_ref: "n1-capture-run-dated", origin_broker_id: "broker-origin-1", started_at: "2026-12-04T21:30:00.000Z" },
  { execution_ref: "n1-capture-run-undated", origin_broker_id: "broker-origin-1" }
];

test("fetchLotExecutionState keeps the start date a foreign execution declares, and no key where it declares none", async () => {
  const told = { ...BRANCHES, foreign: DATED_FOREIGN, foreign_total: 2 };
  const { answer } = await readRegisterFrom({ ...REGISTER_ANSWER, branches: told });
  expect((answer as { branches: { foreign: unknown } }).branches.foreign).toStrictEqual(DATED_FOREIGN);
});

test.each<[string, unknown]>([
  ["a word", "yesterday"],
  ["a date without milliseconds", "2026-12-04T21:30:00Z"],
  ["a day its month lacks", "2026-02-30T00:00:00.000Z"],
  ["a null", null],
  ["a number", 1796420000000]
])("fetchLotExecutionState drops a start date made of %s and still reads the lot", async (_name, started_at) => {
  const { answer } = await readRegisterFrom({ ...REGISTER_ANSWER, branches: { ...BRANCHES, foreign: [{ ...FOREIGN, started_at }] } });
  expect(answer as unknown).toEqual({ ...REGISTER_ANSWER, branches: BRANCHES });
  expect((answer as { branches: { foreign: unknown } }).branches.foreign).toStrictEqual([FOREIGN]);
});

test("an unreadable start date is traced once per lot of a project, and again after the dates of that lot read", async () => {
  const told = new Map<string, unknown>();
  const stub = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const { lot_id } = (await req.json()) as { lot_id: string };
      return Response.json({ ...REGISTER_ANSWER, lot_id, branches: { ...BRANCHES, foreign: [{ ...FOREIGN, started_at: told.get(lot_id) }] } });
    }
  });
  const traces = listenToRoadmapTraces();
  const marked = "SECRET-DATE-CANARY";
  const read = async (lot: string, date: unknown, project = "p"): Promise<number> => {
    told.set(lot, date);
    await fetchLotExecutionState({ url: `http://127.0.0.1:${stub.port}`, token: null }, project, lot);
    return traces.length;
  };
  try {
    expect(await read("lot-dated-a", marked)).toBe(1);
    expect(traces[0]).toContain("lot lot-dated-a");
    expect(await read("lot-dated-a", marked)).toBe(1);
    expect(await read("lot-dated-a", marked, "other-project")).toBe(2);
    expect(await read("lot-dated-b", marked)).toBe(3);
    expect(await read("lot-dated-a", "2026-12-04T21:30:00.000Z")).toBe(3);
    expect(await read("lot-dated-a", marked)).toBe(4);
    expect(await read("lot-dated-a", undefined)).toBe(4);
    expect(await read("lot-dated-a", marked)).toBe(5);
    expect(traces.join("\n"), "the broker's text stays out of every trace").not.toContain(marked);
  } finally {
    onDeckError(() => {});
    stub.stop(true);
  }
});

test("fetchLotExecutionState keeps no branches a broker did not tell", async () => {
  const { answer } = await readRegisterFrom(REGISTER_ANSWER);
  expect(answer).not.toHaveProperty("branches");
});

const doneCards = (count: number) => Array.from({ length: count }, (_, i) => ({ card_id: `card-${i}`, status: "done" }));
const GOOD_DONE = { card_id: "card-a", status: "done" };

test("fetchLotExecutionState keeps the cards a replica says are done or archived elsewhere", async () => {
  const told = [{ ...GOOD_DONE, title: "dropped" }, { card_id: "r".repeat(64), status: "archived" }];
  const { answer } = await readRegisterFrom({ ...REGISTER_ANSWER, done_elsewhere: told });
  expect(answer as unknown).toEqual({ ...REGISTER_ANSWER, done_elsewhere: [GOOD_DONE, told[1]] });
});

test("fetchLotExecutionState keeps no list of cards done elsewhere a broker did not tell", async () => {
  const { answer } = await readRegisterFrom(REGISTER_ANSWER);
  expect(answer).not.toHaveProperty("done_elsewhere");
});

test.each([LOT_DONE_ELSEWHERE_MAX, LOT_DONE_ELSEWHERE_MAX + 1])("fetchLotExecutionState keeps at most the bound of %i cards done elsewhere", async (count) => {
  const told = doneCards(count);
  const { answer } = await readRegisterFrom({ ...REGISTER_ANSWER, done_elsewhere: told });
  expect((answer as { done_elsewhere: unknown }).done_elsewhere).toEqual(told.slice(0, LOT_DONE_ELSEWHERE_MAX));
});

test.each<[string, unknown]>([
  ["a null", null],
  ["an object", { 0: GOOD_DONE }],
  ["a text", "card-a"],
  ["an entry that is no object", [GOOD_DONE, null]],
  ["a card id outside the grammar", [GOOD_DONE, { card_id: "card b", status: "done" }]],
  ["a card id of 65 characters", [GOOD_DONE, { card_id: "r".repeat(65), status: "done" }]],
  ["a numeric card id", [GOOD_DONE, { card_id: 7, status: "done" }]],
  ["a card still open upstream", [GOOD_DONE, { card_id: "card-b", status: "in_progress" }]],
  ["an entry with no status", [GOOD_DONE, { card_id: "card-b" }]],
  ["a bad entry past the bound", [...doneCards(LOT_DONE_ELSEWHERE_MAX + 1), { card_id: "x y", status: "done" }]]
])("fetchLotExecutionState drops a done-elsewhere list made of %s and still reads the lot", async (_name, done_elsewhere) => {
  const { answer } = await readRegisterFrom({ ...REGISTER_ANSWER, done_elsewhere });
  expect(answer as unknown).toEqual(REGISTER_ANSWER);
  expect(answer).not.toHaveProperty("done_elsewhere");
});

async function withDoneElsewhereReads(
  run: (read: (lot: string, list: unknown, project?: string) => Promise<number>, traces: string[]) => Promise<void>
): Promise<void> {
  const told = new Map<string, unknown>();
  const stub = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const { lot_id } = (await req.json()) as { lot_id: string };
      return Response.json({ ...REGISTER_ANSWER, lot_id, done_elsewhere: told.get(lot_id) });
    }
  });
  const traces = listenToRoadmapTraces();
  try {
    await run(async (lot, list, project = "p") => {
      told.set(lot, list);
      await fetchLotExecutionState({ url: `http://127.0.0.1:${stub.port}`, token: null }, project, lot);
      return traces.length;
    }, traces);
  } finally {
    onDeckError(() => {});
    stub.stop(true);
  }
}

test("an unreadable list of cards done elsewhere is traced once per lot, and again after that lot read cleanly", async () => {
  await withDoneElsewhereReads(async (read, traces) => {
    expect(await read("lot-told-a", "bad")).toBe(1);
    expect(traces[0]).toContain("lot lot-told-a");
    expect(await read("lot-told-b", [GOOD_DONE])).toBe(1);
    expect(await read("lot-told-a", "bad")).toBe(1);
    expect(await read("lot-told-b", "bad")).toBe(2);
    expect(await read("lot-told-a", [GOOD_DONE])).toBe(2);
    expect(await read("lot-told-a", "bad")).toBe(3);
    expect(await read("lot-told-a", undefined)).toBe(3);
    expect(await read("lot-told-a", "bad")).toBe(4);
    expect(await read("lot-told-a", [])).toBe(4);
    expect(await read("lot-told-a", "bad")).toBe(5);
  });
});

test("the same lot id unreadable in two projects is traced for each, and a clean read of one re-arms that one alone", async () => {
  await withDoneElsewhereReads(async (read) => {
    expect(await read("lot-shared", "bad", "project-one")).toBe(1);
    expect(await read("lot-shared", "bad", "project-two")).toBe(2);
    expect(await read("lot-shared", [], "project-two")).toBe(2);
    expect(await read("lot-shared", "bad", "project-one")).toBe(2);
    expect(await read("lot-shared", "bad", "project-two")).toBe(3);
  });
});

function seedDb(target: TestBroker, sql: string, ...params: (string | number | null)[]): void {
  const db = openBrokerDb(target.dbPath);
  try {
    db.run(sql, params);
  } finally {
    db.close();
  }
}

test("the Deck reads the lot conflicts and the offline lot status a flag-on principal and replica serve", async () => {
  const bearer = "c1-bearer";
  const flags = { CLAUDE_PEERS_BROKER_TOKEN: bearer, CLAUDE_PEERS_LOT_OFFLINE: "1" };
  const project = "github.com/vocsap/lot-conflicts";
  const principal = await startBroker({ ...flags, CLAUDE_PEERS_SERVE_REPLICAS: "1" });
  let replica: TestBroker | undefined;
  try {
    replica = await startBroker({
      ...flags,
      CLAUDE_PEERS_BROKER_URL: "http://127.0.0.1:9",
      CLAUDE_PEERS_OFFLINE_REPLICA: "1",
      CLAUDE_PEERS_SYNC_TICK_MS: "60000"
    });
    const ids = Array.from({ length: 70 }, (_, i) => `conflict-${String(i).padStart(2, "0")}`);
    for (const id of ids) {
      seedDb(
        principal,
        `INSERT INTO roadmap_sync_conflicts (conflict_id, project_key, revision, lot_ids, card_ids, bases, branches, reasons)
         VALUES (?, ?, 1, '["lot-a"]', '["card-a"]', '[]', '[]', '["waves"]')`,
        id,
        project
      );
    }
    for (const [id, state] of [["pulled-open", "open"], ["pulled-settled", "resolved"]] as const) {
      seedDb(
        replica,
        `INSERT INTO roadmap_lot_upstream_conflicts (conflict_id, project_key, revision, lot_ids, card_ids, reasons, state)
         VALUES (?, ?, 3, '["lot-a"]', '[]', '["name"]', ?)`,
        id,
        project,
        state
      );
    }
    seedDb(replica, "INSERT INTO roadmap_lot_sync_state (project_key, lot_id, conflict_id) VALUES (?, 'lot-a', 'pulled-open')", project);
    seedDb(
      replica,
      "INSERT INTO roadmap_queue_outbox (project_key, mutation_id, ops, version, lots, blocked) VALUES (?, 'mutation-held', '[]', 3, '[\"lot-a\"]', 'replay_failed')",
      project
    );
    seedDb(
      replica,
      `INSERT INTO roadmap_lot_pending_resolutions (project_key, conflict_id, resolution_id, digest, decision, refused)
       VALUES (?, 'pulled-open', 'resolution-1', 'd', '{}', 'lot_resolution_stale')`,
      project
    );

    const upstream = { url: principal.url, token: bearer };
    expect((await fetchRoadmapSyncStatus(upstream)).lot_conflicts).toEqual({ open_shape: 70, open_fact: 0, refused: 0 });
    const listed = await fetchLotConflicts(upstream, project, "local");
    expect(listed).toMatchObject({ supported: true, complete: true });
    expect((listed as { conflicts: { conflict_id: string }[] }).conflicts.map((c) => c.conflict_id)).toEqual(ids);

    const local = { url: replica.url, token: bearer };
    expect((await fetchRoadmapSyncStatus(local)).lot_offline).toEqual({
      sharing: "unsupported",
      blocked: [{ project_key: project, mutation_id: "mutation-held", lot_ids: ["lot-a"], code: "replay_failed" }],
      blocked_total: 1,
      conflicts: [{ project_key: project, lot_id: "lot-a", conflict_id: "pulled-open" }],
      conflicts_total: 1,
      resolutions: [
        { project_key: project, conflict_id: "pulled-open", resolution_id: "resolution-1", state: "refused", code: "lot_resolution_stale" }
      ],
      resolutions_total: 1
    });
    expect((await fetchRoadmapSyncStatus(local, undefined, project)).lot_offline).toMatchObject({
      unshared: [{ project_key: project, lot_id: "lot-a", waiting: 0, blocked: 1 }],
      unshared_total: 1
    });
    const pulled = await fetchLotConflicts(local, project, "replica");
    expect(pulled).toMatchObject({ supported: true, complete: true, conflicts: [{ conflict_id: "pulled-open", revision: 3 }] });

    const plain = { url: broker.url, token: null };
    const status = await fetchRoadmapSyncStatus(plain);
    expect([status.lot_conflicts, status.lot_offline]).toEqual([undefined, undefined]);
    await expect(fetchLotConflicts(plain, project, "local")).rejects.toBeInstanceOf(RoadmapRequestError);
  } finally {
    if (replica) await stopBroker(replica);
    await stopBroker(principal);
  }
}, 30_000);

test("a flagged principal and its replica serve a lot conflict the Deck reads, and the decision it signs resolves it there or waits here", async () => {
  const bearer = "c3b-bearer";
  const flags = { CLAUDE_PEERS_BROKER_TOKEN: bearer, CLAUDE_PEERS_LOT_OFFLINE: "1" };
  const project = "github.com/vocsap/lot-conflict-detail";
  const lot = randomUUID();
  const created = "2026-11-01T10:00:00.000Z";
  const trusted = { trustedOperators: [deckOperator.publicKey] };
  const principal = await startBroker({ ...flags, CLAUDE_PEERS_SERVE_REPLICAS: "1" }, trusted);
  let replica: TestBroker | undefined;
  let principalUp = true;
  try {
    seedDb(
      principal,
      "INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, color) VALUES (?, ?, 'Release', 'deck', ?, 2)",
      project,
      lot,
      created
    );
    const snapshot = { name: "Release", color: 2, closed_at: null, created_by: "deck", created_at: created, members: [], waves: [], execution_refs: [] };
    const base = { kind: "known" as const, upstream_rev: 0, snapshot };
    const delta = parseAutonomousDelta([{ lot_id: lot, base, execution_refs: [] }], [{ op: "rename", lot_id: lot, name: "Offline" }], []);
    if (!delta.ok) throw new Error(delta.error);
    const mutation = JSON.parse(canonicalAutonomousDelta(project, delta.delta)) as object;
    seedDb(
      principal,
      `INSERT INTO roadmap_sync_conflicts (conflict_id, project_key, revision, lot_ids, card_ids, bases, branches, reasons)
       VALUES ('conflict-detail', ?, 1, ?, '["card-a"]', ?, ?, '["name"]')`,
      project,
      JSON.stringify([lot]),
      JSON.stringify([{ lot_id: lot, base }]),
      JSON.stringify([{ replica_id: "replica-0001", mutation_id: "mutation-0001", mutation }])
    );
    const send = {
      fact_id: randomUUID(),
      origin_broker_id: "origin-broker-0001",
      project_key: project,
      lot_id: lot,
      execution_ref: randomUUID(),
      kind: "send",
      parents: [],
      payload: { operator_id: "operator-1", operation_id: `${Date.now()}:${randomUUID()}`, card_id: "card-a" }
    };
    const pushed = await fetch(`${principal.url}/roadmap/sync/push`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
      body: JSON.stringify({ replica_id: "replica-facts-0001", facts: [send] })
    });
    expect(pushed.status).toBe(200);

    const upstream = { url: principal.url, token: bearer };
    signAs(deckOperator);
    const traced: unknown[] = [];
    const gestures = (endpoint: typeof upstream, over: Partial<LotResolutionGestureDeps> = {}) =>
      createLotResolutionGestures({
        ...lotResolutionBroker,
        open: () => ({ endpoint, projectKey: project }),
        trace: (message, error) => traced.push([message, String(error)]),
        reportFailure: () => {},
        ...over
      });
    const finished = await upsertRoadmap(upstream, project, { title: "finished offline", kind: "chore" });
    await archiveRoadmap(upstream, finished.id);
    const moved = parseAutonomousDelta(
      [{ lot_id: lot, base, execution_refs: [] }],
      [],
      [{ op: "move_members", ids: [finished.id], from: null, to: lot }]
    );
    if (!moved.ok) throw new Error(moved.error);
    const seedConflict = (id: string, changes: object, cardIds: string[] = []) =>
      seedDb(
        principal,
        `INSERT INTO roadmap_sync_conflicts (conflict_id, project_key, revision, lot_ids, card_ids, bases, branches, reasons)
         VALUES (?, ?, 1, ?, ?, ?, ?, '["name"]')`,
        id,
        project,
        JSON.stringify([lot]),
        JSON.stringify(cardIds),
        JSON.stringify([{ lot_id: lot, base }]),
        JSON.stringify([{ replica_id: "replica-0001", mutation_id: "mutation-0002", mutation: changes }])
      );
    seedConflict("conflict-adopt", JSON.parse(canonicalAutonomousDelta(project, moved.delta)) as object, [finished.id]);
    seedConflict("conflict-direct", mutation);

    const adopted = await gestures(upstream).compose("conflict-adopt", { kind: "adopt", branch: 0 });
    expect(adopted, JSON.stringify(traced)).toMatchObject({ ok: true, writes: [{ lot_id: lot, after: { members: [finished.id] } }] });

    const answers: unknown[] = [];
    const direct = gestures(upstream, {
      send: async (endpoint, decision) => {
        const answer = await lotResolutionBroker.send(endpoint, decision);
        answers.push(answer);
        if (answers.length === 1) throw new TypeError("the answer is lost");
        return answer;
      }
    });
    const kept = await direct.compose("conflict-direct", { kind: "keep" });
    if (!kept.ok) throw new Error(JSON.stringify([kept, traced]));
    const sign = () => direct.resolve(kept.preview);
    expect(await sign(), JSON.stringify(traced)).toEqual({ ok: false, code: "no_answer" });
    expect(await sign(), JSON.stringify(traced)).toEqual({ ok: true, outcome: "resolved", replayed: true });
    expect(answers).toMatchObject([
      { outcome: "resolved", replayed: false },
      { outcome: "resolved", replayed: true }
    ]);

    const here = await fetchLotConflictDetail(upstream, project, "conflict-detail");
    expect(here).toMatchObject({
      kind: "read",
      input: {
        lot_ids: [lot],
        bases: [{ lot_id: lot, base }],
        branches: [{ kind: "mutation", proposal: "replayed", lots: [{ lot_id: lot, proposed: { name: "Offline" } }] }],
        current: [{ lot_id: lot, snapshot: { name: "Release" }, purged: null }]
      },
      effects: { kind: "read", effects: { executions_total: 1, executions: [{ lot_id: lot, sends: [{ card_id: "card-a" }] }] } }
    });
    expect(await fetchLotConflictDetail(upstream, project, "conflict-missing")).toEqual({ kind: "unknown" });

    replica = await startBroker(
      { ...flags, CLAUDE_PEERS_BROKER_URL: principal.url, CLAUDE_PEERS_OFFLINE_REPLICA: "1", CLAUDE_PEERS_SYNC_TICK_MS: "200" },
      trusted
    );
    const local = { url: replica.url, token: bearer };
    const deadline = Date.now() + 15_000;
    let relayed = await fetchLotConflictDetail(local, project, "conflict-detail");
    while (relayed.kind !== "read" && Date.now() < deadline) {
      await Bun.sleep(50);
      relayed = await fetchLotConflictDetail(local, project, "conflict-detail");
    }
    if (relayed.kind !== "read" || here.kind !== "read") throw new Error(`relayed detail: ${relayed.kind}`);
    expect([relayed.input, relayed.effects]).toEqual([here.input, here.effects]);
    expect(relayed.broker_id).not.toBe(here.broker_id);

    const there = gestures(local);
    const proposal = await there.compose("conflict-detail", { kind: "keep" });
    if (!proposal.ok) throw new Error(JSON.stringify([proposal, traced]));
    const pending = await there.resolve(proposal.preview);
    expect(pending, JSON.stringify(traced)).toEqual({ ok: true, outcome: "pending", replayed: false });

    await stopBroker(principal);
    principalUp = false;
    expect(await fetchLotConflictDetail(local, project, "conflict-detail")).toEqual({ kind: "unavailable" });
  } finally {
    if (replica) await stopBroker(replica);
    if (principalUp) await stopBroker(principal);
  }
}, 40_000);

test.each<[string, unknown]>([
  ["a null object", null],
  ["a list", []],
  ["no digest", { ...BRANCHES, digest: undefined }],
  ["a digest of 63 characters", { ...BRANCHES, digest: BRANCHES.digest.slice(1) }],
  ["a digest in capitals", { ...BRANCHES, digest: BRANCHES.digest.toUpperCase() }],
  ["a digest that is not hex", { ...BRANCHES, digest: "g".repeat(64) }],
  ["a textual suspension flag", { ...BRANCHES, suspended: "true" }],
  ["a numeric confirmation flag", { ...BRANCHES, confirmed: 1 }],
  ["no suspension flag", { ...BRANCHES, suspended: undefined }],
  ["no list of concurrent executions", { ...BRANCHES, concurrent: undefined }],
  ["a concurrent execution that is no text", { ...BRANCHES, concurrent: ["run-a", 3] }],
  ["an awaiting execution that is empty", { ...BRANCHES, awaiting: [""] }],
  ["an awaiting list that is a text", { ...BRANCHES, awaiting: "run-c" }],
  ["a concurrent execution holding markup", { ...BRANCHES, concurrent: ["run-a", "<img src=x>"] }],
  ["an awaiting execution of 65 characters", { ...BRANCHES, awaiting: ["r".repeat(65)] }],
  ["an awaiting execution holding a line break", { ...BRANCHES, awaiting: ["run-c\nrun-d"] }],
  ["a malformed execution inside a cut list", { ...BRANCHES, concurrent: [...executions(LOT_BRANCH_LIST_MAX - 1), "run x"], concurrent_total: 40 }],
  ["no total of concurrent executions", { ...BRANCHES, concurrent_total: undefined }],
  ["no total of awaiting executions", { ...BRANCHES, awaiting_total: undefined }],
  ["no total of foreign executions", { ...BRANCHES, foreign_total: undefined }],
  ["a textual total", { ...BRANCHES, concurrent_total: "2" }],
  ["a fractional total past the bound", { ...BRANCHES, ...servedLists(2, 1, 1), foreign: foreignExecutions(LOT_BRANCH_LIST_MAX), foreign_total: 40.5 }],
  ["a total below its list", { ...BRANCHES, concurrent_total: 1 }],
  ["a total above a list under the bound", { ...BRANCHES, concurrent_total: 40 }],
  ["an awaiting total above its list", { ...BRANCHES, awaiting_total: 2 }],
  ["a foreign total above its list", { ...BRANCHES, foreign_total: 2 }],
  ["a list longer than the bound beside its true total", { ...BRANCHES, concurrent: executions(LOT_BRANCH_LIST_MAX + 1), concurrent_total: LOT_BRANCH_LIST_MAX + 1 }],
  ["a list cut shorter than the bound", { ...BRANCHES, concurrent: executions(LOT_BRANCH_LIST_MAX - 1), concurrent_total: 40 }],
  ["no list of foreign executions", { ...BRANCHES, foreign: undefined }],
  ["a foreign execution that is a text", { ...BRANCHES, foreign: ["run-b"] }],
  ["a foreign reference outside the id grammar", { ...BRANCHES, foreign: [{ ...FOREIGN, execution_ref: "run b" }] }],
  ["a foreign execution without its origin", { ...BRANCHES, foreign: [{ execution_ref: "run-b" }] }],
  ["an origin of 7 characters", { ...BRANCHES, foreign: [{ ...FOREIGN, origin_broker_id: "b".repeat(7) }] }],
  ["an origin of 65 characters", { ...BRANCHES, foreign: [{ ...FOREIGN, origin_broker_id: "b".repeat(65) }] }],
  ["an origin holding markup", { ...BRANCHES, foreign: [{ ...FOREIGN, origin_broker_id: "<img src=x>" }] }],
  ["an origin ending in a line feed", { ...BRANCHES, foreign: [{ ...FOREIGN, origin_broker_id: "foreign-broker-01\n" }] }]
])("fetchLotExecutionState rejects an answer with branches made of %s as a whole", async (_name, branches) => {
  const { answer } = await readRegisterFrom({ ...REGISTER_ANSWER, branches });
  expect(answer).toBeInstanceOf(Error);
  expect((answer as Error).message).toContain("is not readable");
});

const sendsWith = (bad: unknown) => ({ ...REGISTER_ANSWER, open_sends: [REGISTER_SEND, bad] });

test.each<[string, unknown]>([
  ["no object", null],
  ["another lot", { ...REGISTER_ANSWER, lot_id: "lot-2" }],
  ["a negative closed epoch", { ...REGISTER_ANSWER, closed_epoch: -1 }],
  ["no list of sends", { ...REGISTER_ANSWER, open_sends: undefined }],
  ["a send without its owner flag", sendsWith({ ...REGISTER_SEND, own: undefined })],
  ["a send with no card", sendsWith({ ...REGISTER_SEND, card_id: "" })],
  ["a send with a textual epoch", sendsWith({ ...REGISTER_SEND, epoch: "2" })],
  ["a null send", sendsWith(null)],
  ["a plural send mode", sendsWith({ ...REGISTER_SEND, mode: "waves" })],
  ["an unknown send mode", sendsWith({ ...REGISTER_SEND, mode: "assignx" })],
  ["no execution field", { ...REGISTER_ANSWER, execution: undefined }],
  ["an unknown execution state", { ...REGISTER_ANSWER, execution: { ...REGISTER_ANSWER.execution, state: "closed" } }],
  ["a textual window flag", { ...REGISTER_ANSWER, execution: { ...REGISTER_ANSWER.execution, held_by_window: "true" } }],
  ["a rank of zero", { ...REGISTER_ANSWER, queue: [{ ...REGISTER_ANSWER.queue[0], queue: 0 }] }],
  ["a textual queue revision", { ...REGISTER_ANSWER, queue_rev: "3" }],
  ["a malformed state tag", { ...REGISTER_ANSWER, queue: [{ ...REGISTER_ANSWER.queue[0], dispatch_state_tag: "x" }] }]
])("fetchLotExecutionState rejects an answer with %s as a whole", async (_name, body) => {
  const { answer } = await readRegisterFrom(body);
  expect(answer).toBeInstanceOf(Error);
  expect((answer as Error).message).toContain("is not readable");
});

test("fetchLotExecutionState throws the broker's refusal", async () => {
  const { answer } = await readRegisterFrom({ error: "unknown lot 'lot-1' in this project" }, 404);
  expect([(answer as RoadmapRequestError).status, (answer as Error).message]).toEqual([404, "unknown lot 'lot-1' in this project"]);
});

test("fetchLotExecutionState reads an assignment send as it reads a wave send", async () => {
  const body = { ...REGISTER_ANSWER, open_sends: [{ ...REGISTER_SEND, mode: "assign" }] };
  expect((await readRegisterFrom(body)).answer as unknown).toEqual(body);
});

test("each broker read the Deck lends the watcher rejects when the broker refuses it", async () => {
  const stub = Bun.serve({ port: 0, fetch: () => Response.json({ error: "refused" }, { status: 500 }) });
  try {
    const source = deckWatcherDeps({
      endpoint: () => ({ url: `http://127.0.0.1:${stub.port}`, token: null }),
      projectKey: () => "p",
      window: () => null,
      dispatch: async () => ({ sent: false }),
      journal: { add: () => {} },
      warn: () => {},
      reportError: () => {},
      traceError: () => {}
    }).openRead();
    const { signal } = new AbortController();
    await expect(source.capability(signal)).rejects.toThrow("500");
    await expect(source.state("default", signal)).rejects.toThrow("refused");
    await expect(source.list(signal)).rejects.toThrow("refused");
    await expect(source.lotName("lot-1", signal)).rejects.toThrow("refused");
  } finally {
    stub.stop(true);
  }
});

test("the read the Deck lends the watcher carries the branches, and rejects a suspension flag that is text", async () => {
  let branches: unknown = BRANCHES;
  const stub = Bun.serve({ port: 0, fetch: () => Response.json({ ...REGISTER_ANSWER, branches }) });
  try {
    const source = deckWatcherDeps({
      endpoint: () => ({ url: `http://127.0.0.1:${stub.port}`, token: null }),
      projectKey: () => "p",
      window: () => null,
      dispatch: async () => ({ sent: false }),
      journal: { add: () => {} },
      warn: () => {},
      reportError: () => {},
      traceError: () => {}
    }).openRead();
    const { signal } = new AbortController();
    expect((await source.state("lot-1", signal)).branches).toEqual(BRANCHES);

    branches = { ...BRANCHES, suspended: "true" };
    await expect(source.state("lot-1", signal)).rejects.toThrow("is not readable");
  } finally {
    stub.stop(true);
  }
});

const BARRIER_ROUTES = ["/health", "/roadmap/lot/execution/state", "/roadmap/list"];
const LOT_CAPABILITY = {
  version: 1,
  broker_id: "11111111-aaaa-bbbb-cccc-222222222222",
  max_operation_ms: 600_000,
  max_members: 50,
  registry_capacity: 2000,
  lots: 1
};

test.each(BARRIER_ROUTES)(
  "a watcher read hung on %s is aborted at the deadline, so no request piles up over the ticks",
  async (hung) => {
    let received = 0;
    let open = 0;
    let onAbort = () => {};
    const stub = Bun.serve({
      port: 0,
      idleTimeout: 30,
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        if (path === hung) {
          received++;
          open++;
          req.signal.addEventListener("abort", () => {
            open--;
            onAbort();
          });
          return new Promise<Response>(() => {});
        }
        if (path === "/health") return Response.json({ atomic_dispatch: LOT_CAPABILITY });
        return Response.json({ lot_id: "default", closed_epoch: 0, execution: null, open_sends: [], queue: [] });
      }
    });
    const errors: string[] = [];
    const watcher = createDispatchWatcher({
      ...deckWatcherDeps({
        endpoint: () => ({ url: `http://127.0.0.1:${stub.port}`, token: null }),
        projectKey: () => "p",
        window: () => null,
        dispatch: async () => ({ sent: false }),
        journal: { add: () => {} },
        warn: () => {},
        reportError: (_source, _message, error) => void errors.push((error as Error).message),
        traceError: () => {}
      }),
      readTimeoutMs: 100
    });
    try {
      for (let tick = 1; tick <= 3; tick++) {
        const aborted = new Promise<void>((resolve) => (onAbort = resolve));
        await reachedWithin(watcher.tick(), `tick ${tick}`);
        // Under the capability read's own two-second limit, so only the relayed abort can meet it.
        await reachedWithin(aborted, `the abort of request ${tick} as the broker sees it`, 1000);
        expect([received, open]).toEqual([tick, 0]);
      }
      expect(errors).toEqual(["the barrier read did not answer within 100 ms"]);
    } finally {
      stub.stop(true);
    }
  }
);

test("a lot name read that hangs is aborted at the barrier deadline, and the lot is then named by its id", async () => {
  let onAbort = () => {};
  const aborted = new Promise<void>((resolve) => (onAbort = resolve));
  const stub = Bun.serve({
    port: 0,
    idleTimeout: 30,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/roadmap/lot/list") {
        req.signal.addEventListener("abort", () => onAbort());
        return new Promise<Response>(() => {});
      }
      if (path === "/health") return Response.json({ atomic_dispatch: LOT_CAPABILITY });
      if (path === "/roadmap/list") return Response.json({ items: [{ id: REGISTER_SEND.card_id, project_key: "p", title: "sent card", status: "planned" }] });
      const { lot_id: lotId } = (await req.json()) as { lot_id: string };
      return Response.json({ lot_id: lotId, closed_epoch: 0, execution: null, open_sends: lotId === "lot-1" ? [REGISTER_SEND] : [], queue: [] });
    }
  });
  const journal: string[] = [];
  const watcher = createDispatchWatcher({
    ...deckWatcherDeps({
      endpoint: () => ({ url: `http://127.0.0.1:${stub.port}`, token: null }),
      projectKey: () => "p",
      window: () => null,
      dispatch: async () => ({ sent: false }),
      journal: { add: (_kind, line) => journal.push(line) },
      warn: () => {},
      reportError: () => {},
      traceError: () => {}
    }),
    readTimeoutMs: 100
  });
  try {
    watcher.track("lot-1", [{ id: REGISTER_SEND.card_id, title: "sent card", kind: "feature" }]);
    await reachedWithin(watcher.tick(), "the tick");
    await reachedWithin(aborted, "the abort of the name read as the broker sees it", 1000);
    expect(journal.filter((l) => l.startsWith('lot "lot-1": wave barrier: waiting on 1'))).toHaveLength(1);
  } finally {
    stub.stop(true);
  }
});

const hungCalls: [string, (endpoint: { url: string; token: null }) => Promise<unknown>][] = [
  ["a list", (endpoint) => listRoadmap(endpoint, "p", {})],
  ["a card write", (endpoint) => upsertRoadmap(endpoint, "p", { title: "t" })]
];
const stallCases = hungCalls.flatMap(([call, run]) => stalled.map(([how, respond]) => [call, how, run, respond] as const));

/** The Deck error listener is process-wide: a timer left by another test file can report into it. */
function listenToRoadmapTraces(): string[] {
  const traces: string[] = [];
  onDeckError((scope, text) => {
    if (scope === "roadmap") traces.push(`${scope} ${text}`);
  });
  return traces;
}

test.each(stallCases)("%s that gets %s ends at the default deadline and is traced", async (_call, _how, run, respond) => {
  const stub = Bun.serve({ port: 0, idleTimeout: 30, fetch: respond });
  const traces = listenToRoadmapTraces();
  setRoadmapRequestTimeout(100);
  try {
    const outcome = await reachedWithin(
      run({ url: `http://127.0.0.1:${stub.port}`, token: null }).then(
        () => "answered",
        (e: Error) => e.name
      ),
      "the bounded roadmap call"
    );
    expect(outcome).toBe("TimeoutError");
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatch(/^roadmap \/roadmap\/(list|upsert): no complete answer within 100 ms/);
  } finally {
    setRoadmapRequestTimeout();
    onDeckError(() => {});
    stub.stop(true);
  }
});

test("a dispatch whose roadmap read hangs ends at the default deadline and frees the single flight", async () => {
  const stub = Bun.serve({ port: 0, idleTimeout: 30, fetch: () => new Promise<Response>(() => {}) });
  setRoadmapRequestTimeout(100);
  const dispatcher = createDispatcher({
    openRun: async () => ({
      port: null,
      list: () => listRoadmap({ url: `http://127.0.0.1:${stub.port}`, token: null }, "p", {}),
      state: undefined as never,
      lotName: undefined as never,
      directives: undefined as never,
      legacy: undefined as never
    }),
    target: () => null,
    track: () => {},
    journal: () => {},
    warn: () => {},
    trace: () => {},
    traceError: () => {},
    reportError: () => {}
  });
  try {
    expect(await reachedWithin(dispatcher.dispatch(false), "the bounded dispatch")).toEqual({ sent: false, reason: "error" });
    expect(dispatcher.inFlight()).toBe(false);
  } finally {
    setRoadmapRequestTimeout();
    stub.stop(true);
  }
});

test("with nothing injected, a roadmap call is given between thirty seconds and two minutes", async () => {
  const timers = spyOn(AbortSignal, "timeout");
  try {
    await listRoadmap({ url: broker.url, token: null }, "github.com/vocsap/default-deadline", {});
    const delays = timers.mock.calls.map((call) => call[0]);
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBeGreaterThanOrEqual(30_000);
    expect(delays[0]).toBeLessThanOrEqual(120_000);
  } finally {
    timers.mockRestore();
  }
});

test("a call that is given its own signal is aborted by it and traces nothing itself", async () => {
  const stub = Bun.serve({ port: 0, idleTimeout: 30, fetch: () => new Promise<Response>(() => {}) });
  const traces = listenToRoadmapTraces();
  const controller = new AbortController();
  const endpoint = { url: `http://127.0.0.1:${stub.port}`, token: null };
  try {
    const calls = [
      listRoadmap(endpoint, "p", {}, controller.signal),
      fetchLotExecutionState(endpoint, "p", "default", controller.signal),
      fetchAtomicDispatchCapability(endpoint, fetch, controller.signal)
    ].map((call) => call.then(() => "answered", (e: Error) => e.message));
    controller.abort(new Error("given up"));
    expect(await reachedWithin(Promise.all(calls), "the aborted calls", 1000)).toEqual(["given up", "given up", "given up"]);
    expect(traces).toEqual([]);
  } finally {
    onDeckError(() => {});
    stub.stop(true);
  }
});

/** The Deck's own ports and routes against a real broker, as the operator whose run the lead is bound to. */
async function deckOnALot() {
  atomicSeq += 1;
  const secret = `lot-deck-${atomicSeq}-${broker.port}`;
  const group = { id: await groupId(secret), hash: await sha256Hex(secret) };
  const project = `github.com/vocsap/lot-deck-${atomicSeq}-${broker.port}`;
  const endpoint = { url: broker.url, token: null };
  const capability = (await fetchAtomicDispatchCapability(endpoint))!;
  const writeDb = (sql: string, ...params: (string | number)[]) => {
    const db = openBrokerDb(broker.dbPath);
    try {
      db.run(sql, params);
    } finally {
      db.close();
    }
  };
  /** A Deck window: its run, and the lead tile bound to it. */
  const openWindow = async (name: string) => {
    const run = await mintRunCredential(broker, group, project);
    const res = await registerAttestedInstance(broker, run, name, `/lot-deck/${name}${atomicSeq}`, { project_key: project });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const lead = res.body;
    const port = () =>
      brokerAtomicPort({
        endpoint,
        capability,
        projectKey: project,
        groupId: group.id,
        groupSecretHash: group.hash,
        run: { runRef: run.run, groupId: group.id }
      });
    const list = () => listRoadmap(endpoint, project, {});
    const state = (lotId: string) => fetchLotExecutionState(endpoint, project, lotId);
    const dispatcher = createDispatcher({
      openRun: async () => ({
        port: port(),
        list,
        state,
        lotName: async (lotId) => (await listRoadmapLots(endpoint, project)).lots.find((l) => l.id === lotId)?.name ?? null,
        directives: undefined as never,
        legacy: undefined as never
      }),
      target: () => ({ peerId: lead.peer_id, kind: "lead" }),
      track: (lotId, members) => watcher.track(lotId, members),
      journal: () => {},
      warn: () => {},
      trace: () => {},
      traceError: () => {},
      reportError: (message, error) => {
        throw new Error(`${message}: ${(error as Error).message}`);
      }
    });
    const assign = createAssigner({
      openRun: async () => ({
        port: port(),
        read: async (id) => (await list()).find((i) => i.id === id) ?? null,
        announce: async () => 0,
        write: async () => {
          throw new Error("legacy write must not run");
        },
        state,
        lotName: async () => null
      }),
      journal: () => {},
      warn: () => {},
      traceError: () => {},
      reportError: () => {},
      trace: () => {}
    });
    const identity = windowSigner({
      run: () => ({ runRef: run.run, groupId: group.id }),
      groupId: () => group.id,
      sign: (payload, gate) => runInboxProof(run, payload, gate)
    });
    const journal: string[] = [];
    const watcher: DispatchWatcher = createDispatchWatcher(
      deckWatcherDeps({
        endpoint: () => endpoint,
        projectKey: () => project,
        window: identity,
        dispatch: (lotId) => dispatcher.dispatch(false, lotId),
        journal: { add: (_kind, line) => journal.push(line) },
        warn: () => {},
        reportError: (_source, message, error) => {
          throw new Error(`${message}: ${(error as Error)?.message}`);
        },
        traceError: (_source, message, error) => void journal.push(`${message}: ${(error as Error).message}`)
      })
    );
    const poll = () =>
      runDispatchRequestPoll({
        list: () => fetchDispatchRequests(project, { endpoint }, identity),
        inFlight: dispatcher.inFlight,
        holds: watcher.holds,
        dispatch: (lotId) => dispatcher.dispatch(false, lotId),
        resolve: (id, outcome) => resolveDispatchRequest(id, outcome, { endpoint }),
        reportError: (message, error) => {
          throw new Error(`${message}: ${(error as Error).message}`);
        }
      });
    return { run, lead, dispatcher, assign, identity, journal, watcher, poll };
  };
  return { group, project, endpoint, state: (lotId: string) => fetchLotExecutionState(endpoint, project, lotId), writeDb, openWindow };
}

test("the Deck starts, continues, assigns, resumes, empties and closes a named lot on a real broker", async () => {
  signAs(FIXTURE_OPERATOR);
  try {
    const s = await deckOnALot();
    const lot = await createNamedLot(broker, s.project, "release", [
      { title: "first" },
      { title: "second" },
      { title: "third" },
      { title: "fourth" }
    ]);
    const [first, second, third, fourth] = lot.ids as [string, string, string, string];
    const rank = (id: string, queue: number) => s.writeDb("UPDATE roadmap_items SET queue = ? WHERE id = ?", queue, id);
    rank(first, 1);
    rank(second, 2);
    const one = await s.openWindow("one");

    expect(await one.dispatcher.dispatch(false, lot.lotId)).toMatchObject({ reason: "lot_execution_not_started" });
    expect((await s.state(lot.lotId)).execution).toBeNull();

    expect(await one.dispatcher.dispatch(true, lot.lotId)).toMatchObject({ sent: true, dispatched: [{ id: first }] });
    expect(await one.dispatcher.dispatch(false, lot.lotId)).toMatchObject({ sent: true, dispatched: [{ id: second }] });
    expect(await one.assign(third, one.lead.peer_id, true)).toEqual({ sent: true, delivery: "sent" });
    const running = await s.state(lot.lotId);
    expect(running.execution).toMatchObject({ epoch: 1, state: "running", controller_peer_id: one.lead.peer_id, own: true });
    expect(running.open_sends.map((x) => [x.card_id, x.epoch, x.mode]).sort()).toEqual(
      [
        [first, 1, "wave"],
        [second, 1, "wave"],
        [third, 1, "assign"]
      ].sort()
    );

    const two = await s.openWindow("two");
    const resume = (expectedEpoch: number) =>
      resumeLotExecution(s.endpoint, {
        projectKey: s.project,
        lotId: lot.lotId,
        expectedEpoch,
        toPeerId: two.lead.peer_id,
        groupId: s.group.id,
        groupSecretHash: s.group.hash,
        runRef: two.run.run
      });
    await expect(resume(1)).rejects.toThrow("is processed by");
    s.writeDb("UPDATE approval_session_tokens SET revoked_at = ? WHERE run_ref = ?", new Date().toISOString(), one.run.run);
    rank(fourth, 3);
    expect(await two.dispatcher.dispatch(true, lot.lotId)).toMatchObject({ reason: "lot_execution_interrupted" });
    expect(await resume(1)).toEqual({ lot_id: lot.lotId, epoch: 2 });

    const target = { projectKey: s.project, lotId: lot.lotId, expectedEpoch: 2 };
    const refused = await closeLotExecution(s.endpoint, target);
    expect(refused.closed).toBe(false);
    expect(refused.closed === false && [...refused.openCardIds].sort()).toEqual([first, second, third].sort());
    expect(await removeLotSend(s.endpoint, { ...target, cardId: first })).toEqual({ lot_id: lot.lotId, card_id: first, settled: 1 });
    const closed = await closeLotExecution(s.endpoint, { ...target, confirmCardIds: [second, third] });
    expect(closed.closed && [...closed.settled].sort()).toEqual([second, third].sort());
    expect((await s.state(lot.lotId)).execution).toBeNull();

    expect(await two.dispatcher.dispatch(true, lot.lotId)).toMatchObject({ sent: true, dispatched: [{ id: fourth }] });
    const reopened = await s.state(lot.lotId);
    expect([reopened.closed_epoch, reopened.execution?.epoch]).toEqual([2, 3]);
  } finally {
    signAs(deckOperator);
  }
});

const gestures: [string, (endpoint: { url: string; token: null }) => Promise<unknown>, Record<string, unknown>][] = [
  [
    "resume",
    (e) => resumeLotExecution(e, { projectKey: "p", lotId: "lot-1", expectedEpoch: 1, toPeerId: "lead", groupId: "g", groupSecretHash: null, runRef: RUN_REF }),
    { lot_id: "lot-1", epoch: 2 }
  ],
  ["close", (e) => closeLotExecution(e, { projectKey: "p", lotId: "lot-1", expectedEpoch: 1 }), { lot_id: "lot-1", settled: [] }],
  [
    "remove-send",
    (e) => removeLotSend(e, { projectKey: "p", lotId: "lot-1", expectedEpoch: 1, cardId: "card-1" }),
    { lot_id: "lot-1", card_id: "card-1", settled: 1 }
  ]
];
const RUN_REF = "99999999-aaaa-4bbb-8ccc-000000000001";

const STUB_HEALTH = {
  atomic_dispatch: { version: 1, broker_id: "broker-under-test", max_operation_ms: 60_000, max_members: 20, registry_capacity: 100 }
};

async function against<T>(respond: () => Response, run: (endpoint: { url: string; token: null }) => Promise<T>) {
  const stub = Bun.serve({
    port: 0,
    fetch: (req) => (new URL(req.url).pathname === "/health" ? Response.json(STUB_HEALTH) : respond())
  });
  try {
    return await run({ url: `http://127.0.0.1:${stub.port}`, token: null }).catch((e: Error) => e);
  } finally {
    stub.stop(true);
  }
}

test.each(gestures)("the lot %s gesture rejects an answer about another lot or with a missing field", async (_name, run, good) => {
  expect(await against(() => Response.json(good), run)).not.toBeInstanceOf(Error);
  for (const key of Object.keys(good)) {
    const answer = await against(() => Response.json({ ...good, [key]: undefined }), run);
    expect([key, (answer as Error).message]).toEqual([key, expect.stringContaining("is not readable")]);
  }
  const other = await against(() => Response.json({ ...good, lot_id: "lot-2" }), run);
  expect((other as Error).message).toContain("is not readable");
});

test.each<[string, Record<string, unknown>]>([
  ["no card list", { error: "open sends" }],
  ["a card list that is not one of ids", { error: "open sends", open_card_ids: ["a", 3] }]
])("a close refused with %s is thrown, not read as a confirmation to ask", async (_name, body) => {
  const answer = await against(
    () => Response.json(body, { status: 409 }),
    (e) => closeLotExecution(e, { projectKey: "p", lotId: "lot-1", expectedEpoch: 1 })
  );
  expect(answer).toBeInstanceOf(RoadmapRequestError);
});

test("the Deck's gestures compose, order, rename and delete a named lot on a real broker, and name each refusal", async () => {
  signAs(FIXTURE_OPERATOR);
  try {
    const s = await deckOnALot();
    const traced: string[] = [];
    const journalled: string[] = [];
    const gestures = createLotGestures({
      open: () => ({ endpoint: s.endpoint, projectKey: s.project, groupId: s.group.id, groupSecretHash: s.group.hash, run: null }),
      lead: () => null,
      dispatch: async () => ({ sent: false }),
      resumed: () => {},
      trace: (message) => traced.push(message),
      reportError: (message) => journalled.push(message)
    });
    const card = async (title: string, over: Record<string, unknown> = {}) =>
      (await upsertRoadmap(s.endpoint, s.project, { title, ...over })).id;
    const [a, b, c] = [await card("a"), await card("b"), await card("c")];
    const directive = await card("d", { kind: "directive", directive: "clear", target_peer_ids: ["x"] });

    const made = await gestures.create("release");
    const twin = await gestures.create("release");
    if (!made.ok || !twin.ok) throw new Error(JSON.stringify([made, twin]));
    expect(made.lot.id).not.toBe(twin.lot.id);
    const lotId = made.lot.id;

    expect(await gestures.move([a, directive], null, lotId)).toEqual({ ok: false, code: "lot_directive" });
    expect(await gestures.move([a, b, c], null, lotId)).toMatchObject({ ok: true, items: [{ id: a }, { id: b }, { id: c }] });
    const before = await gestures.state(lotId);
    if (!before.ok) throw new Error(before.code);
    const rev = before.state.queue_rev!;
    const ordered = await gestures.order(lotId, [[a], [b, c]], rev);
    if (!ordered.ok) throw new Error(ordered.code);
    expect(ordered.items.map((i) => i.queue)).toEqual([1, 2, 2]);
    expect(await gestures.order(lotId, [[a]], rev)).toEqual({ ok: false, code: "lot_queue_stale" });
    expect(await gestures.order(lotId, [[a]], ordered.queueRev)).toEqual({ ok: false, code: "lot_queue_incomplete" });
    expect(await gestures.resume(lotId, 1)).toEqual({ ok: false, code: "lot_execution_unproven" });
    expect(await gestures.closeExecution(lotId, 1, undefined)).toEqual({ ok: false, code: "lot_execution_not_started" });
    expect(await gestures.removeSend(lotId, 1, a)).toMatchObject({ ok: false });

    expect(await gestures.rename(lotId, "next")).toMatchObject({ ok: true, lot: { id: lotId, name: "next" } });
    const removed = await gestures.remove(lotId);
    if (!removed.ok) throw new Error(removed.code);
    expect([...removed.released].sort()).toEqual([a, b, c].sort());
    expect(await gestures.rename(lotId, "late")).toEqual({ ok: false, code: "lot_closed" });

    const listed = await gestures.list();
    if (!listed.ok) throw new Error(listed.code);
    expect(listed.writable).toBe(true);
    // Sorted by id on both sides: two lots created in the same millisecond are listed in random id order.
    expect(listed.lots.map((l) => [l.id, l.name, l.color === null, l.closed_at === null]).sort()).toEqual(
      [
        [lotId, "next", true, false],
        [twin.lot.id, "release", false, true]
      ].sort()
    );
    expect([traced.length, journalled]).toEqual([7, []]);
  } finally {
    signAs(deckOperator);
  }
});

test("the Deck creates, fills and orders a named lot on a replica with offline lots", async () => {
  const bearer = "lot-on-replica-bearer";
  const replica = await startBroker(
    {
      CLAUDE_PEERS_BROKER_TOKEN: bearer,
      CLAUDE_PEERS_BROKER_URL: "http://127.0.0.1:9",
      CLAUDE_PEERS_OFFLINE_REPLICA: "1",
      CLAUDE_PEERS_LOT_OFFLINE: "1",
      CLAUDE_PEERS_SYNC_TICK_MS: "60000"
    },
    { trustedOperators: [deckOperator.publicKey] }
  );
  try {
    const endpoint = { url: replica.url, token: bearer };
    const project = "github.com/vocsap/lot-on-replica";
    const group = { id: await groupId(bearer), hash: await sha256Hex(bearer) };
    const journalled: string[] = [];
    const gestures = createLotGestures({
      open: () => ({ endpoint, projectKey: project, groupId: group.id, groupSecretHash: group.hash, run: null }),
      lead: () => null,
      dispatch: async () => ({ sent: false }),
      resumed: () => {},
      trace: () => {},
      reportError: (message) => journalled.push(message)
    });
    const a = (await upsertRoadmap(endpoint, project, { title: "a" })).id;
    const b = (await upsertRoadmap(endpoint, project, { title: "b" })).id;

    const made = await gestures.create("offline release");
    if (!made.ok) throw new Error(made.code);
    expect(await gestures.move([a, b], null, made.lot.id)).toMatchObject({ ok: true });
    const before = await gestures.state(made.lot.id);
    if (!before.ok) throw new Error(before.code);
    const ordered = await gestures.order(made.lot.id, [[b], [a]], before.state.queue_rev!);
    if (!ordered.ok) throw new Error(ordered.code);
    expect(ordered.items.map((i) => [i.id, i.queue]).sort()).toEqual(
      [
        [a, 2],
        [b, 1]
      ].sort()
    );
    expect(await gestures.list()).toMatchObject({ ok: true, writable: true, lots: [{ id: made.lot.id }] });

    const db = openBrokerDb(replica.dbPath, { readonly: true });
    try {
      expect(db.query("SELECT version FROM roadmap_queue_outbox").all()).toEqual([{ version: 3 }]);
    } finally {
      db.close();
    }
    expect(journalled).toEqual([]);
  } finally {
    await stopBroker(replica);
  }
}, 30_000);

const LOT_ROW = {
  id: "lot-1",
  project_key: "p",
  name: "release",
  created_by: "deck",
  created_at: "2026-11-27T09:00:00.000Z",
  closed_at: null,
  color: 7
};
const listFrom = (body: unknown) =>
  against(() => Response.json(body), (e) => listRoadmapLots(e, "p"));

test("listRoadmapLots reads a broker that says nothing of writing as not writable", async () => {
  expect(await listFrom({ lots: [LOT_ROW] })).toEqual({ lots: [LOT_ROW], writable: false });
  expect(await listFrom({ lots: [LOT_ROW], writable: true })).toEqual({ lots: [LOT_ROW], writable: true });
});

test.each<[string, unknown]>([
  ["a lot of another project", { ...LOT_ROW, project_key: "other" }],
  ["a colour past the palette", { ...LOT_ROW, color: 8 }],
  ["a textual colour", { ...LOT_ROW, color: "1" }],
  ["a lot without an id", { ...LOT_ROW, id: "" }],
  ["a lot without a closing field", { ...LOT_ROW, closed_at: undefined }]
])("listRoadmapLots rejects a list holding %s as a whole", async (_name, bad) => {
  const answer = await listFrom({ lots: [LOT_ROW, bad], writable: true });
  expect((answer as Error).message).toContain("is not readable");
});

const CARD_ROW = { id: "card-1", project_key: "p", title: "t" };
const lotWrites: [string, (endpoint: { url: string; token: null }) => Promise<unknown>, Record<string, unknown>, Record<string, unknown>[]][] = [
  ["create", (e) => createRoadmapLot(e, "p", "release"), { lot: LOT_ROW }, [{ lot: { ...LOT_ROW, project_key: "other" } }, {}]],
  [
    "rename",
    (e) => renameRoadmapLot(e, { projectKey: "p", lotId: "lot-1", name: "release" }),
    { lot: LOT_ROW },
    [{ lot: { ...LOT_ROW, id: "lot-2" } }, { lot: null }]
  ],
  [
    "delete",
    (e) => deleteRoadmapLot(e, { projectKey: "p", lotId: "lot-1" }),
    { lot: LOT_ROW, released: [] },
    [{ lot: LOT_ROW }, { lot: { ...LOT_ROW, id: "lot-2" }, released: [] }, { lot: LOT_ROW, released: [1] }]
  ],
  [
    "order",
    (e) => orderRoadmapLot(e, { projectKey: "p", lotId: "lot-1", waves: [], expectedQueueRev: 0 }),
    { lot_id: "lot-1", queue_rev: 1, items: [CARD_ROW] },
    [
      { lot_id: "lot-2", queue_rev: 1, items: [] },
      { lot_id: "lot-1", items: [] },
      { lot_id: "lot-1", queue_rev: 1, items: [CARD_ROW, { id: "x" }] }
    ]
  ],
  [
    "move",
    (e) => moveRoadmapLot(e, { projectKey: "p", ids: ["card-1"], from: null, to: "lot-1" }),
    { items: [CARD_ROW] },
    [{}, { items: [CARD_ROW, null] }]
  ]
];

test.each(lotWrites)("the lot %s write is operator-signed and rejects an answer it cannot vouch for", async (_name, run, good, bad) => {
  let sent: Record<string, unknown> = {};
  let posted = "";
  const stub = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/health") return Response.json(STUB_HEALTH);
      posted = path;
      sent = (await req.json()) as Record<string, unknown>;
      return Response.json(good);
    }
  });
  try {
    await run({ url: `http://127.0.0.1:${stub.port}`, token: null });
  } finally {
    stub.stop(true);
  }
  expect([sent.by, typeof sent.auth, sent.project_key]).toEqual(["deck", "object", "p"]);
  expect([sent.route, sent.broker_id]).toEqual([posted, STUB_HEALTH.atomic_dispatch.broker_id]);
  for (const body of bad) {
    const answer = await against(() => Response.json(body), run);
    expect([body, (answer as Error).message]).toEqual([body, expect.stringContaining("is not readable")]);
  }
});

test("a named lot's requests and automatic advance wait on its sends, in the window that holds it alone", async () => {
  signAs(FIXTURE_OPERATOR);
  try {
    const s = await deckOnALot();
    const titles = ["first", "second", "third", "fourth"];
    const lot = await createNamedLot(broker, s.project, "release", titles.map((title) => ({ title })));
    const [first, second, third, fourth] = lot.ids as [string, string, string, string];
    lot.ids.forEach((id, i) => s.writeDb("UPDATE roadmap_items SET queue = ? WHERE id = ?", i + 1, id));
    const done = (id: string) => s.writeDb("UPDATE roadmap_items SET status = 'done' WHERE id = ?", id);
    const sent = async () => (await s.state(lot.lotId)).open_sends.map((x) => x.card_id);
    const one = await s.openWindow("one");
    const two = await s.openWindow("two");

    expect(await one.dispatcher.dispatch(true, lot.lotId)).toMatchObject({ sent: true, dispatched: [{ id: first }] });
    const ask = async () => {
      const res = await post<{ request: { id: string } }>(`${broker.url}/dispatch-request/add-lot`, {
        instance_token: one.lead.instance_token,
        lot_id: lot.lotId,
        wait_sec: 0
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.request.id;
    };
    const pending = async (window: typeof one) =>
      (await fetchDispatchRequests(s.project, { endpoint: s.endpoint }, window.identity)).map((r) => [r.id, r.lot_id]);
    const answered = async (id: string) => {
      const asked = { project_key: s.project, include_done: true, lots: true };
      const res = await post<{ requests: { id: string; outcome: { cards: { id: string }[] } | null }[] }>(
        `${broker.url}/dispatch-request/list`,
        { ...asked, auth: runInboxProof(one.run, asked, INBOX_GATES.dispatchRequestList) }
      );
      return res.body.requests.find((r) => r.id === id)?.outcome?.cards.map((c) => c.id);
    };

    const early = await ask();
    expect(await pending(two)).toEqual([]);
    expect(await pending(one)).toEqual([[early, lot.lotId]]);
    await one.poll();
    await one.watcher.tick();
    expect([await sent(), (await pending(one)).length]).toEqual([[first], 1]);
    done(first);
    await one.watcher.tick();
    expect([await sent(), await pending(one), await answered(early)]).toEqual([[second], [], [second]]);

    const later = await ask();
    await one.poll();
    expect(await sent()).toEqual([second]);
    done(second);
    await one.poll();
    expect([await sent(), await pending(one), await answered(later)]).toEqual([[third], [], [third]]);

    two.watcher.track(lot.lotId, [{ id: third, title: "third", kind: "feature" }]);
    await two.watcher.tick();
    done(third);
    await two.watcher.tick();
    expect(await sent()).toEqual([]);
    await one.watcher.tick();
    expect(await sent()).toEqual([fourth]);
    expect(two.journal.filter((l) => l.startsWith(`lot "release" (${lot.lotId.slice(0, 8)}): dispatched item done`))).toHaveLength(1);
  } finally {
    signAs(deckOperator);
  }
});

test("a lot resumed in another window is watched from its register, and advances once the earlier send is settled", async () => {
  signAs(FIXTURE_OPERATOR);
  try {
    const s = await deckOnALot();
    const lot = await createNamedLot(broker, s.project, "release", [{ title: "first" }, { title: "second" }]);
    const [first, second] = lot.ids as [string, string];
    lot.ids.forEach((id, i) => s.writeDb("UPDATE roadmap_items SET queue = ? WHERE id = ?", i + 1, id));
    const sent = async () => (await s.state(lot.lotId)).open_sends.map((x) => x.card_id);
    const one = await s.openWindow("one");
    expect(await one.dispatcher.dispatch(true, lot.lotId)).toMatchObject({ sent: true });
    const two = await s.openWindow("two");
    s.writeDb("UPDATE approval_session_tokens SET revoked_at = ? WHERE run_ref = ?", new Date().toISOString(), one.run.run);
    let watched: Promise<boolean> | undefined;
    const gestures = createLotGestures({
      open: () => ({
        endpoint: s.endpoint,
        projectKey: s.project,
        groupId: s.group.id,
        groupSecretHash: s.group.hash,
        run: { runRef: two.run.run, groupId: s.group.id }
      }),
      lead: () => two.lead.peer_id,
      dispatch: async () => ({ sent: false }),
      resumed: (lotId) => void (watched = two.watcher.holds(lotId)),
      trace: () => {},
      reportError: () => {}
    });
    expect(await gestures.resume(lot.lotId, 1)).toEqual({ ok: true, epoch: 2 });
    expect(await watched).toBe(true);
    await two.watcher.tick();
    expect(await sent()).toEqual([first]);
    s.writeDb("UPDATE roadmap_items SET status = 'done' WHERE id = ?", first);
    await two.watcher.tick();
    expect(await sent()).toEqual([second]);
  } finally {
    signAs(deckOperator);
  }
});
