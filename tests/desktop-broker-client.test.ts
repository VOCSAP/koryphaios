import { test, expect, afterEach } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDeckLog, onDeckError } from "../desktop/src/main/log.ts";
import {
  resolveBrokerEndpoint,
  adoptedBrokerNotice,
  computeGroupSecretHash,
  buildAnnouncePayload,
  sendAnnounce,
  fetchOperatorInbox,
  postTileTelemetry,
  purgeOperatorInbox,
  replyOperatorInbox,
  fetchDispatchRequests,
  resolveDispatchRequest,
  BrokerRedirectRefusal,
  brokerFetch,
  brokerHealthOk,
  fetchAtomicDispatchCapability,
  fetchGraphDrafts,
  fetchOperatorTrustHealth,
  fetchTilePeers,
  markGraphDraftOpened,
  postContextTransaction,
  requireContextResumeSupport,
  type BrokerEndpoint,
  type WindowSigner
} from "../desktop/src/main/broker-client.ts";
import { replyToInboxEntryCore } from "../desktop/src/main/inbox-session.ts";
import { reachedWithin } from "./_bounded-await.ts";
import { extractBracedBody, extractParenBody } from "./_braced-body.ts";
import { redirectingBroker } from "./_redirecting-broker.ts";
import { INBOX_GATES } from "../shared/approval.ts";
import type { ApprovalAuthProof } from "../shared/types.ts";

const dirs: string[] = [];
function tmpConfig(content: object): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-bc-"));
  dirs.push(dir);
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(content));
  return path;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("resolveBrokerEndpoint defaults to loopback on the configured port", () => {
  const cfg = tmpConfig({ port: 7912 });
  const ep = resolveBrokerEndpoint({} as NodeJS.ProcessEnv, cfg);
  expect(ep.url).toBe("http://127.0.0.1:7912");
  expect(ep.token).toBeNull();
});

test("resolveBrokerEndpoint reads broker_url + broker_token from the config file", () => {
  const cfg = tmpConfig({ broker_url: "http://broker.local:7899", broker_token: "sekret" });
  const ep = resolveBrokerEndpoint({} as NodeJS.ProcessEnv, cfg);
  expect(ep.url).toBe("http://broker.local:7899");
  expect(ep.token).toBe("sekret");
});

test("resolveBrokerEndpoint: env overrides the config file", () => {
  const cfg = tmpConfig({ broker_url: "http://file:1", broker_token: "file-token", port: 1 });
  const env = {
    CLAUDE_PEERS_BROKER_URL: "http://env:2",
    CLAUDE_PEERS_BROKER_TOKEN: "env-token"
  } as unknown as NodeJS.ProcessEnv;
  const ep = resolveBrokerEndpoint(env, cfg);
  expect(ep.url).toBe("http://env:2");
  expect(ep.token).toBe("env-token");
});

test("resolveBrokerEndpoint tolerates a missing config file", () => {
  const ep = resolveBrokerEndpoint({ CLAUDE_PEERS_PORT: "8000" } as unknown as NodeJS.ProcessEnv, "/no/such/config.json");
  expect(ep.url).toBe("http://127.0.0.1:8000");
});

test("postTileTelemetry signs the complete publish body with the operator proof", async () => {
  let request: Request | undefined;
  await postTileTelemetry({
    groupId: "group",
    deskSession: "tile",
    launchHash: "a".repeat(64),
    action: "publish",
    snapshot: { model: "Opus", modelId: "claude-opus-4", contextPct: null, contextWindow: 200000, observedAt: 1234 },
    signer: { runRef: "run", sign: (body) => ({ signed: body }) }
  }, {
    endpoint: { url: "http://broker.test", token: "operator-token" },
    fetchFn: async (input, init) => {
      request = new Request(input, init);
      return new Response("{}", { status: 200 });
    }
  });
  expect(request!.url).toBe("http://broker.test/tile-telemetry");
  expect(request!.headers.get("Authorization")).toBe("Bearer operator-token");
  expect(await request!.json()).toEqual({
    run_ref: "run",
    group_id: "group",
    desk_session: "tile",
    launch_hash: "a".repeat(64),
    action: "publish",
    snapshot: { model: "Opus", modelId: "claude-opus-4", contextPct: null, contextWindow: 200000, observedAt: 1234 },
    auth: {
      signed: {
        run_ref: "run",
        group_id: "group",
        desk_session: "tile",
        launch_hash: "a".repeat(64),
        action: "publish",
        snapshot: { model: "Opus", modelId: "claude-opus-4", contextPct: null, contextWindow: 200000, observedAt: 1234 }
      }
    }
  });
});

test("postTileTelemetry gives up on a POST that never answers, within a bounded time", async () => {
  const controller = new AbortController();
  const requested: number[] = [];
  const original = AbortSignal.timeout;
  AbortSignal.timeout = ((ms: number) => {
    requested.push(ms);
    return controller.signal;
  }) as typeof AbortSignal.timeout;
  try {
    const pending = postTileTelemetry({
      groupId: "group",
      deskSession: "tile",
      launchHash: "a".repeat(64),
      action: "stop",
      signer: { runRef: "run", sign: (body) => ({ signed: body }) }
    }, {
      endpoint: { url: "http://broker.test", token: null },
      fetchFn: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return reject(new Error("fetch called without a signal"));
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        })
    });
    controller.abort();
    await expect(pending).rejects.toThrow("aborted");
    expect(requested).toHaveLength(1);
    expect(requested[0]).toBeGreaterThan(0);
    expect(requested[0]).toBeLessThanOrEqual(10_000);
  } finally {
    AbortSignal.timeout = original;
  }
});

test("postTileTelemetry signs a stop without attaching a stale snapshot", async () => {
  let request: Request | undefined;
  await postTileTelemetry({
    groupId: "group",
    deskSession: "tile",
    launchHash: "b".repeat(64),
    action: "stop",
    signer: { runRef: "run", sign: (body) => ({ signed: body }) }
  }, {
    endpoint: { url: "http://broker.test", token: null },
    fetchFn: async (input, init) => {
      request = new Request(input, init);
      return new Response("{}", { status: 200 });
    }
  });

  expect(await request!.json()).toEqual({
    run_ref: "run",
    group_id: "group",
    desk_session: "tile",
    launch_hash: "b".repeat(64),
    action: "stop",
    auth: {
      signed: {
        run_ref: "run",
        group_id: "group",
        desk_session: "tile",
        launch_hash: "b".repeat(64),
        action: "stop"
      }
    }
  });
});

function telemetryAnswer(status: number, body: unknown): Promise<void> {
  return postTileTelemetry({
    groupId: "group",
    deskSession: "tile",
    launchHash: "a".repeat(64),
    action: "publish",
    snapshot: { model: "Opus", modelId: "claude-opus-4", contextPct: null, contextWindow: 200000, observedAt: 1 },
    signer: { runRef: "run", sign: (b) => ({ signed: b }) }
  }, {
    endpoint: { url: "http://broker.test", token: null },
    fetchFn: async () => Response.json(body, { status })
  });
}

test("postTileTelemetry resolves on a 409 unattributed or unchanged answer", async () => {
  await telemetryAnswer(409, { outcome: "unattributed" });
  await telemetryAnswer(409, { outcome: "unchanged" });
});

test("postTileTelemetry still throws on a 409 closed answer and on other failures", async () => {
  await expect(telemetryAnswer(409, { outcome: "closed" })).rejects.toThrow("409");
  await expect(telemetryAnswer(409, { outcome: "stale" })).rejects.toThrow("409");
  await expect(telemetryAnswer(500, { error: "boom" })).rejects.toThrow("500");
});

// ----- adopting a loopback broker the caller's BROKER_URL did not choose -----

const PRIVATE_URL = "http://10.0.0.9:7899";
const LOOPBACK = "http://127.0.0.1:7899";

test("an env BROKER_URL turned into a replica client by the FILE resolves to the operator's loopback port", () => {
  const cfg = tmpConfig({ broker_url: "http://central:7899", offline_replica: true });
  const env = { CLAUDE_PEERS_BROKER_URL: PRIVATE_URL } as unknown as NodeJS.ProcessEnv;
  expect(resolveBrokerEndpoint(env, cfg).url).toBe(LOOPBACK);
});

const PRIVATE_ENV = { CLAUDE_PEERS_BROKER_URL: PRIVATE_URL } as unknown as NodeJS.ProcessEnv;
const replicaFile = (): string => tmpConfig({ broker_url: "http://central:7899", offline_replica: true });

test("a private instance adopting a running loopback broker is reported when the file's offline_replica overrode its BROKER_URL", () => {
  const cfg = replicaFile();
  const notice = adoptedBrokerNotice(PRIVATE_ENV, cfg, "already-running", LOOPBACK, true);
  expect(notice, "silent adoption of the operator's broker").not.toBeNull();
  for (const fragment of [LOOPBACK, PRIVATE_URL, cfg, "offline_replica", "CLAUDE_PEERS_OFFLINE_REPLICA=0", "CLAUDE_PEERS_PORT"]) {
    expect(notice, `notice must name ${fragment}`).toContain(fragment);
  }
});

test("no notice for the operator's own Deck: BROKER_URL in the user environment, offline_replica alone in the file, default profile", () => {
  const cfg = tmpConfig({ offline_replica: true });
  const env = { CLAUDE_PEERS_BROKER_URL: "http://192.0.2.23:7899", CLAUDE_PEERS_BROKER_TOKEN: "t" } as unknown as NodeJS.ProcessEnv;
  expect(adoptedBrokerNotice(env, cfg, "already-running", LOOPBACK, false)).toBeNull();
});

test("no notice when the private instance's BROKER_URL is the file's own broker_url", () => {
  const env = { CLAUDE_PEERS_BROKER_URL: "http://central:7899" } as unknown as NodeJS.ProcessEnv;
  expect(adoptedBrokerNotice(env, replicaFile(), "already-running", LOOPBACK, true)).toBeNull();
});

test("the file's own broker_url is recognised by origin, whatever its trailing slash or host case", () => {
  const env = { CLAUDE_PEERS_BROKER_URL: "http://CENTRAL:7899/" } as unknown as NodeJS.ProcessEnv;
  expect(adoptedBrokerNotice(env, replicaFile(), "already-running", LOOPBACK, true)).toBeNull();
});

test("an unparsable BROKER_URL never reads as the file's own upstream", () => {
  const env = { CLAUDE_PEERS_BROKER_URL: "not a url" } as unknown as NodeJS.ProcessEnv;
  expect(adoptedBrokerNotice(env, replicaFile(), "already-running", LOOPBACK, true)).not.toBeNull();
});

test("a non-numeric CLAUDE_PEERS_PORT does not silence the notice", () => {
  for (const port of ["abc", "7950abc", ""]) {
    const env = { ...PRIVATE_ENV, CLAUDE_PEERS_PORT: port } as unknown as NodeJS.ProcessEnv;
    expect([port, adoptedBrokerNotice(env, replicaFile(), "already-running", LOOPBACK, true)]).not.toEqual([port, null]);
  }
});

test("no notice when the private instance already runs on its own port, still one on the default port", () => {
  const privatePort = { ...PRIVATE_ENV, CLAUDE_PEERS_PORT: "7950" } as unknown as NodeJS.ProcessEnv;
  expect(adoptedBrokerNotice(privatePort, replicaFile(), "already-running", "http://127.0.0.1:7950", true)).toBeNull();
  const defaultPort = { ...PRIVATE_ENV, CLAUDE_PEERS_PORT: "7899" } as unknown as NodeJS.ProcessEnv;
  expect(adoptedBrokerNotice(defaultPort, replicaFile(), "already-running", LOOPBACK, true)).not.toBeNull();
});

test("no notice when the environment chose replica mode explicitly", () => {
  const env = { ...PRIVATE_ENV, CLAUDE_PEERS_OFFLINE_REPLICA: "1" } as unknown as NodeJS.ProcessEnv;
  expect(adoptedBrokerNotice(env, replicaFile(), "already-running", LOOPBACK, true)).toBeNull();
});

test("no notice when the Deck started the broker itself", () => {
  expect(adoptedBrokerNotice(PRIVATE_ENV, replicaFile(), "started", LOOPBACK, true)).toBeNull();
});

test("no notice in remote mode, even for a broker reported as already running", () => {
  const remoteCfg = tmpConfig({ broker_url: "http://central:7899" });
  expect(adoptedBrokerNotice(PRIVATE_ENV, remoteCfg, "already-running", PRIVATE_URL, true)).toBeNull();
});

test("computeGroupSecretHash is the full sha256 hex of the secret", () => {
  const expected = createHash("sha256").update("my-secret", "utf-8").digest("hex");
  expect(computeGroupSecretHash("my-secret")).toBe(expected);
});

test("buildAnnouncePayload hashes the secret and defaults exclude to null", () => {
  const p = buildAnnouncePayload({ groupId: "abc123", secret: "s3cret", text: "hi" });
  expect(p.group_id).toBe("abc123");
  expect(p.group_secret_hash).toBe(createHash("sha256").update("s3cret", "utf-8").digest("hex"));
  expect(p.text).toBe("hi");
  expect(p.exclude_peer_id).toBeNull();
});

test("buildAnnouncePayload passes exclude_peer_id through", () => {
  const p = buildAnnouncePayload({ groupId: "g", secret: "s", text: "t", excludePeerId: "joiner" });
  expect(p.exclude_peer_id).toBe("joiner");
});

test("sendAnnounce POSTs /announce with the payload + bearer token and returns sent", async () => {
  let captured: { url: string; init: RequestInit } | null = null;
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    captured = { url: String(url), init: init ?? {} };
    return new Response(JSON.stringify({ sent: 3 }), { status: 200 });
  }) as unknown as typeof fetch;

  const res = await sendAnnounce(
    { groupId: "g1", secret: "s1", text: "broadcast", excludePeerId: "x" },
    { endpoint: { url: "http://broker:7899", token: "tok" }, fetchFn }
  );
  expect(res.sent).toBe(3);
  expect(captured!.url).toBe("http://broker:7899/announce");
  const headers = captured!.init.headers as Record<string, string>;
  expect(headers["Authorization"]).toBe("Bearer tok");
  const body = JSON.parse(captured!.init.body as string);
  expect(body.group_id).toBe("g1");
  expect(body.text).toBe("broadcast");
  expect(body.exclude_peer_id).toBe("x");
  expect(body.group_secret_hash).toBe(createHash("sha256").update("s1", "utf-8").digest("hex"));
});

test("sendAnnounce omits the Authorization header when there is no token", async () => {
  let headers: Record<string, string> = {};
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    headers = (init?.headers as Record<string, string>) ?? {};
    return new Response(JSON.stringify({ sent: 0 }), { status: 200 });
  }) as unknown as typeof fetch;
  await sendAnnounce(
    { groupId: "g", secret: "s", text: "t" },
    { endpoint: { url: "http://x", token: null }, fetchFn }
  );
  expect(headers["Authorization"]).toBeUndefined();
});

test("sendAnnounce hands the caller's signal to the request", async () => {
  let seen: AbortSignal | null | undefined;
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    seen = init?.signal;
    return new Response(JSON.stringify({ sent: 1 }), { status: 200 });
  }) as unknown as typeof fetch;
  const { signal } = new AbortController();
  await sendAnnounce({ groupId: "g", secret: "s", text: "t" }, { endpoint: { url: "http://x", token: null }, fetchFn, signal });
  expect(seen).toBe(signal);
});

test("sendAnnounce throws on a non-2xx response", async () => {
  const fetchFn = (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch;
  await expect(
    sendAnnounce({ groupId: "g", secret: "s", text: "t" }, { endpoint: { url: "http://x", token: null }, fetchFn })
  ).rejects.toThrow("announce failed: 401");
});

// --- Courrier lot 1B (card 54b1c71a): fetchOperatorInbox's session_id -------

test("fetchOperatorInbox includes session_id in the body when supplied", async () => {
  let body: Record<string, unknown> = {};
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    body = JSON.parse(init!.body as string);
    return new Response(JSON.stringify({ messages: [] }), { status: 200 });
  }) as unknown as typeof fetch;

  await fetchOperatorInbox(
    { groupId: "g1", secret: "s1", sessionId: "sess-abc" },
    { endpoint: { url: "http://x", token: null }, fetchFn }
  );
  expect(body.session_id).toBe("sess-abc");
  expect(body.group_id).toBe("g1");
});

test("fetchOperatorInbox omits session_id from the body when absent -- legacy shape preserved", async () => {
  let body: Record<string, unknown> = {};
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    body = JSON.parse(init!.body as string);
    return new Response(JSON.stringify({ messages: [] }), { status: 200 });
  }) as unknown as typeof fetch;

  await fetchOperatorInbox(
    { groupId: "g1", secret: "s1" },
    { endpoint: { url: "http://x", token: null }, fetchFn }
  );
  expect("session_id" in body).toBe(false);
});

test("fetchOperatorInbox returns the entries the body carries and leaves them absent otherwise", async () => {
  const entries = [{ message_id: 4, sent_at: "2026-01-01T00:00:00Z", state: "closed", settled_at: null }];
  const read = (body: unknown) =>
    fetchOperatorInbox(
      { groupId: "g1", secret: "s1" },
      {
        endpoint: { url: "http://x", token: null },
        fetchFn: (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch,
      }
    );
  const withEntries = await read({ messages: [], entries });
  expect(withEntries.entries).toEqual(entries);
  // Mutant: `entries: []` as a default, which a broker without the field would turn into a ready, empty archive.
  const withoutEntries = await read({ messages: [] });
  expect("entries" in withoutEntries, "an older broker's answer has no entries key").toBe(false);
  expect(withoutEntries.messages).toEqual([]);
});

test("a run-scoped read and purge sign the whole body, run_ref included, for their own door; without a run the body carries neither", async () => {
  const bodies: Record<string, unknown>[] = [];
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(init!.body as string));
    return new Response(JSON.stringify({ messages: [], deleted: 0 }), { status: 200 });
  }) as unknown as typeof fetch;
  const signed: Array<{ body: Record<string, unknown>; door: string }> = [];
  const run = {
    runRef: "3f1c2a4e-9b7d-4c1e-8a2b-5d6e7f809a1b",
    sign: (body: Record<string, unknown>, door: "drain" | "purge") => {
      signed.push({ body: { ...body }, door });
      return { kind: "operator", door };
    }
  };
  const deps = { endpoint: { url: "http://x", token: null }, fetchFn };
  await fetchOperatorInbox({ groupId: "g1", secret: "s1", sessionId: "sess", run }, deps);
  await purgeOperatorInbox({ groupId: "g1", secret: "s1", sessionId: "sess", scope: "ids", ids: [4], run }, deps);
  await fetchOperatorInbox({ groupId: "g1", secret: "s1", sessionId: "sess" }, deps);

  expect(signed.map((s) => s.door)).toEqual(["drain", "purge"]);
  for (const [i, s] of signed.entries()) {
    const { auth, ...sent } = bodies[i]!;
    expect(s.body, "the signer saw exactly what was sent").toEqual(sent);
    expect(sent.run_ref).toBe(run.runRef);
    expect(auth).toEqual({ kind: "operator", door: s.door });
  }
  expect(bodies[1]!.ids).toEqual([4]);
  expect("run_ref" in bodies[2]! || "auth" in bodies[2]!).toBe(false);
});

test("fetchOperatorInbox throws on a non-2xx response", async () => {
  const fetchFn = (async () => new Response("nope", { status: 403 })) as unknown as typeof fetch;
  await expect(
    fetchOperatorInbox(
      { groupId: "g", secret: "s" },
      { endpoint: { url: "http://x", token: null }, fetchFn }
    )
  ).rejects.toThrow("operator-inbox failed: 403");
});

// --- Courrier lot 1C/1D/1E (card 1e81ee7b): purgeOperatorInbox --------------

test("purgeOperatorInbox POSTs /operator-inbox/purge with scope='session' and no ids field", async () => {
  let url = "";
  let body: Record<string, unknown> = {};
  const fetchFn = (async (u: string | URL | Request, init?: RequestInit) => {
    url = String(u);
    body = JSON.parse(init!.body as string);
    return new Response(JSON.stringify({ deleted: 3 }), { status: 200 });
  }) as unknown as typeof fetch;

  const deleted = await purgeOperatorInbox(
    { groupId: "g1", secret: "s1", sessionId: "sess-abc", scope: "session" },
    { endpoint: { url: "http://broker:7899", token: null }, fetchFn }
  );
  expect(deleted).toBe(3);
  expect(url).toBe("http://broker:7899/operator-inbox/purge");
  expect(body.scope).toBe("session");
  expect(body.session_id).toBe("sess-abc");
  expect("ids" in body).toBe(false);
});

test("purgeOperatorInbox POSTs scope='ids' with the ids array included", async () => {
  let body: Record<string, unknown> = {};
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    body = JSON.parse(init!.body as string);
    return new Response(JSON.stringify({ deleted: 2 }), { status: 200 });
  }) as unknown as typeof fetch;

  const deleted = await purgeOperatorInbox(
    { groupId: "g1", secret: "s1", sessionId: "sess-abc", scope: "ids", ids: [5, 7] },
    { endpoint: { url: "http://x", token: null }, fetchFn }
  );
  expect(deleted).toBe(2);
  expect(body.ids).toEqual([5, 7]);
});

test("purgeOperatorInbox throws on a non-2xx response", async () => {
  const fetchFn = (async () => new Response("nope", { status: 403 })) as unknown as typeof fetch;
  await expect(
    purgeOperatorInbox(
      { groupId: "g", secret: "s", sessionId: "x", scope: "session" },
      { endpoint: { url: "http://x", token: null }, fetchFn }
    )
  ).rejects.toThrow("operator-inbox/purge failed: 403");
});

// --- replyOperatorInbox ------------------------------------------------------

function replyWorld(status: number, json: unknown) {
  const seen: { url: string; body: Record<string, unknown> } = { url: "", body: {} };
  const signed: Array<{ body: Record<string, unknown>; door: string }> = [];
  const fetchFn = (async (u: string | URL | Request, init?: RequestInit) => {
    seen.url = String(u);
    seen.body = JSON.parse(init!.body as string);
    return new Response(JSON.stringify(json), { status });
  }) as unknown as typeof fetch;
  const run = {
    runRef: "3f1c2a4e-9b7d-4c1e-8a2b-5d6e7f809a1b",
    sign: (body: Record<string, unknown>, door: "drain" | "purge" | "reply") => {
      signed.push({ body: { ...body }, door });
      return { kind: "operator", door };
    }
  };
  const call = () =>
    replyOperatorInbox(
      { groupId: "g1", secret: "s1", run, messageId: 7, sentAt: "2026-10-09T11:00:00.000Z", replyId: "rid-1", text: "on it" },
      { endpoint: { url: "http://broker:7899", token: null }, fetchFn }
    );
  return { seen, signed, call };
}

// Mutants: message_id, sent_at or reply_id left out of the signed body; the door signed as another one.
test("replyOperatorInbox signs the reply door over run_ref, message_id, sent_at and reply_id", async () => {
  const w = replyWorld(200, { ok: true, message_id: 31 });
  expect(await w.call()).toEqual({ kind: "sent", messageId: 31 });
  expect(w.seen.url).toBe("http://broker:7899/operator-inbox/reply");
  expect(w.signed.map((s) => s.door)).toEqual(["reply"]);
  const { auth, ...sent } = w.seen.body;
  expect(w.signed[0]!.body, "the signer saw exactly what was sent").toEqual(sent);
  expect(auth).toEqual({ kind: "operator", door: "reply" });
  expect(sent).toMatchObject({
    run_ref: "3f1c2a4e-9b7d-4c1e-8a2b-5d6e7f809a1b",
    message_id: 7,
    sent_at: "2026-10-09T11:00:00.000Z",
    reply_id: "rid-1",
    text: "on it"
  });
});

// Mutant: a 409 read as sent, or the answer read from the message text.
test("replyOperatorInbox reads the HTTP status, and the state of a conflict from the body", async () => {
  expect(await replyWorld(409, { error: "entry-settled", state: "responded" }).call()).toEqual({ kind: "settled", state: "responded" });
  expect(await replyWorld(409, { error: "entry-settled", state: "closed" }).call()).toEqual({ kind: "settled", state: "closed" });
  expect(await replyWorld(410, { error: "sent" }).call()).toEqual({ kind: "author-gone" });
  expect(await replyWorld(404, { error: "sent" }).call()).toEqual({ kind: "unknown-entry" });
});

test("replyOperatorInbox throws a status-carrying error on any other status", async () => {
  const error = await replyWorld(500, {}).call().then(
    () => null,
    (e: unknown) => e
  );
  expect((error as { status?: number }).status).toBe(500);
});

// ----- Dispatch requests (card bf76d37f) -----

test("fetchDispatchRequests POSTs the project key to /dispatch-request/list and returns the requests", async () => {
  let url = "";
  let body: Record<string, unknown> = {};
  let headers: Record<string, string> = {};
  const fetchFn = (async (u: string | URL | Request, init?: RequestInit) => {
    url = String(u);
    body = JSON.parse(init!.body as string);
    headers = init!.headers as Record<string, string>;
    return new Response(
      JSON.stringify({ requests: [{ id: "r1", project_key: "k", from_peer: "agent-1" }] }),
      { status: 200 }
    );
  }) as unknown as typeof fetch;

  const requests = await fetchDispatchRequests("k", {
    endpoint: { url: "http://broker:7899", token: "sekret" },
    fetchFn
  });
  expect(url).toBe("http://broker:7899/dispatch-request/list");
  expect(body).toEqual({ project_key: "k" });
  expect(headers["Authorization"]).toBe("Bearer sekret");
  expect(requests.map((r) => r.id)).toEqual(["r1"]);
});

test("fetchDispatchRequests throws on a non-2xx response", async () => {
  const fetchFn = (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;
  await expect(
    fetchDispatchRequests("k", { endpoint: { url: "http://x", token: null }, fetchFn })
  ).rejects.toThrow("dispatch-request/list failed: 500");
});

test("resolveDispatchRequest POSTs the id and the WHOLE outcome to /dispatch-request/resolve", async () => {
  let url = "";
  let body: Record<string, unknown> = {};
  const fetchFn = (async (u: string | URL | Request, init?: RequestInit) => {
    url = String(u);
    body = JSON.parse(init!.body as string);
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;

  const outcome = {
    cards: [
      { id: "card-1", title: "t", kind: "directive", matched: ["p"], missing: ["q"], ambiguous: [] }
    ],
    note: "1 directive card executed by the Deck"
  };
  await resolveDispatchRequest("r1", outcome, {
    endpoint: { url: "http://broker:7899", token: null },
    fetchFn
  });
  expect(url).toBe("http://broker:7899/dispatch-request/resolve");
  expect(body.id).toBe("r1");
  // The outcome travels WHOLE: a client-side reshape here would silently drop
  // the buckets the requester is asking for.
  expect(body.outcome).toEqual(outcome);
});

test("resolveDispatchRequest throws on a non-2xx response, so the caller never believes it answered", async () => {
  const fetchFn = (async () => new Response("nope", { status: 409 })) as unknown as typeof fetch;
  await expect(
    resolveDispatchRequest(
      "r1",
      { cards: [], note: "x" },
      { endpoint: { url: "http://x", token: null }, fetchFn }
    )
  ).rejects.toThrow("dispatch-request/resolve failed: 409");
});

// ----- requests of named lots -----

const PROOF = { kind: "session" } as unknown as ApprovalAuthProof;

/** A window signer answering `proof`, recording what it was asked to sign, as it was at that time. */
function windowProving(proof: ApprovalAuthProof | null) {
  const signed: [Record<string, unknown>, string][] = [];
  const sign: WindowSigner = (payload, gate) => {
    signed.push([{ ...payload }, gate]);
    return proof;
  };
  return { signed, sign };
}

/** A broker answering /health with `health` and the list with `requests`, recording what it was asked. */
function requestBroker(health: Record<string, unknown>, requests: unknown[] = []) {
  const asked: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const fetchFn = (async (u: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(u)).pathname;
    asked.push(path);
    if (path === "/health") return Response.json(health);
    bodies.push(JSON.parse(init!.body as string));
    return Response.json({ requests });
  }) as unknown as typeof fetch;
  return { asked, bodies, deps: { endpoint: { url: "http://broker:7899", token: null }, fetchFn } };
}

test("fetchDispatchRequests asks for lot requests with a proof over exactly the rest of the body it sends", async () => {
  const broker = requestBroker({ dispatch_request_lots: 1 });
  const window = windowProving(PROOF);
  await fetchDispatchRequests("k", broker.deps, window.sign);
  expect(window.signed).toEqual([[{ project_key: "k", lots: true }, INBOX_GATES.dispatchRequestList]]);
  expect(broker.bodies).toEqual([{ ...window.signed[0]![0], auth: PROOF }]);
});

test("fetchDispatchRequests signs every list anew", async () => {
  const broker = requestBroker({ dispatch_request_lots: 1 });
  const window = windowProving(PROOF);
  await fetchDispatchRequests("k", broker.deps, window.sign);
  await fetchDispatchRequests("k", broker.deps, window.sign);
  expect(window.signed).toHaveLength(2);
});

test.each<[string, Record<string, unknown>]>([
  ["says nothing of lot requests", {}],
  ["names another version of them", { dispatch_request_lots: 2 }]
])("fetchDispatchRequests never asks for lot requests a broker whose health %s", async (_name, health) => {
  const broker = requestBroker(health);
  const window = windowProving(PROOF);
  await fetchDispatchRequests("k", broker.deps, window.sign);
  expect([window.signed, broker.bodies]).toEqual([[], [{ project_key: "k" }]]);
});

test("fetchDispatchRequests asks for the default requests alone when the window has no proof to give", async () => {
  const broker = requestBroker({ dispatch_request_lots: 1 });
  await fetchDispatchRequests("k", broker.deps, windowProving(null).sign);
  expect(broker.bodies).toEqual([{ project_key: "k" }]);
});

test("fetchDispatchRequests without a window reads no health and asks for the default requests alone", async () => {
  const broker = requestBroker({ dispatch_request_lots: 1 });
  await fetchDispatchRequests("k", broker.deps, null);
  expect([broker.asked, broker.bodies]).toEqual([["/dispatch-request/list"], [{ project_key: "k" }]]);
});

test("fetchDispatchRequests keeps the lot a request names", async () => {
  const requests = [{ id: "r1" }, { id: "r2", lot_id: "lot-release" }];
  const read = await fetchDispatchRequests("k", requestBroker({}, requests).deps);
  expect(read.map((r) => r.lot_id)).toEqual([undefined, "lot-release"]);
});

test.each<[string, unknown]>([
  ["a number", 7],
  ["null", null],
  ["empty", ""],
  ["the default queue's id", "default"]
])("fetchDispatchRequests answers and leaves out a request whose lot_id is %s, traced to the file once", async (_name, lotId) => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-request-log-"));
  const journal: string[] = [];
  initDeckLog(dir);
  onDeckError((scope, text) => journal.push(`[${scope}] ${text}`));
  try {
    const bad = `bad-${JSON.stringify(lotId)}`;
    const requests = [{ id: "r1" }, { id: bad, lot_id: lotId }, { id: "r3", lot_id: "lot-release" }];
    const broker = requestBroker({}, requests);
    const read = await fetchDispatchRequests("k", broker.deps);
    expect(read.map((r) => r.id)).toEqual(["r1", "r3"]);
    await fetchDispatchRequests("k", broker.deps);
    const answer = { id: bad, outcome: { cards: [], note: "lot_id names no lot" } };
    expect(broker.bodies.filter((b) => "id" in b)).toEqual([answer, answer]);
    expect(broker.asked.filter((p) => p === "/dispatch-request/resolve")).toHaveLength(2);
    const traced = readFileSync(join(dir, "main.log"), "utf-8").split(
      `dispatch request ${bad} refused: its lot_id is empty or the default queue's`
    );
    expect(traced).toHaveLength(2);
    expect(journal).toEqual([]);
  } finally {
    onDeckError(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A broker serving lot requests whose list route gives the next of `answers`, recording each body. */
function listAnswering(...answers: (() => Response)[]) {
  const bodies: Record<string, unknown>[] = [];
  const fetchFn = (async (u: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(u)).pathname === "/health") return Response.json({ dispatch_request_lots: 1 });
    bodies.push(JSON.parse(init!.body as string));
    return answers.shift()!();
  }) as unknown as typeof fetch;
  return { bodies, deps: { endpoint: { url: "http://broker:7899", token: null }, fetchFn } };
}

const refusedWith = (status: number, code: string) => () => Response.json({ error: "refused", code }, { status });
const defaultsOnly = () => Response.json({ requests: [{ id: "r1" }] });

test.each([401, 403])("a run proof refused with %p rereads the list without lots, traced to the file alone", async (status) => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-proof-log-"));
  const journal: string[] = [];
  initDeckLog(dir);
  onDeckError((scope, text) => journal.push(`[${scope}] ${text}`));
  try {
    const broker = listAnswering(refusedWith(status, "lot_execution_unproven"), defaultsOnly);
    const read = await fetchDispatchRequests(`refused-${status}`, broker.deps, windowProving(PROOF).sign);
    expect(read.map((r) => r.id)).toEqual(["r1"]);
    expect(broker.bodies).toEqual([
      { project_key: `refused-${status}`, lots: true, auth: PROOF },
      { project_key: `refused-${status}` }
    ]);
    expect(readFileSync(join(dir, "main.log"), "utf-8")).toContain(`refused the run proof (${status})`);
    expect(journal).toEqual([]);
  } finally {
    onDeckError(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each<[string, () => Response, string]>([
  ["a broker failure", refusedWith(500, "lot_execution_unproven"), "failed: 500"],
  ["a refused body", refusedWith(400, "lot_invalid_request"), "failed: 400"],
  ["a 401 with no code", () => Response.json({ error: "bad token" }, { status: 401 }), "failed: 401"],
  ["a 403 of another code", refusedWith(403, "lot_execution_held"), "failed: 403"],
  ["a 403 that is not JSON", () => new Response("denied", { status: 403 }), "failed: 403"],
  [
    "a lost connection",
    () => {
      throw new TypeError("connection refused");
    },
    "connection refused"
  ],
  ["an unreadable answer", () => new Response("{", { status: 200 }), "JSON"]
])("a list answered by %s is not reread", async (_name, answer, message) => {
  const broker = listAnswering(answer, defaultsOnly);
  await expect(fetchDispatchRequests("k", broker.deps, windowProving(PROOF).sign)).rejects.toThrow(message);
  expect(broker.bodies).toHaveLength(1);
});

test("a refused list that carried no proof is not reread", async () => {
  const broker = listAnswering(refusedWith(401, "lot_execution_unproven"), defaultsOnly);
  await expect(fetchDispatchRequests("k", broker.deps, windowProving(null).sign)).rejects.toThrow("failed: 401");
  expect(broker.bodies).toHaveLength(1);
});

/** Reads `times` lists in a row, and says how many lines of the Deck's log hold `line` after each. */
async function tracedAfterEach(line: string, reads: (() => Promise<unknown>)[]) {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-edge-log-"));
  const journal: string[] = [];
  initDeckLog(dir);
  onDeckError((scope, text) => journal.push(`[${scope}] ${text}`));
  try {
    const counts: number[] = [];
    for (const read of reads) {
      await read();
      const file = join(dir, "main.log");
      counts.push(existsSync(file) ? readFileSync(file, "utf-8").split(line).length - 1 : 0);
    }
    expect(journal).toEqual([]);
    return counts;
  } finally {
    onDeckError(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a lasting refusal of the run proof is traced once, and again after a signed list was accepted", async () => {
  const refused = refusedWith(401, "lot_execution_unproven");
  const broker = listAnswering(refused, defaultsOnly, refused, defaultsOnly, defaultsOnly, refused, defaultsOnly);
  const read = () => fetchDispatchRequests("lasting-refusal", broker.deps, windowProving(PROOF).sign);
  expect(await tracedAfterEach("refused the run proof", [read, read, read, read])).toEqual([1, 1, 1, 2]);
});

test("a health that cannot be read leaves the default requests served, traced to the file once per outage", async () => {
  let healthy = false;
  const bodies: unknown[] = [];
  const fetchFn = (async (u: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(u)).pathname === "/health") {
      return healthy ? Response.json({ dispatch_request_lots: 1 }) : new Response("down", { status: 503 });
    }
    bodies.push(JSON.parse(init!.body as string));
    return defaultsOnly();
  }) as unknown as typeof fetch;
  const window = windowProving(PROOF);
  const read = async () => {
    const requests = await fetchDispatchRequests("sick-health", { endpoint: { url: "http://sick:1", token: null }, fetchFn }, window.sign);
    expect(requests.map((r) => r.id)).toEqual(["r1"]);
  };
  const recover = async () => {
    healthy = true;
    await read();
    healthy = false;
  };
  expect(await tracedAfterEach("/health cannot be read", [read, read, recover, read])).toEqual([1, 1, 1, 2]);
  expect(bodies[0]).toEqual({ project_key: "sick-health" });
  expect(window.signed).toHaveLength(1);
});

test("an unusable request that cannot be answered is traced once, and the others are still served", async () => {
  const fetchFn = (async (u: string | URL | Request) =>
    String(u).endsWith("/dispatch-request/resolve")
      ? new Response("down", { status: 500 })
      : Response.json({ requests: [{ id: "r1" }, { id: "stuck", lot_id: "" }] })) as unknown as typeof fetch;
  const read = async () => {
    const requests = await fetchDispatchRequests("k", { endpoint: { url: "http://stuck:1", token: null }, fetchFn });
    expect(requests.map((r) => r.id)).toEqual(["r1"]);
  };
  expect(await tracedAfterEach("dispatch request stuck could not be answered", [read, read])).toEqual([1, 1]);
});

const RUN = { runRef: "run", sign: () => ({}) };
const SCOPE = { groupId: "g", secret: "s" };

test.each<[string, string, (endpoint: BrokerEndpoint) => Promise<unknown>]>([
  ["fetchOperatorTrustHealth", "/health", (endpoint) => fetchOperatorTrustHealth(endpoint)],
  ["fetchAtomicDispatchCapability", "/health", (endpoint) => fetchAtomicDispatchCapability(endpoint)],
  ["requireContextResumeSupport", "/health", (endpoint) => requireContextResumeSupport(endpoint)],
  [
    "postContextTransaction",
    "/context/transaction",
    (endpoint) => postContextTransaction({ action: "reserve", depositId: "d", targetPeerId: "p" }, {}, { endpoint })
  ],
  [
    "postTileTelemetry",
    "/tile-telemetry",
    (endpoint) =>
      postTileTelemetry({ groupId: "g", deskSession: "t", launchHash: "h", signer: RUN, action: "stop" }, { endpoint })
  ],
  ["fetchOperatorInbox", "/operator-inbox", (endpoint) => fetchOperatorInbox(SCOPE, { endpoint })],
  [
    "purgeOperatorInbox",
    "/operator-inbox/purge",
    (endpoint) => purgeOperatorInbox({ ...SCOPE, sessionId: "i", scope: "session" }, { endpoint })
  ],
  [
    "replyOperatorInbox",
    "/operator-inbox/reply",
    (endpoint) => replyOperatorInbox({ ...SCOPE, run: RUN, messageId: 1, sentAt: "a", replyId: "r", text: "x" }, { endpoint })
  ],
  ["fetchGraphDrafts", "/graph-draft/list", (endpoint) => fetchGraphDrafts("k", { endpoint })],
  ["markGraphDraftOpened", "/graph-draft/open", (endpoint) => markGraphDraftOpened("d", { endpoint })],
  ["fetchDispatchRequests", "/dispatch-request/list", (endpoint) => fetchDispatchRequests("k", { endpoint })],
  [
    "resolveDispatchRequest",
    "/dispatch-request/resolve",
    (endpoint) => resolveDispatchRequest("r", { cards: [], note: "" }, { endpoint })
  ],
  ["fetchTilePeers", "/tile-peers", (endpoint) => fetchTilePeers({ ...SCOPE, deskSessions: ["a"] }, { endpoint })],
  ["sendAnnounce", "/announce", (endpoint) => sendAnnounce({ ...SCOPE, text: "t" }, { endpoint })]
])("%s follows no redirect and names the one it met", async (_name, path, call) => {
  const broker = redirectingBroker();
  try {
    const refusal = await call({ url: broker.url, token: "t" }).then(() => null, (e: unknown) => e);
    expect(broker.reached).toEqual([]);
    expect(refusal).toBeInstanceOf(BrokerRedirectRefusal);
    expect((refusal as BrokerRedirectRefusal).status).toBe(307);
    expect((refusal as Error).message).toBe(`${path}: the broker answered HTTP 307, a redirect the Deck does not follow`);
  } finally {
    broker.stop();
  }
});

test.each<[number, boolean]>([
  [299, false],
  [300, true],
  [399, true],
  [400, false]
])("a status %p is refused as a redirect: %p", async (status, refused) => {
  const fetchImpl = (async () => new Response(null, { status })) as unknown as typeof fetch;
  const outcome = await brokerFetch("http://x", "/p", {}, fetchImpl).then(
    (res) => res.status,
    (e: unknown) => (e instanceof BrokerRedirectRefusal ? "refused" : e)
  );
  expect(outcome).toBe(refused ? "refused" : status);
});

test("a redirect is refused without waiting for its body to be cancelled", async () => {
  const body = new ReadableStream({ cancel: () => new Promise<void>(() => {}) });
  const fetchImpl = (async () => new Response(body, { status: 302 })) as unknown as typeof fetch;
  const outcome = brokerFetch("http://x", "/p", {}, fetchImpl).then(() => null, (e: unknown) => e);
  expect(await reachedWithin(outcome, "the refusal", 2000)).toBeInstanceOf(BrokerRedirectRefusal);
});

test("a cancellation that fails is traced and the redirect stays the refusal", async () => {
  const body = new ReadableStream({ cancel: () => Promise.reject(new Error("cancel broke")) });
  const fetchImpl = (async () => new Response(body, { status: 302 })) as unknown as typeof fetch;
  let refusal: unknown;
  const counts = await tracedAfterEach("the refused answer body could not be cancelled", [
    async () => {
      refusal = await brokerFetch("http://x", "/p", {}, fetchImpl).then(() => null, (e: unknown) => e);
      await Bun.sleep(0);
    }
  ]);
  expect(refusal).toBeInstanceOf(BrokerRedirectRefusal);
  expect(counts).toEqual([1]);
});

test("the health probe counts a redirecting address as down and traces it", async () => {
  const broker = redirectingBroker();
  try {
    let alive: boolean | undefined;
    const counts = await tracedAfterEach("/health: the broker answered HTTP 307", [
      async () => {
        alive = await brokerHealthOk(broker.url);
      }
    ]);
    expect(alive).toBe(false);
    expect(broker.reached).toEqual([]);
    expect(counts).toEqual([1]);
  } finally {
    broker.stop();
  }
});

test("the health probe answers on a 2xx alone, and traces nothing of a broker that does not answer", async () => {
  const answering = (status: number) => (async () => new Response("{}", { status })) as unknown as typeof fetch;
  const silent = (async () => {
    throw new TypeError("connection refused");
  }) as unknown as typeof fetch;
  const seen: boolean[] = [];
  const counts = await tracedAfterEach("[broker]", [
    async () => {
      for (const fetchImpl of [answering(200), answering(503), silent]) seen.push(await brokerHealthOk("http://x", fetchImpl));
    }
  ]);
  expect(seen).toEqual([true, false, false]);
  expect(counts).toEqual([0]);
});

test("a Courrier reply meeting a redirect is sent once", async () => {
  const broker = redirectingBroker();
  try {
    const outcome = await replyToInboxEntryCore(
      {
        run: () => RUN,
        send: (run, entry, replyId, text) =>
          replyOperatorInbox(
            { ...SCOPE, run, messageId: entry.id, sentAt: entry.sentAt, replyId, text },
            { endpoint: { url: broker.url, token: null } }
          ),
        onError: () => {}
      },
      { id: 1, sentAt: "a" },
      "x"
    );
    expect(outcome).toBe("unavailable");
    expect(broker.received).toEqual(["POST /operator-inbox/reply"]);
  } finally {
    broker.stop();
  }
});

test("postContextTransaction POSTs the signed body with the bearer and returns the reserved attempt", async () => {
  const attemptId = "a".repeat(32);
  const seen: unknown[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    seen.push(url, init.method, (init.headers as Record<string, string>).Authorization, JSON.parse(init.body as string));
    return Response.json({ state: "reserved", attempt_id: attemptId });
  }) as unknown as typeof fetch;
  const outcome = await postContextTransaction(
    { action: "reserve", depositId: "d", targetPeerId: "p" },
    { signed: true },
    { endpoint: { url: "http://x", token: "t" }, fetchFn }
  );
  expect(outcome).toEqual({ attemptId });
  expect(seen).toEqual(["http://x/context/transaction", "POST", "Bearer t", { signed: true }]);
});

function indexFunctionBody(name: string): string {
  const source = readFileSync(join(import.meta.dir, "..", "desktop", "src", "main", "index.ts"), "utf-8");
  const start = source.indexOf(`async function ${name}(`);
  const returnTypeEnd = start < 0 ? -1 : source.indexOf("> {", start);
  if (returnTypeEnd < 0) throw new Error(`index.ts: the ${name} anchor is unavailable`);
  return extractBracedBody(source, returnTypeEnd + 2, true);
}

// Electron entrypoints cannot be imported under Bun.
test("the Deck's relaunch probes the loopback broker through brokerHealthOk", () => {
  const body = indexFunctionBody("startLoopbackBroker");
  expect(body.match(/isAlive:.*/g)).toEqual(["isAlive: brokerHealthOk,"]);
  expect(body).not.toMatch(/\bfetch\b/);
});

test("the banner's Start probes the loopback broker through brokerHealthOk", () => {
  const source = readFileSync(join(import.meta.dir, "..", "desktop", "src", "main", "index.ts"), "utf-8");
  const anchor = "const startBrokerFromBanner = createBrokerStart(";
  const start = source.indexOf(anchor);
  if (start < 0) throw new Error("index.ts: the startBrokerFromBanner anchor is unavailable");
  const body = extractParenBody(source, start + anchor.length - 1, true);
  expect(body.match(/isAlive:.*/g)).toEqual(["isAlive: () => brokerHealthOk(resolveBrokerEndpoint().url),"]);
  expect(body).not.toMatch(/\bfetch\b/);
});

test("the Deck's context transaction leaves through postContextTransaction, on the endpoint it was handed", () => {
  const body = indexFunctionBody("contextTransaction");
  expect(body.match(/\breturn\b.*/g)).toEqual(["return postContextTransaction(request, body, { endpoint })"]);
  expect(body).not.toMatch(/\bfetch\b|resolveBrokerEndpoint/);
});
