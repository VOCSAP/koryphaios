// runDirectiveWave marks a card done before executing it, so status alone
// proves nothing; assertions check what the response names as dispatched, and
// an unanswered request comes back pending rather than an empty success.

import { test, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  behindWriter,
  createNamedLot,
  FIXTURE_OPERATOR_ID,
  get,
  grantLotParticipant,
  groupId,
  mintMandate,
  mintRunCredential,
  openBrokerDb,
  operatorInboxProof,
  registerAttestedInstance,
  runInboxProof,
  seedLotExecution,
  sha256Hex,
  startBroker,
  stopBroker,
  post,
  livePid,
  type NamedLot,
  type RunCredential,
  type TestBroker,
} from "./_helper.ts";
import { buildInboxProof, generateCredential, INBOX_GATES } from "../shared/approval.ts";
import type {
  DispatchRefusalReason,
  DispatchRequest,
  DispatchRequestOutcome,
  RegisterResponse,
} from "../shared/types.ts";

let broker: TestBroker;

beforeAll(async () => {
  broker = await startBroker();
});

afterAll(async () => {
  await stopBroker(broker);
});

const PK = "github.com/vocsap/claude-peers-mcp";
const OTHER_PK = "github.com/vocsap/other-repo";

type AddRes = { request: DispatchRequest };
type ListRes = { requests: DispatchRequest[] };

interface Registered {
  peerId: string;
  token: string;
}

let regCounter = 0;

/** Distinct cwd per call so each registration mints its own peer row/token. */
async function register(projectKey: string): Promise<Registered> {
  regCounter++;
  const res = await post<RegisterResponse>(`${broker.url}/register`, {
    pid: livePid(),
    cwd: `/work/dispatch-request-${regCounter}`,
    git_root: null,
    tty: null,
    summary: "",
    host: "test-host",
    client_pid: livePid(),
    project_key: projectKey,
    group_id: "default",
    group_secret_hash: null,
  });
  expect(res.status).toBe(200);
  return { peerId: res.body.peer_id, token: res.body.instance_token };
}

/** Park a request WITHOUT waiting, so the test drives the resolve itself. */
async function park(peer: Registered, fields: Record<string, unknown> = {}): Promise<DispatchRequest> {
  const res = await post<AddRes>(`${broker.url}/dispatch-request/add`, {
    by: peer.peerId,
    instance_token: peer.token,
    wait_sec: 0,
    ...fields,
  });
  expect(res.status).toBe(200);
  return res.body.request;
}

const OUTCOME: DispatchRequestOutcome = {
  cards: [
    {
      id: "2d8649ce-dcc1-4115-92fb-9d8727756439",
      title: "Purge the reviewers",
      kind: "directive",
      matched: ["reviewer-1", "reviewer-2"],
      missing: ["reviewer-3"],
      ambiguous: ["reviewer-3"],
      refused: [{ peerId: "reviewer-4", reason: "refused-modal" }],
      pending: ["reviewer-5"],
    },
  ],
  note: "1 card dispatched",
};

test("add parks a pending request stamped with the PROVEN peer, not the body's claims", async () => {
  const peer = await register(PK);
  const request = await park(peer);
  expect(request.id.length).toBeGreaterThan(10);
  expect(request.project_key).toBe(PK);
  expect(request.from_peer).toBe(peer.peerId);
  expect(request.status).toBe("pending");
  expect(request.created_at).toBeTruthy();
  expect(request.resolved_at).toBeNull();
  // The whole point of the card: never an empty success. A parked request
  // carries NO outcome, and the caller can tell that apart from "ran, hit
  // nothing" (which is `status: done` with an empty cards[]).
  expect(request.outcome).toBeNull();
});

test("add refuses a body with no instance_token (401) and a corrupted one (401)", async () => {
  const noToken = await post(`${broker.url}/dispatch-request/add`, { by: "someone", wait_sec: 0 });
  expect(noToken.status).toBe(401);

  // A real token corrupted by ONE character: proves the guard compares the
  // whole value against a real peers row rather than checking presence/shape.
  const peer = await register(PK);
  const corrupted = `${peer.token.slice(0, -1)}${peer.token.endsWith("a") ? "b" : "a"}`;
  expect(corrupted).not.toBe(peer.token);
  const bad = await post(`${broker.url}/dispatch-request/add`, {
    by: peer.peerId,
    instance_token: corrupted,
    wait_sec: 0,
  });
  expect(bad.status).toBe(401);
});

test("a proven caller's OWN project_key is used, so it cannot park against another project's queue", async () => {
  const attacker = await register(OTHER_PK);
  const res = await post<AddRes>(`${broker.url}/dispatch-request/add`, {
    instance_token: attacker.token,
    by: "victim-peer", // forged author claim
    project_key: PK, // forged project claim
    wait_sec: 0,
  });
  expect(res.status).toBe(200);
  expect(res.body.request.project_key).toBe(OTHER_PK);
  expect(res.body.request.from_peer).toBe(attacker.peerId);

  // And it really landed in the attacker's project, not merely under another
  // from_peer: the victim's list never sees it.
  const victim = await post<ListRes>(`${broker.url}/dispatch-request/list`, { project_key: PK });
  expect(victim.body.requests.some((r) => r.id === res.body.request.id)).toBe(false);
});

test("list is non-destructive, project-scoped, and hides resolved requests by default", async () => {
  const peer = await register(PK);
  const request = await park(peer);

  const first = await post<ListRes>(`${broker.url}/dispatch-request/list`, { project_key: PK });
  expect(first.status).toBe(200);
  expect(first.body.requests.some((r) => r.id === request.id)).toBe(true);
  expect(first.body.requests.every((r) => r.project_key === PK)).toBe(true);

  // Park semantics, not drain: the Deck crashing between two polls loses
  // nothing, so a second identical poll returns the same rows.
  const second = await post<ListRes>(`${broker.url}/dispatch-request/list`, { project_key: PK });
  expect(second.body.requests.map((r) => r.id)).toEqual(first.body.requests.map((r) => r.id));

  await post(`${broker.url}/dispatch-request/resolve`, { id: request.id, outcome: OUTCOME });
  const afterResolve = await post<ListRes>(`${broker.url}/dispatch-request/list`, { project_key: PK });
  expect(afterResolve.body.requests.some((r) => r.id === request.id)).toBe(false);
  const withDone = await post<ListRes>(`${broker.url}/dispatch-request/list`, {
    project_key: PK,
    include_done: true,
  });
  expect(withDone.body.requests.some((r) => r.id === request.id)).toBe(true);
});

test("list rejects a missing project_key", async () => {
  const res = await post(`${broker.url}/dispatch-request/list`, {});
  expect(res.status).toBe(400);
});

test("resolve round-trips the whole outcome, buckets included", async () => {
  const peer = await register(PK);
  const request = await park(peer);

  const res = await post<AddRes>(`${broker.url}/dispatch-request/resolve`, {
    id: request.id,
    outcome: OUTCOME,
  });
  expect(res.status).toBe(200);
  expect(res.body.request.status).toBe("done");
  expect(res.body.request.resolved_at).toBeTruthy();
  const card = res.body.request.outcome?.cards[0];
  expect(card?.id).toBe(OUTCOME.cards[0]!.id);
  expect(card?.title).toBe("Purge the reviewers");
  expect(card?.kind).toBe("directive");
  expect(card?.matched).toEqual(["reviewer-1", "reviewer-2"]);
  expect(card?.missing).toEqual(["reviewer-3"]);
  expect(card?.ambiguous).toEqual(["reviewer-3"]);
  expect(card?.refused).toEqual([{ peerId: "reviewer-4", reason: "refused-modal" }]);
  expect(card?.pending).toEqual(["reviewer-5"]);
  expect(res.body.request.outcome?.note).toBe("1 card dispatched");
});

const UNKNOWN_REASON_LINE = "refusal(s) with a reason this broker does not know";

/** Every broker.log line the unknown-reason report wrote so far. */
function unknownReasonLines(): string[] {
  return readFileSync(join(broker.tmpDir, "logs", "broker.log"), "utf8")
    .split("\n")
    .filter((line) => line.includes(UNKNOWN_REASON_LINE));
}

test("resolve logs once per call the refusals whose reason it does not know, naming only peer and reason", async () => {
  const peer = await register(PK);
  const request = await park(peer);
  const esc = String.fromCharCode(0x1b);
  const before = unknownReasonLines().length;

  const res = await post<AddRes>(`${broker.url}/dispatch-request/resolve`, {
    id: request.id,
    outcome: {
      cards: [
        {
          ...OUTCOME.cards[0]!,
          title: "title that must stay out of the log",
          refused: [
            { peerId: "peer-kept", reason: "refused-modal" },
            { peerId: "peer-x", reason: "made-up-reason" },
            { peerId: "peer-y", reason: `bad${esc}${"z".repeat(500)}` },
            { peerId: "peer-z", reason: 42 },
          ],
        },
      ],
      note: "note that must stay out of the log",
    },
  });

  expect(res.status).toBe(200);
  expect(res.body.request.outcome?.cards[0]?.refused).toEqual([{ peerId: "peer-kept", reason: "refused-modal" }]);
  const lines = unknownReasonLines().slice(before);
  expect(lines).toHaveLength(1);
  const line = lines[0]!;
  expect(line).toContain("dropped 3 refusal(s)");
  expect(line).toContain("peer-x (made-up-reason)");
  expect(line).toContain("peer-z (<number>)");
  expect(line).toContain("peer-y (bad");
  expect(line).not.toContain(esc);
  expect(line).not.toContain("z".repeat(100));
  expect(line).not.toContain("peer-kept");
  expect(line).not.toContain("must stay out of the log");
});

test("resolve keeps every refusal reason the Deck can report, one entry per reason", async () => {
  const unknownLinesBefore = unknownReasonLines().length;
  const reasons: DispatchRefusalReason[] = [
    "refused-modal",
    "screen-unavailable",
    "needs-attention",
    "rate-limited",
    "busy-timeout",
    "no-terminal",
    "error",
  ];
  const peer = await register(PK);
  const request = await park(peer);
  const res = await post<AddRes>(`${broker.url}/dispatch-request/resolve`, {
    id: request.id,
    outcome: {
      cards: [
        {
          ...OUTCOME.cards[0]!,
          refused: reasons.map((reason, i) => ({ peerId: `peer-${i}`, reason })),
        },
      ],
      note: "refusals",
    },
  });
  expect(res.status).toBe(200);
  expect(res.body.request.outcome?.cards[0]?.refused).toEqual(
    reasons.map((reason, i) => ({ peerId: `peer-${i}`, reason }))
  );
  expect(unknownReasonLines()).toHaveLength(unknownLinesBefore);
});

test("resolve is idempotent: a retry returns the stored report, it does not overwrite it", async () => {
  const peer = await register(PK);
  const request = await park(peer);
  const first = await post<AddRes>(`${broker.url}/dispatch-request/resolve`, {
    id: request.id,
    outcome: OUTCOME,
  });
  const second = await post<AddRes>(`${broker.url}/dispatch-request/resolve`, {
    id: request.id,
    outcome: { cards: [], note: "a retry that would have erased the report" },
  });
  expect(second.status).toBe(200);
  expect(second.body.request.resolved_at).toBe(first.body.request.resolved_at);
  expect(second.body.request.outcome?.note).toBe("1 card dispatched");
  expect(second.body.request.outcome?.cards).toHaveLength(1);
});

test("resolve rejects a missing id (400) and an unknown one (404)", async () => {
  expect((await post(`${broker.url}/dispatch-request/resolve`, { outcome: OUTCOME })).status).toBe(400);
  expect(
    (await post(`${broker.url}/dispatch-request/resolve`, { id: "nope", outcome: OUTCOME })).status
  ).toBe(404);
});

test("a hostile outcome is flattened and bounded before it can reach an agent's context", async () => {
  const peer = await register(PK);
  const request = await park(peer);

  // Control bytes built at runtime, never typed as a literal: a literal ESC or
  // NUL in a source file makes git classify the whole file as binary.
  const esc = String.fromCharCode(0x1b);
  const nul = String.fromCharCode(0x00);
  const res = await post<AddRes>(`${broker.url}/dispatch-request/resolve`, {
    id: request.id,
    outcome: {
      note: `${esc}[31mred${nul}\nsecond line`,
      cards: Array.from({ length: 200 }, (_, i) => ({
        id: `card-${i}`,
        title: `${esc}[1mbold`,
        kind: "directive",
        matched: Array.from({ length: 200 }, (_, j) => `peer-${j}`),
        missing: [],
        ambiguous: [],
      })),
    },
  });
  expect(res.status).toBe(200);
  const outcome = res.body.request.outcome!;
  expect(outcome.note).toBe("red second line");
  expect(outcome.note).not.toContain(esc);
  expect(outcome.note).not.toContain(nul);
  expect(outcome.cards).toHaveLength(50);
  expect(outcome.cards[0]!.title).toBe("bold");
  expect(outcome.cards[0]!.matched).toHaveLength(50);
});

test("supplemental outcome fields are bounded and refusal reasons are fail-closed", async () => {
  const peer = await register(PK);
  const request = await park(peer);
  const res = await post<AddRes>(`${broker.url}/dispatch-request/resolve`, {
    id: request.id,
    outcome: {
      note: "n",
      cards: [
        {
          id: "c",
          title: "t",
          kind: "directive",
          matched: [],
          missing: [],
          ambiguous: [],
          refused: Array.from({ length: 200 }, (_, i) => ({
            peerId: `refused-${i}`,
            reason: "busy-timeout",
            extra: `discard-${i}`
          })),
          pending: Array.from({ length: 200 }, (_, i) => `pending-${i}`),
        },
        {
          id: "invalid",
          title: "invalid refusal",
          kind: "directive",
          matched: [],
          missing: [],
          ambiguous: [],
          refused: [{ peerId: "peer", reason: "unknown-reason" }],
          pending: [],
        },
      ],
    },
  });

  expect(res.status).toBe(200);
  const cards = res.body.request.outcome!.cards;
  expect(cards[0]!.refused).toHaveLength(50);
  expect(cards[0]!.refused![0]).toEqual({ peerId: "refused-0", reason: "busy-timeout" });
  expect(cards[0]!.pending).toHaveLength(50);
  expect(cards[1]!.refused).toEqual([]);
});

test("an unknown extra property is dropped, not projected onward", async () => {
  const peer = await register(PK);
  const request = await park(peer);
  const res = await post<AddRes>(`${broker.url}/dispatch-request/resolve`, {
    id: request.id,
    outcome: {
      note: "n",
      injected_top_level: "should not survive",
      cards: [{ id: "c", title: "t", kind: "k", matched: [], missing: [], ambiguous: [], injected: "x" }],
    },
  });
  expect(res.status).toBe(200);
  const outcome = res.body.request.outcome! as unknown as Record<string, unknown>;
  expect(outcome.injected_top_level).toBeUndefined();
  expect((outcome.cards as Record<string, unknown>[])[0]!.injected).toBeUndefined();
});

test("the long poll returns the REAL outcome when the Deck resolves during the wait", async () => {
  const peer = await register(PK);
  // Deliberately NOT awaited: the request must still be in flight when the
  // resolve lands, or this test would prove nothing about the long poll.
  const inFlight = post<AddRes>(`${broker.url}/dispatch-request/add`, {
    by: peer.peerId,
    instance_token: peer.token,
    wait_sec: 20,
  });

  // Discover the parked id the way the Deck does, by polling the list.
  let parked: DispatchRequest | undefined;
  for (let i = 0; i < 40 && !parked; i++) {
    const list = await post<ListRes>(`${broker.url}/dispatch-request/list`, {
      project_key: PK,
    });
    parked = list.body.requests.find((r) => r.from_peer === peer.peerId);
    if (!parked) await Bun.sleep(50);
  }
  expect(parked).toBeDefined();

  const resolvedAt = Date.now();
  await post(`${broker.url}/dispatch-request/resolve`, { id: parked!.id, outcome: OUTCOME });

  const res = await inFlight;
  const wokeAfterMs = Date.now() - resolvedAt;
  expect(res.status).toBe(200);
  expect(res.body.request.id).toBe(parked!.id);
  // The point: the caller gets the report on the SAME call, without polling.
  expect(res.body.request.status).toBe("done");
  expect(res.body.request.outcome?.cards[0]!.matched).toEqual(["reviewer-1", "reviewer-2"]);
  expect(wokeAfterMs).toBeLessThan(5_000);
}, 30_000);

test("a wait nobody answers returns a visibly PENDING request, never an empty success", async () => {
  const peer = await register(PK);
  const started = Date.now();
  const res = await post<AddRes>(`${broker.url}/dispatch-request/add`, {
    by: peer.peerId,
    instance_token: peer.token,
    wait_sec: 1,
  });
  expect(res.status).toBe(200);
  // It really waited, rather than returning instantly and only LOOKING pending.
  expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  expect(res.body.request.status).toBe("pending");
  expect(res.body.request.outcome).toBeNull();
  // And it is still parked afterwards: the Deck can answer it late, and the
  // announcement path the tool promises has something to announce about.
  const list = await post<ListRes>(`${broker.url}/dispatch-request/list`, { project_key: PK });
  expect(list.body.requests.some((r) => r.id === res.body.request.id)).toBe(true);
}, 15_000);

test("two concurrent waits wake independently: one resolve settles ONLY its own request", async () => {
  // Keyed by request id, not by project_key. Two leads triggering on one
  // project is the normal case, and the failure shape this guards against is
  // the repo's recurring one (CLAUDE.md): a registry keyed by too little, so
  // the second waiter silently receives the first one's answer -- or nothing.
  const a = await register(PK);
  const b = await register(PK);
  const inFlightA = post<AddRes>(`${broker.url}/dispatch-request/add`, {
    by: a.peerId,
    instance_token: a.token,
    wait_sec: 20,
  });
  const inFlightB = post<AddRes>(`${broker.url}/dispatch-request/add`, {
    by: b.peerId,
    instance_token: b.token,
    wait_sec: 2,
  });

  let parkedA: DispatchRequest | undefined;
  let parkedB: DispatchRequest | undefined;
  for (let i = 0; i < 40 && !(parkedA && parkedB); i++) {
    const list = await post<ListRes>(`${broker.url}/dispatch-request/list`, { project_key: PK });
    parkedA = list.body.requests.find((r) => r.from_peer === a.peerId);
    parkedB = list.body.requests.find((r) => r.from_peer === b.peerId);
    if (!(parkedA && parkedB)) await Bun.sleep(25);
  }
  expect(parkedA).toBeDefined();
  expect(parkedB).toBeDefined();
  expect(parkedA!.id).not.toBe(parkedB!.id);

  const resolvedAt = Date.now();
  await post(`${broker.url}/dispatch-request/resolve`, {
    id: parkedA!.id,
    outcome: { cards: [], note: "only A" },
  });

  const [resA, resB] = await Promise.all([inFlightA, inFlightB]);
  // Same reason as the latency bound in the test above: A's wait_sec is 20, so
  // without this A would still answer correctly -- from the timeout re-read --
  // under a registry keyed by the wrong thing.
  expect(Date.now() - resolvedAt).toBeLessThan(5_000);
  expect(resA.body.request.id).toBe(parkedA!.id);
  expect(resA.body.request.status).toBe("done");
  expect(resA.body.request.outcome?.note).toBe("only A");
  // B was never resolved: it must time out pending, NOT inherit A's report.
  expect(resB.body.request.id).toBe(parkedB!.id);
  expect(resB.body.request.status).toBe("pending");
  expect(resB.body.request.outcome).toBeNull();
}, 30_000);

// ----- requests naming a lot -----

type Attested = { peer_id: string; instance_token: string };
type Refusal = { error?: string; code?: string; request?: DispatchRequest };

interface Held {
  project: string;
  group: { id: string; hash: string };
  run: RunCredential;
  lead: Attested;
  lot: NamedLot;
}

let lotSeq = 0;

async function attest(run: RunCredential, project: string): Promise<Attested> {
  lotSeq += 1;
  const res = await registerAttestedInstance(broker, run, "lot-host", `/dispatch-request/lot-${lotSeq}`, {
    project_key: project,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

/** A named lot whose running execution an attested lead holds; its own project unless `within` shares one. */
async function heldLot(within?: Pick<Held, "project" | "group">): Promise<Held> {
  lotSeq += 1;
  const project = within?.project ?? `github.com/vocsap/request-lot-${lotSeq}-${broker.port}`;
  const secret = `request-lot-${lotSeq}-${broker.port}`;
  const group = within?.group ?? { id: await groupId(secret), hash: await sha256Hex(secret) };
  const run = await mintRunCredential(broker, group, project);
  const lead = await attest(run, project);
  const created = await createNamedLot(broker, project, "release", [{ title: "queued" }]);
  const lot = { projectKey: project, lotId: created.lotId };
  seedLotExecution(broker, lot, { run, controller: lead });
  return { project, group, run, lead, lot };
}

const ask = (peer: Attested, fields: Record<string, unknown>, route = "/dispatch-request/add-lot") =>
  post<Refusal>(`${broker.url}${route}`, {
    by: peer.peer_id,
    instance_token: peer.instance_token,
    wait_sec: 0,
    ...fields,
  });

async function askFor(held: Held): Promise<DispatchRequest> {
  const res = await ask(held.lead, { lot_id: held.lot.lotId });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.request!;
}

const list = (project: string, fields: Record<string, unknown> = {}) =>
  post<ListRes & Refusal>(`${broker.url}/dispatch-request/list`, { project_key: project, ...fields });

/** A list body asking for lot requests, proven with `run`'s credential. */
function windowOf(held: Pick<Held, "project" | "run">, fields: Record<string, unknown> = {}) {
  const body = { project_key: held.project, lots: true, ...fields };
  return { ...fields, lots: true, auth: runInboxProof(held.run, body, INBOX_GATES.dispatchRequestList) };
}

/** Sorted: two requests parked in one millisecond are listed in id order. */
const sortedIds = (...requests: DispatchRequest[]) => requests.map((r) => r.id).sort();

async function listedIds(project: string, fields: Record<string, unknown> = {}): Promise<string[]> {
  const res = await list(project, fields);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return sortedIds(...res.body.requests);
}

function onDb<T>(work: (db: ReturnType<typeof openBrokerDb>) => T): T {
  const db = openBrokerDb(broker.dbPath);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

const rowsOf = (project: string) =>
  onDb((db) =>
    db
      .query(
        "SELECT lot_id, operator_id, group_id, run_ref, epoch, status, outcome FROM dispatch_requests WHERE project_key = ? ORDER BY created_at, id"
      )
      .all(project)
  );

const endRun = (run: RunCredential) =>
  onDb((db) =>
    db.run("UPDATE approval_session_tokens SET revoked_at = ? WHERE token_id = ?", [new Date().toISOString(), run.tokenId])
  );

test("/health says the broker takes a request naming a lot", async () => {
  const health = await get<{ dispatch_request_lots?: number }>(`${broker.url}/health`);
  expect(health.body.dispatch_request_lots).toBe(1);
});

test("a controller's request is parked for its lot, and its answer names the lot and nothing of the window", async () => {
  const held = await heldLot();

  const request = await askFor(held);

  expect(request.lot_id).toBe(held.lot.lotId);
  expect(Object.keys(request).sort()).toEqual(
    ["created_at", "from_peer", "id", "lot_id", "outcome", "project_key", "resolved_at", "status"]
  );
  expect(rowsOf(held.project)).toEqual([
    {
      lot_id: held.lot.lotId,
      operator_id: FIXTURE_OPERATOR_ID,
      group_id: held.group.id,
      run_ref: held.run.run,
      epoch: 1,
      status: "pending",
      outcome: null,
    },
  ]);
});

test("add takes no lot_id and add-lot takes a named lot alone, so neither parks the other's request", async () => {
  const held = await heldLot();
  const lotId = held.lot.lotId;
  const refused: [string, string, Record<string, unknown>][] = [
    ["add naming the controller's lot", "/dispatch-request/add", { lot_id: lotId }],
    ["add naming the default queue", "/dispatch-request/add", { lot_id: "default" }],
    ["add carrying a null lot", "/dispatch-request/add", { lot_id: null }],
    ["add-lot naming no lot", "/dispatch-request/add-lot", {}],
    ["add-lot naming the default queue", "/dispatch-request/add-lot", { lot_id: "default" }],
  ];
  for (const [name, route, fields] of refused) {
    const res = await ask(held.lead, fields, route);
    expect([name, res.status, res.body.code], res.body.error).toEqual([name, 400, "lot_invalid_request"]);
  }
  expect(rowsOf(held.project)).toEqual([]);

  const unknown = await ask({ peer_id: "nobody", instance_token: "not-a-token" }, { lot_id: lotId });
  expect(unknown.status).toBe(401);

  const plain = await ask(held.lead, {}, "/dispatch-request/add");
  expect([plain.status, plain.body.request?.status, "lot_id" in plain.body.request!]).toEqual([200, "pending", false]);
  expect(rowsOf(held.project).map((r) => (r as { lot_id: string | null }).lot_id)).toEqual([null]);
});

test("a named request is refused to everyone but the controller of a running execution, and parks nothing", async () => {
  const held = await heldLot();
  const worker = await attest(held.run, held.project);
  grantLotParticipant(broker, held.lot, worker.instance_token);
  const otherRun = await mintRunCredential(broker, held.group, held.project);
  const otherLead = await attest(otherRun, held.project);
  const unbound = await register(held.project);
  const elsewhere = await heldLot();
  const idle = await createNamedLot(broker, held.project, "not started", [{ title: "waiting" }]);
  const lotId = held.lot.lotId;

  const refused: [string, Attested, unknown, number, string][] = [
    ["a granted worker", worker, lotId, 409, "lot_execution_held"],
    ["the lead of another run", otherLead, lotId, 409, "lot_execution_held"],
    ["a peer bound to no run", { peer_id: unbound.peerId, instance_token: unbound.token }, lotId, 403, "lot_execution_unproven"],
    ["the controller of another project", elsewhere.lead, lotId, 404, "lot_unknown"],
    ["a lot of another project", held.lead, elsewhere.lot.lotId, 404, "lot_unknown"],
    ["an unknown lot", held.lead, "no-such-lot", 404, "lot_unknown"],
    ["a lot nobody started", held.lead, idle.lotId, 409, "lot_execution_not_started"],
    ["a number", held.lead, 5, 400, "lot_invalid_request"],
    ["an empty id", held.lead, "", 400, "lot_invalid_request"],
    ["a null", held.lead, null, 400, "lot_invalid_request"],
  ];
  for (const [name, peer, lot_id, status, code] of refused) {
    const res = await ask(peer, { lot_id });
    expect([name, res.status, res.body.code], res.body.error).toEqual([name, status, code]);
  }

  onDb((db) => db.run("UPDATE roadmap_lots SET closed_at = ? WHERE id = ?", [new Date().toISOString(), idle.lotId]));
  expect((await ask(held.lead, { lot_id: idle.lotId })).body.code).toBe("lot_closed");
  endRun(held.run);
  expect((await ask(held.lead, { lot_id: lotId })).body.code).toBe("lot_execution_unproven");
  expect(rowsOf(held.project)).toEqual([]);
});

test("an interrupted execution takes no request, its own controller's included", async () => {
  const held = await heldLot();
  onDb((db) =>
    db.run("UPDATE roadmap_lot_executions SET state = 'interrupted' WHERE project_key = ?", [held.project])
  );

  const res = await ask(held.lead, { lot_id: held.lot.lotId });

  expect([res.status, res.body.code], res.body.error).toEqual([409, "lot_execution_interrupted"]);
  expect(rowsOf(held.project)).toEqual([]);
});

test("a named request is listed to the window holding its lot alone, the default queue to everyone", async () => {
  const first = await heldLot();
  // A second window of the same group, on the same project.
  const second = await heldLot(first);
  const plain = await park({ peerId: first.lead.peer_id, token: first.lead.instance_token });
  const [mine, theirs] = [await askFor(first), await askFor(second)];

  expect(await listedIds(first.project), "a caller that reads no lot").toEqual([plain.id]);
  expect(await listedIds(first.project, { lots: false })).toEqual([plain.id]);
  expect(await listedIds(first.project, windowOf(first))).toEqual(sortedIds(plain, mine));
  expect(await listedIds(first.project, windowOf(second))).toEqual(sortedIds(plain, theirs));
  const naming = { group_id: first.group.id, run_ref: first.run.run };
  expect(await listedIds(first.project, windowOf(second, naming))).toEqual(sortedIds(plain, theirs));
  const lots = (await list(first.project, windowOf(first))).body.requests.map((r) => [r.id, r.lot_id]);
  expect(Object.fromEntries(lots)).toEqual({ [plain.id]: undefined, [mine.id]: first.lot.lotId });

  await post(`${broker.url}/dispatch-request/resolve`, { id: mine.id, outcome: OUTCOME });
  expect(await listedIds(first.project, { include_done: true })).toEqual([plain.id]);
  expect(await listedIds(first.project, windowOf(first, { include_done: true }))).toEqual(sortedIds(plain, mine));

  onDb((db) => db.run("UPDATE dispatch_requests SET operator_id = 'another-operator' WHERE id = ?", [theirs.id]));
  expect(await listedIds(first.project, windowOf(second))).toEqual([plain.id]);
  onDb((db) => db.run("UPDATE dispatch_requests SET group_id = 'another-group' WHERE id = ?", [mine.id]));
  expect(await listedIds(first.project, windowOf(first, { include_done: true }))).toEqual([plain.id]);

  const malformed = await list(first.project, { lots: "true" });
  expect([malformed.status, malformed.body.code]).toEqual([400, "lot_invalid_request"]);
});

test("a lot list takes a proof of a live run credential, and nothing the body declares", async () => {
  const held = await heldLot();
  await askFor(held);
  const body = { project_key: held.project, lots: true };
  const signedBy = (privateKey: string, tokenId: string) =>
    buildInboxProof(privateKey, body, INBOX_GATES.dispatchRequestList, {
      kind: "session",
      operator_id: FIXTURE_OPERATOR_ID,
      token_id: tokenId,
    });
  const mandate = await mintMandate(broker, held.run, "lead", "list-caller", { tile: "list-tile", project: held.project });
  const replayed = windowOf(held);
  expect((await list(held.project, replayed)).status, "non-vacuity: the proof is good once").toBe(200);

  const refused: [string, Record<string, unknown>, number][] = [
    ["the holder's identifiers and no proof", { lots: true, group_id: held.group.id, run_ref: held.run.run }, 401],
    ["a replayed proof", replayed, 401],
    ["another key claiming the run's token", { lots: true, auth: signedBy(generateCredential().privateKey, held.run.tokenId) }, 401],
    ["a proof for another door", { lots: true, auth: runInboxProof(held.run, body, INBOX_GATES.lotExecutionState) }, 401],
    ["a proof of another body", { ...windowOf(held), include_done: true }, 401],
    ["the operator key", { lots: true, auth: operatorInboxProof(body, INBOX_GATES.dispatchRequestList) }, 403],
    ["a mandate of the run", { lots: true, auth: signedBy(mandate.cred.privateKey, mandate.tokenId) }, 403],
  ];
  for (const [name, fields, status] of refused) {
    const res = await list(held.project, fields);
    expect([name, res.status, res.body.code], res.body.error).toEqual([name, status, "lot_execution_unproven"]);
    expect(res.body.requests, name).toBeUndefined();
  }

  endRun(held.run);
  const ended = await list(held.project, windowOf(held));
  expect([ended.status, ended.body.code]).toEqual([401, "lot_execution_unproven"]);
});

test("a run proof of one project lists no lot request of another, under the same operator, group and run", async () => {
  const held = await heldLot();
  const request = await askFor(held);
  const elsewhere = `${held.project}-elsewhere`;
  const other = await mintRunCredential(broker, held.group, elsewhere);
  onDb((db) => db.run("UPDATE dispatch_requests SET run_ref = ? WHERE id = ?", [other.run, request.id]));
  expect(await listedIds(elsewhere, windowOf({ project: elsewhere, run: other })), "non-vacuity: good at home").toEqual([]);

  const res = await list(held.project, windowOf({ project: held.project, run: other }));

  expect([res.status, res.body.code, res.body.requests]).toEqual([403, "lot_execution_unproven", undefined]);
});

test("the broker settles a named request whose execution ended, naming why", async () => {
  const ends: [string, (held: Held) => void][] = [
    [
      "lot_execution_not_started",
      (held) => onDb((db) => db.run("UPDATE roadmap_lot_executions SET state = 'closed' WHERE project_key = ?", [held.project])),
    ],
    [
      "lot_execution_stale",
      (held) => onDb((db) => db.run("UPDATE roadmap_lot_executions SET epoch = 2 WHERE project_key = ?", [held.project])),
    ],
    ["lot_execution_interrupted", (held) => void endRun(held.run)],
    [
      "lot_closed",
      (held) =>
        onDb((db) => db.run("UPDATE roadmap_lots SET closed_at = ? WHERE id = ?", [new Date().toISOString(), held.lot.lotId])),
    ],
  ];
  for (const [code, end] of ends) {
    const held = await heldLot();
    const request = await askFor(held);
    expect(await listedIds(held.project, windowOf(held)), "non-vacuity: pending while the execution runs").toEqual([
      request.id,
    ]);
    end(held);

    expect(await listedIds(held.project)).toEqual([]);

    const rows = rowsOf(held.project) as { status: string; outcome: string }[];
    expect([code, rows.map((r) => [r.status, JSON.parse(r.outcome)])]).toEqual([
      code,
      [["done", { cards: [], note: code }]],
    ]);
  }
});

test("a waiting controller hears at once that the broker settled its request", async () => {
  const held = await heldLot();
  const inFlight = ask(held.lead, { lot_id: held.lot.lotId, wait_sec: 20 });
  for (let i = 0; i < 40 && rowsOf(held.project).length === 0; i++) await Bun.sleep(25);
  expect(rowsOf(held.project)).toHaveLength(1);
  endRun(held.run);

  const settledAt = Date.now();
  await list(held.project);
  const res = await inFlight;

  expect(Date.now() - settledAt).toBeLessThan(5_000);
  expect([res.body.request?.status, res.body.request?.outcome?.note]).toEqual(["done", "lot_execution_interrupted"]);
}, 30_000);

test("a second pending request for one lot and epoch is the first one, until it is answered", async () => {
  const held = await heldLot();
  const first = await askFor(held);

  expect((await askFor(held)).id).toBe(first.id);
  expect(rowsOf(held.project)).toHaveLength(1);

  const worker = await attest(held.run, held.project);
  grantLotParticipant(broker, held.lot, worker.instance_token);
  const otherLead = await attest(await mintRunCredential(broker, held.group, held.project), held.project);
  for (const peer of [worker, otherLead]) {
    const res = await ask(peer, { lot_id: held.lot.lotId });
    expect([res.status, res.body.code, res.body.request]).toEqual([409, "lot_execution_held", undefined]);
  }
  expect(rowsOf(held.project)).toHaveLength(1);

  await post(`${broker.url}/dispatch-request/resolve`, { id: first.id, outcome: OUTCOME });
  const next = await askFor(held);
  expect(next.id).not.toBe(first.id);

  onDb((db) => db.run("UPDATE roadmap_lot_executions SET epoch = 2 WHERE project_key = ?", [held.project]));
  const resumed = await askFor(held);
  expect(resumed.id).not.toBe(next.id);
});

test("a dispatch request table written before lots keeps its pending request for the default queue, and takes new ones", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-request-upgrade-"));
  const dbPath = join(dir, "peers.db");
  const old = new Database(dbPath);
  old.run(
    "CREATE TABLE dispatch_requests (id TEXT PRIMARY KEY, project_key TEXT NOT NULL, from_peer TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, resolved_at TEXT, outcome TEXT)"
  );
  old.run(
    "INSERT INTO dispatch_requests (id, project_key, from_peer, status, created_at) VALUES ('parked-before', ?, 'lead', 'pending', '2026-01-01T00:00:00.000Z')",
    [PK]
  );
  old.close();
  const upgraded = await startBroker({ CLAUDE_PEERS_DB: dbPath });
  try {
    const kept = await post<ListRes>(`${upgraded.url}/dispatch-request/list`, { project_key: PK });
    expect(kept.body.requests.map((r) => [r.id, r.status, "lot_id" in r])).toEqual([["parked-before", "pending", false]]);
    const db = openBrokerDb(dbPath, { readonly: true });
    try {
      expect(db.query("SELECT lot_id, operator_id, group_id, run_ref, epoch FROM dispatch_requests").get()).toEqual({
        lot_id: null,
        operator_id: null,
        group_id: null,
        run_ref: null,
        epoch: null,
      });
    } finally {
      db.close();
    }

    const peer = await post<RegisterResponse>(`${upgraded.url}/register`, {
      pid: livePid(),
      cwd: "/work/request-upgrade",
      git_root: null,
      tty: null,
      summary: "",
      host: "test-host",
      client_pid: livePid(),
      project_key: PK,
      group_id: "default",
      group_secret_hash: null,
    });

    const res = await post<AddRes>(`${upgraded.url}/dispatch-request/add`, {
      by: peer.body.peer_id,
      instance_token: peer.body.instance_token,
      wait_sec: 0,
    });

    expect([res.status, res.body.request?.status]).toEqual([200, "pending"]);
  } finally {
    await stopBroker(upgraded);
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("a named request waits for another writer of the database instead of failing", async () => {
  const held = await heldLot();
  const { answer, waited } = await behindWriter(broker, () => ask(held.lead, { lot_id: held.lot.lotId }));
  expect({ status: answer.status, error: answer.body.error, waited }).toEqual({ status: 200, error: undefined, waited: true });
});
