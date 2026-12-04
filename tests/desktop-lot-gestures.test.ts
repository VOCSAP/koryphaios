import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createLotGestures, registerLotChannels, type LotGestureContext, type LotGestures } from "../desktop/src/main/lot-gestures.ts";
import {
  LOT_BRANCH_LIST_MAX,
  configureRoadmapSigner,
  confirmLotBranch,
  createRoadmapLot,
  isRedirectRefusal,
  resetRoadmapSigner
} from "../desktop/src/main/roadmap-service.ts";
import type { BrokerEndpoint } from "../desktop/src/main/broker-client.ts";
import { redirectingBroker } from "./_redirecting-broker.ts";
import { initDeckLog, logWarn, onDeckError, reportError } from "../desktop/src/main/log.ts";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DispatchResult } from "../desktop/src/shared/types";

const LOT = {
  id: "lot-1",
  project_key: "project",
  name: "release",
  created_by: "deck",
  created_at: "2026-11-27T09:00:00.000Z",
  closed_at: null,
  color: 0
};

const DIGEST = "ab".repeat(32);
const STATE_ROUTE = "/roadmap/lot/execution/state";
const CONFIRM_ROUTE = "/roadmap/lot/execution/confirm-branch";
const FOREIGN = { execution_ref: "run-b", origin_broker_id: "foreign-broker-01" };
const BRANCHES = {
  concurrent: ["run-a", "run-b"],
  concurrent_total: 2,
  awaiting: [],
  awaiting_total: 0,
  foreign: [FOREIGN],
  foreign_total: 1,
  digest: DIGEST,
  confirmed: false,
  suspended: true
};
const STATE = { lot_id: "lot-1", closed_epoch: 0, execution: null, open_sends: [], queue: [], queue_rev: 2, branches: BRANCHES };

const ANSWERS: Record<string, unknown> = {
  "/roadmap/lot/list": { lots: [LOT], writable: true },
  "/roadmap/lot/execution/state": STATE,
  "/roadmap/lot/create": { lot: LOT },
  "/roadmap/lot/rename": { lot: LOT },
  "/roadmap/lot/close": { lot: LOT, released: ["card-1"] },
  "/roadmap/lot/move": { items: [] },
  "/roadmap/lot/order": { lot_id: "lot-1", queue_rev: 3, items: [] },
  "/roadmap/lot/execution/resume": { lot_id: "lot-1", epoch: 5 },
  "/roadmap/lot/execution/close": { lot_id: "lot-1", settled: ["card-1"] },
  "/roadmap/lot/execution/remove-send": { lot_id: "lot-1", card_id: "card-1", settled: 1 },
  "/roadmap/lot/execution/confirm-branch": { lot_id: "lot-1", digest: DIGEST }
};

const BROKER_ID = "broker-under-test";
const HEALTH = {
  atomic_dispatch: { version: 1, broker_id: BROKER_ID, max_operation_ms: 60_000, max_members: 20, registry_capacity: 100 }
};

let health: unknown = HEALTH;
let requests: { path: string; body: Record<string, unknown> }[] = [];
let signed: Record<string, unknown>[] = [];
let respond: (path: string) => Response = (path) => Response.json(ANSWERS[path]);
let stub: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  configureRoadmapSigner(() => (payload) => {
    signed.push(payload);
    return { public_key: "key", auth: {} };
  });
  stub = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/health") return Response.json(health);
      requests.push({ path, body: (await req.json()) as Record<string, unknown> });
      return respond(path);
    }
  });
});
afterAll(() => {
  stub.stop(true);
  resetRoadmapSigner();
});
beforeEach(() => {
  health = HEALTH;
  requests = [];
  signed = [];
  respond = (path) => Response.json(ANSWERS[path]);
});

const RUN = { runRef: "run-of-this-window", groupId: "group" };

function harness(over: { context?: Partial<LotGestureContext>; lead?: string | null; url?: string } = {}) {
  const traced: { message: string; error: unknown }[] = [];
  const journalled: string[] = [];
  const dispatched: string[] = [];
  const resumed: string[] = [];
  const gestures = createLotGestures({
    open: () => ({
      endpoint: { url: over.url ?? `http://127.0.0.1:${stub.port}`, token: null },
      projectKey: "project",
      groupId: "group",
      groupSecretHash: "secret-hash",
      run: RUN,
      ...over.context
    }),
    lead: () => (over.lead === undefined ? "lead-1" : over.lead),
    dispatch: async (lotId): Promise<DispatchResult> => {
      dispatched.push(lotId);
      return { sent: true, title: lotId };
    },
    resumed: (lotId) => resumed.push(lotId),
    trace: (message, error) => traced.push({ message, error }),
    reportError: (message) => journalled.push(message)
  });
  return { gestures, traced, journalled, dispatched, resumed };
}

/** Each channel with the arguments a renderer sends, the route it must reach and the fields it must carry. */
const CHANNELS: [string, unknown[], string, Record<string, unknown>][] = [
  ["roadmapLot:list", [], "/roadmap/lot/list", { project_key: "project" }],
  ["roadmapLot:state", ["lot-1"], "/roadmap/lot/execution/state", { lot_id: "lot-1" }],
  ["roadmapLot:create", ["  release "], "/roadmap/lot/create", { name: "release" }],
  ["roadmapLot:rename", ["lot-1", "next"], "/roadmap/lot/rename", { lot_id: "lot-1", name: "next" }],
  ["roadmapLot:delete", ["lot-1"], "/roadmap/lot/close", { lot_id: "lot-1" }],
  ["roadmapLot:move", [["card-1"], null, "lot-1"], "/roadmap/lot/move", { ids: ["card-1"], from: null, to: "lot-1" }],
  [
    "roadmapLot:order",
    ["lot-1", [["card-1", "card-2"]], 2],
    "/roadmap/lot/order",
    { lot_id: "lot-1", waves: [["card-1", "card-2"]], expected_queue_rev: 2 }
  ],
  ["roadmapLot:resume", ["lot-1", 4], "/roadmap/lot/execution/resume", { lot_id: "lot-1", expected_epoch: 4 }],
  [
    "roadmapLot:close-execution",
    ["lot-1", 4, ["card-1"]],
    "/roadmap/lot/execution/close",
    { lot_id: "lot-1", expected_epoch: 4, confirm_card_ids: ["card-1"] }
  ],
  [
    "roadmapLot:remove-send",
    ["default", 0, "card-1"],
    "/roadmap/lot/execution/remove-send",
    { lot_id: "default", expected_epoch: 0, card_id: "card-1" }
  ],
  [
    "roadmapLot:confirm-branch",
    ["lot-1", DIGEST],
    "/roadmap/lot/execution/confirm-branch",
    { lot_id: "lot-1", digest: DIGEST, project_key: "project" }
  ]
];

function channels(gestures: LotGestures) {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  registerLotChannels((channel, fn) => handlers.set(channel, fn), gestures);
  return handlers;
}

test.each(CHANNELS)("%s carries the renderer's own arguments to its route", async (channel, args, path, fields) => {
  if (path === "/roadmap/lot/execution/remove-send") {
    respond = () => Response.json({ lot_id: "default", card_id: "card-1", settled: 1 });
  }
  const result = await channels(harness().gestures).get(channel)!(null, ...args);
  expect(result).toMatchObject({ ok: true });
  expect(requests.map((r) => r.path)).toEqual(path === CONFIRM_ROUTE ? [STATE_ROUTE, path] : [path]);
  const body = requests.at(-1)!.body;
  expect(body).toMatchObject(fields);
  const read = path === "/roadmap/lot/list" || path === STATE_ROUTE;
  const binding = read ? [undefined, undefined] : [path, BROKER_ID];
  expect([body.route, body.broker_id]).toEqual(binding);
  if (!read) expect([signed.at(-1)!.route, signed.at(-1)!.broker_id]).toEqual(binding);
});

const WRITES: [string, (g: LotGestures) => Promise<unknown>, string[]][] = [
  ["create", (g) => g.create("release"), []],
  ["rename", (g) => g.rename("lot-1", "next"), []],
  ["delete", (g) => g.remove("lot-1"), []],
  ["move", (g) => g.move(["card-1"], null, "lot-1"), []],
  ["order", (g) => g.order("lot-1", [], 2), []],
  ["resume", (g) => g.resume("lot-1", 4), []],
  ["close-execution", (g) => g.closeExecution("lot-1", 4, undefined), []],
  ["remove-send", (g) => g.removeSend("lot-1", 4, "card-1"), []],
  ["confirm-branch", (g) => g.confirmBranch("lot-1", DIGEST), [STATE_ROUTE]]
];

test.each(WRITES)("a %s to a broker that names no id is neither signed nor sent", async (_name, gesture, reads) => {
  health = {};
  expect(await gesture(harness().gestures)).toEqual({ ok: false, code: "failed" });
  expect(requests.map((r) => r.path)).toEqual(reads);
  expect(signed).toHaveLength(reads.length);
});

test.each<[string, (endpoint: BrokerEndpoint) => Promise<unknown>]>([
  ["write", (endpoint) => createRoadmapLot(endpoint, "project", "release")],
  ["gesture", (endpoint) => confirmLotBranch(endpoint, { projectKey: "project", lotId: "lot-1", digest: DIGEST })]
])("a lot %s whose broker id read is redirected is refused as a redirect, nothing signed", async (_name, run) => {
  const broker = redirectingBroker();
  try {
    const refusal = await run({ url: broker.url, token: null }).then(() => null, (e: unknown) => e);
    expect(isRedirectRefusal(refusal)).toBe(true);
    expect([broker.reached, signed]).toEqual([[], []]);
  } finally {
    broker.stop();
  }
});

test("roadmapLot:dispatch dispatches the lot named, and no other", async () => {
  const h = harness();
  expect(await channels(h.gestures).get("roadmapLot:dispatch")!(null, "lot-7")).toEqual({ sent: true, title: "lot-7" });
  expect(h.dispatched).toEqual(["lot-7"]);
});

test.each([undefined, null, "", "default", 7])("a dispatch of lot %p is refused and traced", async (lotId) => {
  const h = harness();
  expect(await h.gestures.dispatch(lotId)).toEqual({ sent: false, reason: "error" });
  expect([h.dispatched, h.traced.length, h.journalled]).toEqual([[], 1, []]);
});

test("a gesture answers with the broker's data under ok", async () => {
  const { gestures } = harness();
  expect(await gestures.list()).toEqual({ ok: true, lots: [LOT], writable: true });
  expect(await gestures.remove("lot-1")).toEqual({ ok: true, lot: LOT, released: ["card-1"] });
  expect(await gestures.order("lot-1", [], 2)).toEqual({ ok: true, queueRev: 3, items: [] });
  expect(await gestures.resume("lot-1", 4)).toEqual({ ok: true, epoch: 5 });
  expect(await gestures.closeExecution("lot-1", 4, undefined)).toEqual({ ok: true, settled: ["card-1"] });
  expect(requests.at(-1)!.body).not.toHaveProperty("confirm_card_ids");
});

test("a resume takes its project, target, group and run from main, whatever else the renderer passes", async () => {
  const handler = channels(harness().gestures).get("roadmapLot:resume")!;
  await handler(null, "lot-1", 4, { to_peer_id: "intruder", run_ref: "forged", project_key: "other" });
  expect(requests[0]!.body).toMatchObject({
    by: "deck",
    project_key: "project",
    to_peer_id: "lead-1",
    group_id: "group",
    group_secret_hash: "secret-hash",
    run_ref: "run-of-this-window"
  });
});

test("a confirmation signs the digest the renderer read, and takes its project and broker from main", async () => {
  const handler = channels(harness().gestures).get("roadmapLot:confirm-branch")!;
  expect(await handler(null, "lot-1", DIGEST, { project_key: "other", broker_id: "forged", digest: "0".repeat(64) })).toEqual({
    ok: true,
    digest: DIGEST
  });
  expect(requests.map((r) => r.path)).toEqual([STATE_ROUTE, CONFIRM_ROUTE]);
  expect(requests[1]!.body).toMatchObject({ by: "deck", project_key: "project", broker_id: BROKER_ID, lot_id: "lot-1", digest: DIGEST });
});

test("a confirmation names no run, neither on the lot it reads nor on what it signs", async () => {
  await harness().gestures.confirmBranch("lot-1", DIGEST);
  expect(requests.map((r) => r.path)).toEqual([STATE_ROUTE, CONFIRM_ROUTE]);
  expect(requests[0]!.body).not.toHaveProperty("window_auth");
  expect(requests[1]!.body).not.toHaveProperty("run_ref");
});

/** The lot reads these branches; every other route answers as usual. */
const lotReading = (branches: unknown) => (path: string) => Response.json(path === STATE_ROUTE ? { ...STATE, branches } : ANSWERS[path]);

const executions = (count: number): string[] => Array.from({ length: count }, (_, i) => `run-${i}`);

const foreignExecutions = (count: number) => executions(count).map((execution_ref) => ({ ...FOREIGN, execution_ref }));

test.each<[string, Record<string, unknown>, string]>([
  [
    "holds more foreign executions than are listed",
    { foreign: foreignExecutions(LOT_BRANCH_LIST_MAX), foreign_total: LOT_BRANCH_LIST_MAX + 1 },
    "branches_truncated"
  ],
  ["has an execution awaiting its facts", { awaiting: ["run-c"], awaiting_total: 1 }, "branches_awaiting"]
])("a confirmation of a lot that %s is refused and not sent", async (_name, told, code) => {
  respond = lotReading({ ...BRANCHES, ...told });
  const h = harness();
  expect(await h.gestures.confirmBranch("lot-1", DIGEST)).toStrictEqual({ ok: false, code } as never);
  expect(requests.map((r) => r.path)).toEqual([STATE_ROUTE]);
  expect([h.traced.length, h.journalled]).toEqual([1, []]);
});

test.each<[string, Record<string, unknown>]>([
  ["alone", {}],
  ["beside an execution awaiting its facts", { awaiting: ["run-c"], awaiting_total: 1 }],
  ["under a digest that moved", { digest: "cd".repeat(32) }]
])("a confirmation of a quarantined lot %s is refused for the quarantine and not sent", async (_name, told) => {
  respond = lotReading({ ...BRANCHES, ...told, quarantined: true });
  const h = harness();
  expect(await h.gestures.confirmBranch("lot-1", DIGEST)).toStrictEqual({ ok: false, code: "lot_quarantined" });
  expect(requests.map((r) => r.path)).toEqual([STATE_ROUTE]);
});

test("branches saying quarantined other than true make the whole state unreadable", async () => {
  respond = lotReading({ ...BRANCHES, quarantined: false });
  expect(await harness().gestures.state("lot-1")).toEqual({ ok: false, code: "failed" });
});

test("a quarantine reaches the lane with the branches of the state", async () => {
  respond = lotReading({ ...BRANCHES, quarantined: true });
  const read = await harness().gestures.state("lot-1");
  expect(read.ok && [read.state.branches?.quarantined, read.state.branches?.unread_fields]).toEqual([true, undefined]);
});

test.each<[string, (g: LotGestures) => Promise<unknown>]>([
  ["resume", (g) => g.resume("lot-1", 3)],
  ["confirmation", (g) => g.confirmBranch("lot-1", DIGEST)]
])("a %s the broker refuses for a quarantine answers its code", async (_name, gesture) => {
  respond = (path) =>
    /resume|confirm-branch/.test(path) ? Response.json({ error: DETAIL, code: "lot_quarantined" }, { status: 409 }) : Response.json(ANSWERS[path]);
  expect(await gesture(harness().gestures)).toStrictEqual({ ok: false, code: "lot_quarantined" });
});

test("a resume the broker refuses for a lot at its execution limit answers its code", async () => {
  const full = { error: "lot_executions_full: lot lot-1 already holds 200 executions, 200 at most: create a new lot", code: "lot_executions_full", count: 200, limit: 200 };
  respond = (path) => (path.endsWith("/resume") ? Response.json(full, { status: 409 }) : Response.json(ANSWERS[path]));
  expect(await harness().gestures.resume("lot-1", 3)).toStrictEqual({ ok: false, code: "lot_executions_full" });
});

test.each<[string, Record<string, unknown>]>([
  ["a third list longer than the bound", { abandoned: executions(LOT_BRANCH_LIST_MAX + 8) }],
  ["a third list that is empty", { abandoned: [] }],
  ["a count it does not know", { abandoned_total: 40 }]
])("a confirmation of a lot whose branches tell %s is refused and not sent", async (_name, extra) => {
  respond = lotReading({ ...BRANCHES, ...extra });
  const h = harness();
  expect(await h.gestures.confirmBranch("lot-1", DIGEST)).toStrictEqual({ ok: false, code: "branches_unread" });
  expect(requests.map((r) => r.path)).toEqual([STATE_ROUTE]);
  expect([h.traced.length, h.journalled]).toEqual([1, []]);
});

test.each<[string, number]>([
  ["exactly the bound of", LOT_BRANCH_LIST_MAX],
  ["more than the bound of", LOT_BRANCH_LIST_MAX + 1]
])("a confirmation of a lot listing every foreign execution beside %s concurrent ones is sent", async (_name, concurrent) => {
  respond = lotReading({
    ...BRANCHES,
    concurrent: executions(LOT_BRANCH_LIST_MAX),
    concurrent_total: concurrent,
    foreign: foreignExecutions(LOT_BRANCH_LIST_MAX),
    foreign_total: LOT_BRANCH_LIST_MAX
  });
  expect(await harness().gestures.confirmBranch("lot-1", DIGEST)).toEqual({ ok: true, digest: DIGEST });
  expect(requests.map((r) => r.path)).toEqual([STATE_ROUTE, CONFIRM_ROUTE]);
});

test.each<[string, unknown, string]>([
  ["another digest than the one the renderer read", { ...BRANCHES, digest: "cd".repeat(32) }, "lot_execution_stale"],
  ["no branches", undefined, "unsupported"],
  ["an execution outside the id grammar", { ...BRANCHES, concurrent: ["run a", "run-b"] }, "failed"],
  ["a total above a list under the bound", { ...BRANCHES, concurrent_total: 40 }, "failed"]
])("a confirmation of a lot that reads %s is not sent", async (_name, branches, code) => {
  respond = lotReading(branches);
  expect(await harness().gestures.confirmBranch("lot-1", DIGEST)).toStrictEqual({ ok: false, code } as never);
  expect(requests.map((r) => r.path)).toEqual([STATE_ROUTE]);
});

test.each<[string, number, string]>([
  ["a digest that moved since it was read", 409, "lot_execution_stale"],
  ["a broker that is not the one the gesture was signed for", 409, "lot_broker_mismatch"]
])("a confirmation refused for %s answers its code", async (_name, status, code) => {
  respond = (path) => (path === CONFIRM_ROUTE ? Response.json({ error: DETAIL, code }, { status }) : Response.json(ANSWERS[path]));
  expect(await harness().gestures.confirmBranch("lot-1", DIGEST)).toStrictEqual({ ok: false, code } as never);
  expect(requests.map((r) => r.path)).toEqual([STATE_ROUTE, CONFIRM_ROUTE]);
});

test("a confirmation the broker answers with another digest is not taken as done", async () => {
  respond = (path) => Response.json(path === CONFIRM_ROUTE ? { lot_id: "lot-1", digest: "cd".repeat(32) } : ANSWERS[path]);
  expect(await harness().gestures.confirmBranch("lot-1", DIGEST)).toEqual({ ok: false, code: "failed" });
  expect(requests.map((r) => r.path)).toEqual([STATE_ROUTE, CONFIRM_ROUTE]);
});

test.each<[string, Parameters<typeof harness>[0], string]>([
  ["no published run", { context: { run: null } }, "lot_execution_unproven"],
  ["a run published for another group", { context: { run: { ...RUN, groupId: "other" } } }, "lot_execution_unproven"],
  ["no session to hand the lot to", { lead: null }, "no_lead"]
])("a resume with %s sends nothing", async (_name, over, code) => {
  const h = harness(over);
  expect(await h.gestures.resume("lot-1", 4)).toEqual({ ok: false, code } as never);
  expect([requests, h.resumed]).toEqual([[], []]);
});

test("a resume tells the watcher its lot once the broker accepted it, and never when it refused", async () => {
  const h = harness();
  await h.gestures.resume("lot-1", 4);
  expect(h.resumed).toEqual(["lot-1"]);
  respond = () => Response.json({ error: "held", code: "lot_execution_held" }, { status: 409 });
  await h.gestures.resume("lot-2", 4);
  expect(h.resumed).toEqual(["lot-1"]);
});

const DETAIL = "broker detail that stays in main";

test.each<[string, () => Response, Record<string, unknown>]>([
  [
    "a coded refusal",
    () => Response.json({ error: DETAIL, code: "lot_execution_held" }, { status: 409 }),
    { code: "lot_execution_held" }
  ],
  [
    "a refusal naming open sends",
    () => Response.json({ error: DETAIL, code: "lot_open_send", open_card_ids: ["card-1"] }, { status: 409 }),
    { code: "lot_open_send", openCardIds: ["card-1"] }
  ],
  [
    "open sends that are not ids",
    () => Response.json({ error: DETAIL, code: "lot_open_send", open_card_ids: [DETAIL, 3] }, { status: 409 }),
    { code: "lot_open_send" }
  ],
  ["an unknown code", () => Response.json({ error: DETAIL, code: DETAIL }, { status: 409 }), { code: "failed" }],
  ["a code naming an object member", () => Response.json({ error: DETAIL, code: "constructor" }, { status: 409 }), { code: "failed" }],
  ["a route the broker does not have", () => Response.json({ error: DETAIL }, { status: 404 }), { code: "unsupported" }],
  ["a coded 404", () => Response.json({ error: DETAIL, code: "lot_unknown" }, { status: 404 }), { code: "lot_unknown" }],
  ["a 404 with a code unknown here", () => Response.json({ error: DETAIL, code: "lot_newer" }, { status: 404 }), { code: "failed" }],
  ["a server error with no JSON", () => new Response(DETAIL, { status: 500 }), { code: "failed" }],
  ["an unreadable answer", () => Response.json({ lot: DETAIL }), { code: "failed" }]
])("%s resolves as a code alone and is traced", async (_name, answer, expected) => {
  respond = answer;
  const h = harness();
  const result = await h.gestures.rename("lot-1", "next");
  expect(result).toStrictEqual({ ok: false, ...expected } as never);
  expect(h.traced.map((t) => t.message)).toEqual([`lot rename refused on "lot-1": ${expected.code}`]);
  expect(h.traced[0]!.error).toBeInstanceOf(Error);
  expect(h.journalled).toHaveLength(expected.code === "failed" ? 1 : 0);
  expect(h.journalled.join()).not.toContain(DETAIL);
});

test("a failed gesture journals the status alone, and none when no answer came", async () => {
  respond = () => Response.json({ error: DETAIL }, { status: 500 });
  const refused = harness();
  await refused.gestures.rename("lot-1", "next");
  expect(refused.journalled).toEqual(['lot rename failed on "lot-1" (HTTP 500), detail in the Deck log file']);
  respond = () => Response.json({ lot: DETAIL });
  const unreadable = harness();
  await unreadable.gestures.rename("lot-1", "next");
  expect(unreadable.journalled).toEqual(['lot rename failed on "lot-1", detail in the Deck log file']);
});

test("through the Deck's own sinks, a broker's refusal text reaches main.log and never the journal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lot-log-"));
  const journal: string[] = [];
  initDeckLog(dir);
  onDeckError((scope, text) => journal.push(`[${scope}] ${text}`));
  try {
    const gestures = createLotGestures({
      open: () => ({ endpoint: { url: `http://127.0.0.1:${stub.port}`, token: null }, projectKey: "project", groupId: "group", groupSecretHash: null, run: null }),
      lead: () => null,
      dispatch: async () => ({ sent: false }),
      resumed: () => {},
      trace: (message, error) => logWarn("roadmap", message, error),
      reportError: (message) => reportError("roadmap", message)
    });
    respond = () => Response.json({ error: DETAIL }, { status: 500 });
    await gestures.rename("lot-1", "next");
    respond = () => Response.json({ error: DETAIL, code: "lot_execution_held" }, { status: 409 });
    await gestures.remove("lot-1");
    expect(journal).toEqual(['[roadmap] lot rename failed on "lot-1" (HTTP 500), detail in the Deck log file']);
    const log = readFileSync(join(dir, "main.log"), "utf-8");
    expect(log.split(DETAIL).length - 1).toBeGreaterThanOrEqual(2);
  } finally {
    onDeckError(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an execution close refused for open sends names them, so they can be confirmed", async () => {
  respond = () =>
    Response.json({ error: DETAIL, code: "lot_execution_open_sends", open_card_ids: ["card-1", "card-2"] }, { status: 409 });
  expect(await harness().gestures.closeExecution("lot-1", 4, undefined)).toStrictEqual({
    ok: false,
    code: "lot_execution_open_sends",
    openCardIds: ["card-1", "card-2"]
  });
});

test("an unreachable broker resolves as failed", async () => {
  const closed = Bun.serve({ port: 0, fetch: () => new Response() });
  const url = `http://127.0.0.1:${closed.port}`;
  closed.stop(true);
  expect(await harness({ url }).gestures.list()).toEqual({ ok: false, code: "failed" });
});

type Call = (g: LotGestures) => Promise<unknown>;

test.each<[string, Call]>([
  ["a state of a numeric lot", (g) => g.state(7)],
  ["a blank name", (g) => g.create("   ")],
  ["a name that is not text", (g) => g.rename("lot-1", { name: "x" })],
  ["a rename of the default queue", (g) => g.rename("default", "x")],
  ["a delete of the default queue", (g) => g.remove("default")],
  ["a delete of no lot", (g) => g.remove(undefined)],
  ["a move of no card", (g) => g.move([], null, "lot-1")],
  ["a move of a non-id", (g) => g.move([3], null, "lot-1")],
  ["a move with no source", (g) => g.move(["card-1"], undefined, "lot-1")],
  ["a move to an empty lot id", (g) => g.move(["card-1"], null, "")],
  ["an order of the default queue", (g) => g.order("default", [], 0)],
  ["waves that are not lists", (g) => g.order("lot-1", ["card-1"], 0)],
  ["an empty wave", (g) => g.order("lot-1", [[]], 0)],
  ["a card ordered twice", (g) => g.order("lot-1", [["card-1"], ["card-1"]], 0)],
  ["a negative queue revision", (g) => g.order("lot-1", [], -1)],
  ["a NaN queue revision", (g) => g.order("lot-1", [], Number.NaN)],
  ["a resume of epoch 0", (g) => g.resume("lot-1", 0)],
  ["a textual epoch", (g) => g.resume("lot-1", "1")],
  ["a resume of the default queue", (g) => g.resume("default", 1)],
  ["a fractional epoch", (g) => g.closeExecution("lot-1", 1.5, undefined)],
  ["a close of the default queue", (g) => g.closeExecution("default", 1, undefined)],
  ["a confirmation that is not a list", (g) => g.closeExecution("lot-1", 1, true)],
  ["a negative epoch of a send", (g) => g.removeSend("lot-1", -1, "card-1")],
  ["a send of no card", (g) => g.removeSend("lot-1", 1, "")],
  ["a confirmation of the default queue", (g) => g.confirmBranch("default", DIGEST)],
  ["a confirmation of a numeric lot", (g) => g.confirmBranch(7, DIGEST)],
  ["a confirmation of no digest", (g) => g.confirmBranch("lot-1", undefined)],
  ["a confirmation of an empty digest", (g) => g.confirmBranch("lot-1", "")],
  ["a confirmation of a digest that is not text", (g) => g.confirmBranch("lot-1", 7)],
  ["a confirmation of a digest of 63 characters", (g) => g.confirmBranch("lot-1", DIGEST.slice(1))],
  ["a confirmation of a digest of 65 characters", (g) => g.confirmBranch("lot-1", `${DIGEST}a`)],
  ["a confirmation of a digest in capitals", (g) => g.confirmBranch("lot-1", DIGEST.toUpperCase())],
  ["a confirmation of a digest that is not hex", (g) => g.confirmBranch("lot-1", "g".repeat(64))],
  ["a confirmation of a digest ending in a line feed", (g) => g.confirmBranch("lot-1", `${DIGEST.slice(1)}\n`)]
])("%s is refused main-side with no request", async (_name, call) => {
  const h = harness();
  expect(await call(h.gestures)).toEqual({ ok: false, code: "lot_invalid_request" });
  expect([requests, h.traced.length, h.journalled]).toEqual([[], 1, []]);
});

const SEP = String.fromCharCode(0x2028);

const ids = (count: number): string[] => Array.from({ length: count }, (_, i) => `card-${i}`);
const LONGEST_ID = "i".repeat(200);

test.each<[string, Call]>([
  ["a name of 120 characters once trimmed", (g) => g.create(`  ${"n".repeat(120)}  `)],
  ["an id of 200 characters", (g) => g.move([LONGEST_ID], null, "lot-1")],
  ["500 cards moved", (g) => g.move(ids(500), null, "lot-1")],
  ["500 cards ordered over two waves", (g) => g.order("lot-1", [ids(500).slice(0, 250), ids(500).slice(250)], 0)],
  ["500 confirmed cards", (g) => g.closeExecution("lot-1", 1, ids(500))]
])("%s is accepted", async (_name, call) => {
  await call(harness().gestures);
  expect(requests).toHaveLength(1);
});

test.each<[string, Call]>([
  ["a name of 121 characters", (g) => g.create("n".repeat(121))],
  ["a name holding a line feed", (g) => g.create("release\nforged line")],
  ["a name ending in a carriage return", (g) => g.rename("lot-1", "release\r")],
  ["a lot id holding a line break", (g) => g.rename("lot\n1", "x")],
  ["a card id of 201 characters", (g) => g.removeSend("lot-1", 1, `${LONGEST_ID}x`)],
  ["a card id holding a carriage return", (g) => g.move(["card\r1"], null, "lot-1")],
  ["501 cards moved", (g) => g.move(ids(501), null, "lot-1")],
  ["501 confirmed cards", (g) => g.closeExecution("lot-1", 1, ids(501))],
  ["501 cards over two waves", (g) => g.order("lot-1", [ids(501).slice(0, 250), ids(501).slice(250)], 0)],
  ["501 waves", (g) => g.order("lot-1", ids(501).map((id) => [id]), 0)],
  ["a waved id of 201 characters", (g) => g.order("lot-1", [[`${LONGEST_ID}x`]], 0)],
  ["a waved id holding a line break", (g) => g.order("lot-1", [["card\n1"]], 0)],
  ["an epoch past the safe integers", (g) => g.resume("lot-1", 2 ** 53)],
  ["a name holding a line separator", (g) => g.create(`release${SEP}forged`)],
  ["a lot id holding a line separator", (g) => g.rename(`lot${SEP}1`, "x")],
  ["a card id holding an escape", (g) => g.move([`card${String.fromCharCode(27)}1`], null, "lot-1")],
  ["a waved id holding a paragraph separator", (g) => g.order("lot-1", [[`card${String.fromCharCode(0x2029)}1`]], 0)]
])("%s is refused with no request", async (_name, call) => {
  expect(await call(harness().gestures)).toEqual({ ok: false, code: "lot_invalid_request" });
  expect(requests).toEqual([]);
});

test("with the broker down, a lot id holding a line separator is refused and never reaches the journal", async () => {
  const closed = Bun.serve({ port: 0, fetch: () => new Response() });
  const url = `http://127.0.0.1:${closed.port}`;
  closed.stop(true);
  const h = harness({ url });
  expect(await h.gestures.rename(`lot${SEP}forged`, "x")).toEqual({ ok: false, code: "lot_invalid_request" });
  expect(await h.gestures.state(`lot${SEP}forged`)).toEqual({ ok: false, code: "lot_invalid_request" });
  expect(await h.gestures.rename("lot-1", "x")).toEqual({ ok: false, code: "failed" });
  expect(h.journalled).toEqual(['lot rename failed on "lot-1", detail in the Deck log file']);
});

test("a wave list longer than the cap is refused without a wave being read", async () => {
  const waves: unknown[] = Array.from({ length: 501 }, () => []);
  Object.defineProperty(waves, 0, {
    get() {
      throw new Error("a wave was read");
    }
  });
  expect(await harness().gestures.order("lot-1", waves, 0)).toEqual({ ok: false, code: "lot_invalid_request" });
});
