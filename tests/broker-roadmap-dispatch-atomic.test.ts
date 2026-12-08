// Faults are real SQLite triggers on the broker's own database: the broker carries no fault hook.

import { test, describe, expect, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildAuthProof,
  deriveInstanceRef,
  deriveOperatorId,
  generateCredential,
  INBOX_GATES,
  type InboxGate,
} from "../shared/approval.ts";
import { OPERATOR_INSTANCE_TOKEN, type AtomicDispatchCapability, type AtomicDispatchIntent, type RoadmapItem } from "../shared/types.ts";
import type { RoadmapLotExecutionStateResponse } from "../shared/roadmap-lot.ts";
import {
  LOT_EXECUTIONS_LOCAL_MAX,
  LOT_FRONTIER_MAX,
  canonicalLotFact,
  readWireLotFact,
  relateStarts,
  type LotFact,
  type LotStartFact,
} from "../shared/roadmap-lot-sync.ts";
import {
  FIXTURE_OPERATOR,
  FIXTURE_OPERATOR_ID,
  createNamedLot,
  deckAuthored,
  lotAuthored,
  mintRunCredential,
  registerAttestedInstance,
  runInboxProof,
  type NamedLot,
  type RunCredential,
  get,
  groupId,
  livePid,
  openBrokerDb,
  post,
  sha256Hex,
  startBroker,
  stopBroker,
  type TestBroker,
} from "./_helper.ts";
import { reachedWithin } from "./_bounded-await.ts";
import { COUNT_QUERIES_HEADER, QUERY_COUNT_HEADER } from "./_query-count.ts";

const otherOperator = generateCredential();
let broker: TestBroker;
let brokerId = "";

beforeAll(async () => {
  broker = await startBroker({}, { trustedOperators: [FIXTURE_OPERATOR.publicKey, otherOperator.publicKey] });
  const health = await get<{ atomic_dispatch: AtomicDispatchCapability }>(`${broker.url}/health`);
  brokerId = health.body.atomic_dispatch.broker_id;
});

afterAll(async () => {
  await stopBroker(broker);
});

let seq = 0;

interface Peer {
  peer_id: string;
  instance_token: string;
}

interface Scenario {
  group: { id: string; hash: string };
  project: string;
  lead: Peer;
  worker: Peer;
}

async function register(at: TestBroker, host: string, cwd: string, group: Scenario["group"]): Promise<Peer> {
  const res = await post<Peer>(`${at.url}/register`, {
    pid: livePid(),
    cwd,
    git_root: null,
    tty: null,
    summary: "",
    host,
    client_pid: 1,
    project_key: null,
    group_id: group.id,
    group_secret_hash: group.hash,
  });
  expect(res.status).toBe(200);
  return res.body;
}

async function scenario(at: TestBroker = broker): Promise<Scenario> {
  seq += 1;
  const secret = `atomic-dispatch-${seq}-${at.port}`;
  const group = { id: await groupId(secret), hash: await sha256Hex(secret) };
  return {
    group,
    project: `github.com/vocsap/atomic-${seq}-${at.port}`,
    lead: await register(at, `hl${seq}`, `/atomic/lead${seq}`, group),
    worker: await register(at, `hw${seq}`, `/atomic/worker${seq}`, group),
  };
}

async function card(s: Scenario, fields: Record<string, unknown> = {}, at: TestBroker = broker): Promise<RoadmapItem> {
  const res = await post<{ item: RoadmapItem }>(
    `${at.url}/roadmap/upsert`,
    deckAuthored({ project_key: s.project, title: `card ${s.project} ${Math.random()}`, status: "planned", ...fields }, "/roadmap/upsert")
  );
  expect(res.status).toBe(200);
  return res.body.item;
}

async function reread(s: Scenario, ids: string[], at: TestBroker = broker): Promise<RoadmapItem[]> {
  const res = await post<{ items: RoadmapItem[] }>(`${at.url}/roadmap/list`, { project_key: s.project });
  return ids.map((id) => res.body.items.find((i) => i.id === id)!);
}

function intentFor(s: Scenario, items: RoadmapItem[], over: Partial<AtomicDispatchIntent> = {}, id = brokerId): AtomicDispatchIntent {
  return {
    broker_id: id,
    operation_id: `${Date.now() + 60_000}:${crypto.randomUUID()}`,
    project_key: s.project,
    group_id: s.group.id,
    mode: "wave",
    target_kind: "lead",
    to_peer_id: s.lead.peer_id,
    members: items.map((i) => ({
      id: i.id,
      expected_content_rev: i.content_rev!,
      expected_dispatch_state_tag: i.dispatch_state_tag!,
    })),
    ...over,
  };
}

interface Reply {
  delivery?: string;
  operation_id?: string;
  reason?: string;
  message_id?: number;
  card_ids?: string[];
  code?: string;
  error?: string;
}

function dispatch(
  s: Scenario,
  action: "execute" | "resolve",
  intent: AtomicDispatchIntent,
  at: TestBroker = broker,
  hash: string | null = s.group.hash
): Promise<{ status: number; body: Reply }> {
  return post<Reply>(`${at.url}/roadmap/dispatch-atomic`, deckAuthored({ action, intent, group_secret_hash: hash }, "/roadmap/dispatch-atomic"));
}

function readDb<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
  const db = openBrokerDb(broker.dbPath, { readonly: true });
  try {
    return db.query(sql).all(...(params as never[])) as T[];
  } finally {
    db.close();
  }
}

function writeDb(...statements: string[]): void {
  const db = openBrokerDb(broker.dbPath);
  try {
    for (const sql of statements) db.run(sql);
  } finally {
    db.close();
  }
}

function messagesTo(token: string): { id: number; text: string; from_token: string }[] {
  return readDb("SELECT id, text, from_token FROM messages WHERE to_token = ? ORDER BY id", token);
}

function operations(group: string): { operation_id: string; result_json: string }[] {
  return readDb("SELECT operation_id, result_json FROM roadmap_dispatch_operations WHERE group_id = ?", group);
}

async function queuedWave(s: Scenario, count = 2): Promise<RoadmapItem[]> {
  const created: RoadmapItem[] = [];
  for (let n = 0; n < count; n++) created.push(await card(s, { status: n === 0 ? "idea" : "planned", queue: 1 }));
  // Queue order inside one rank is the card id, as the Deck derives it.
  return reread(s, created.map((c) => c.id).sort());
}

test("/health names the broker identity and the limits a client needs before its first request", async () => {
  const health = await get<{ atomic_dispatch: AtomicDispatchCapability }>(`${broker.url}/health`);
  expect(health.body.atomic_dispatch).toMatchObject({ version: 1, broker_id: brokerId });
  expect(health.body.atomic_dispatch.max_members).toBeGreaterThan(1);
  expect(health.body.atomic_dispatch.max_operation_ms).toBeGreaterThan(0);
});

test("a wave writes its cards, stores ONE message for the lead and records the sent result", async () => {
  const s = await scenario();
  const items = await queuedWave(s);
  const res = await dispatch(s, "execute", intentFor(s, items));
  expect(res.status).toBe(200);
  expect(res.body.delivery).toBe("sent");

  const after = await reread(s, items.map((i) => i.id));
  expect(after.map((i) => [i.status, i.queue])).toEqual([["planned", null], ["planned", null]]);

  const stored = messagesTo(s.lead.instance_token);
  expect(stored).toHaveLength(1);
  expect(stored[0]!.from_token).toBe("__deck__");
  expect(stored[0]!.id).toBe(res.body.message_id!);
  for (const i of items) expect(stored[0]!.text).toContain(i.id.slice(0, 8));
  expect(messagesTo(s.worker.instance_token)).toHaveLength(0);
  expect(operations(s.group.id)).toHaveLength(1);
});

test("replaying the same operation with a fresh proof returns the stored result and no second message", async () => {
  const s = await scenario();
  const items = await queuedWave(s);
  const intent = intentFor(s, items);
  const first = await dispatch(s, "execute", intent);
  const again = await dispatch(s, "execute", intent);
  expect(again.status).toBe(200);
  expect(again.body).toEqual(first.body);
  expect((await dispatch(s, "resolve", intent)).body).toEqual(first.body);
  expect(messagesTo(s.lead.instance_token)).toHaveLength(1);

  const different = await dispatch(s, "execute", { ...intent, to_peer_id: s.worker.peer_id });
  expect(different.status).toBe(409);
  expect(different.body.code).toBe("dispatch-operation-mismatch");
  expect(messagesTo(s.worker.instance_token)).toHaveLength(0);
});

test("a card a worker claimed is refused as card-locked to the lead, and goes to that worker itself", async () => {
  const s = await scenario();
  const [item] = await queuedWave(s, 1);
  const claim = await post<{ item: RoadmapItem }>(`${broker.url}/roadmap/upsert`, {
    project_key: s.project,
    id: item!.id,
    status: "in_progress",
    by: s.worker.peer_id,
    instance_token: s.worker.instance_token,
  });
  expect([claim.status, claim.body.item.locked]).toEqual([200, true]);
  const [claimed] = await reread(s, [item!.id]);

  const refused = await dispatch(s, "execute", intentFor(s, [claimed!]));
  expect([refused.status, refused.body.delivery, refused.body.reason, refused.body.card_ids]).toEqual([
    409,
    "not-sent",
    "card-locked",
    [item!.id],
  ]);
  expect([messagesTo(s.lead.instance_token), readDb("SELECT 1 FROM roadmap_lot_dispatched WHERE card_id = ?", item!.id)]).toEqual([[], []]);

  const toHolder = await dispatch(
    s,
    "execute",
    intentFor(s, [claimed!], { mode: "assign", target_kind: "assignee", to_peer_id: s.worker.peer_id })
  );
  expect(toHolder.body.delivery, JSON.stringify(toHolder.body)).toBe("sent");
});

test("an assignment reaches the chosen peer, moves the card to in_progress and claims no lock", async () => {
  const s = await scenario();
  const [item] = await queuedWave(s, 1);
  const intent = intentFor(s, [item!], { mode: "assign", target_kind: "assignee", to_peer_id: s.worker.peer_id });
  const res = await dispatch(s, "execute", intent);
  expect(res.body.delivery).toBe("sent");
  const [after] = await reread(s, [item!.id]);
  expect([after!.status, after!.queue, after!.locked]).toEqual(["in_progress", null, false]);
  expect(messagesTo(s.lead.instance_token)).toHaveLength(0);
  const stored = messagesTo(s.worker.instance_token);
  expect(stored).toHaveLength(1);
  expect(stored[0]!.text).toContain("assigned THIS roadmap item to you");
});

test("an assignment to a peer that is not there refuses and never falls back to the lead", async () => {
  const s = await scenario();
  const [item] = await queuedWave(s, 1);
  const intent = intentFor(s, [item!], { mode: "assign", target_kind: "assignee", to_peer_id: "nobody-here" });
  const res = await dispatch(s, "execute", intent);
  expect([res.status, res.body.reason]).toEqual([409, "no-target"]);
  expect(messagesTo(s.lead.instance_token)).toHaveLength(0);
  expect((await reread(s, [item!.id]))[0]!.queue).toBe(1);
});

test("a peer id active in two groups: each dispatch reaches the peer of its own group only", async () => {
  const a = await scenario();
  const secretB = `atomic-homonym-${seq}`;
  const groupB = { id: await groupId(secretB), hash: await sha256Hex(secretB) };
  const homonym = await register(broker, `hl${seq}`, `/atomic/lead${seq}`, groupB);
  const b: Scenario = { ...a, group: groupB, project: `${a.project}-b`, lead: homonym };
  expect(homonym.peer_id).toBe(a.lead.peer_id);
  expect(homonym.instance_token).not.toBe(a.lead.instance_token);

  const itemsA = await queuedWave(a);
  const itemsB = await queuedWave(b);
  expect((await dispatch(a, "execute", intentFor(a, itemsA))).body.delivery).toBe("sent");
  expect((await dispatch(b, "execute", intentFor(b, itemsB))).body.delivery).toBe("sent");

  const toA = messagesTo(a.lead.instance_token);
  const toB = messagesTo(homonym.instance_token);
  expect([toA.length, toB.length]).toEqual([1, 1]);
  for (const i of itemsA) {
    expect(toA[0]!.text).toContain(i.id.slice(0, 8));
    expect(toB[0]!.text).not.toContain(i.id.slice(0, 8));
  }
  for (const i of itemsB) {
    expect(toB[0]!.text).toContain(i.id.slice(0, 8));
    expect(toA[0]!.text).not.toContain(i.id.slice(0, 8));
  }
});

test("an echo that rewrites queue and lock with identical values moves rev, not the state tag or the dispatch", async () => {
  const s = await scenario();
  const items = await queuedWave(s);
  const revBefore = readDb<{ rev: number }>("SELECT rev FROM roadmap_items WHERE id = ?", items[0]!.id)[0]!.rev;
  writeDb(`UPDATE roadmap_items SET queue = queue, locked = locked, locked_by = locked_by, locked_group = locked_group WHERE id = '${items[0]!.id}'`);
  const revAfter = readDb<{ rev: number }>("SELECT rev FROM roadmap_items WHERE id = ?", items[0]!.id)[0]!.rev;
  expect(revAfter).toBeGreaterThan(revBefore);
  const [again] = await reread(s, [items[0]!.id]);
  expect(again!.dispatch_state_tag).toBe(items[0]!.dispatch_state_tag!);
  expect((await dispatch(s, "execute", intentFor(s, items))).body.delivery).toBe("sent");
});

type Refusal = [string, (s: Scenario, items: RoadmapItem[]) => Promise<AtomicDispatchIntent>, string, (items: RoadmapItem[]) => string[]];

const REFUSALS: Refusal[] = [
  [
    "a card whose content changed since it was read",
    async (s, items) => {
      await post(`${broker.url}/roadmap/upsert`, deckAuthored({ id: items[1]!.id, title: "renamed meanwhile" }, "/roadmap/upsert"));
      return intentFor(s, items);
    },
    "card-changed",
    (items) => [items[1]!.id],
  ],
  [
    "a card whose queue moved without a content change",
    async (s, items) => {
      writeDb(`UPDATE roadmap_items SET queue = 7 WHERE id = '${items[0]!.id}'`);
      return intentFor(s, items);
    },
    "card-changed",
    (items) => [items[0]!.id],
  ],
  [
    "a card whose lock owner changed without a content change",
    async (s, items) => {
      writeDb(`UPDATE roadmap_items SET locked_by_token = 'someone-else' WHERE id = '${items[1]!.id}'`);
      return intentFor(s, items);
    },
    "card-changed",
    (items) => [items[1]!.id],
  ],
  [
    "a card parked since it was read",
    async (s, items) => {
      writeDb(`UPDATE roadmap_items SET lock_parked_by = 'op', lock_parked_at = '2026-01-01 00:00:00' WHERE id = '${items[0]!.id}'`);
      return intentFor(s, items);
    },
    "card-changed",
    (items) => [items[0]!.id],
  ],
  [
    "a head wave that gained a card",
    async (s, items) => {
      await card(s, { queue: 1 });
      return intentFor(s, items);
    },
    "queue-changed",
    (items) => items.map((i) => i.id),
  ],
  [
    "a directive card queued in the head wave",
    async (s, items) => {
      const directive = await card(s, { kind: "directive", directive: "clear", status: "planned" });
      writeDb(`UPDATE roadmap_items SET queue = 1, lot_id = 'default' WHERE id = '${directive.id}'`);
      return intentFor(s, items);
    },
    "queue-changed",
    (items) => items.map((i) => i.id),
  ],
  [
    "a member that is done",
    async (s, items) => {
      const closed = await card(s, { status: "done" });
      return intentFor(s, [...items, closed]);
    },
    "ineligible",
    () => [],
  ],
  [
    "a member that is inactive",
    async (s, items) => {
      const sleeper = await card(s, { inactive: true });
      return intentFor(s, [...items, sleeper]);
    },
    "ineligible",
    () => [],
  ],
  [
    "a member that is a directive",
    async (s, items) => {
      const directive = await card(s, { kind: "directive", directive: "clear" });
      return intentFor(s, [...items, directive]);
    },
    "ineligible",
    () => [],
  ],
  [
    "a member of another project",
    async (s, items) => {
      const foreign = await card({ ...s, project: `${s.project}-other` });
      return intentFor(s, [...items, foreign]);
    },
    "ineligible",
    () => [],
  ],
  [
    "a target peer that is not active in the group",
    async (s, items) => intentFor(s, items, { to_peer_id: "ghost-peer" }),
    "no-target",
    () => [],
  ],
];

test.each(REFUSALS)("%s refuses with no card and no message effect", async (_name, build, reason, ids) => {
  const s = await scenario();
  const items = await queuedWave(s);
  const intent = await build(s, items);
  const snapshot = JSON.stringify(await reread(s, items.map((i) => i.id)));
  const res = await dispatch(s, "execute", intent);
  expect([res.status, res.body.delivery, res.body.reason]).toEqual([409, "not-sent", reason]);
  const expectedIds = ids(items);
  if (expectedIds.length > 0) expect(res.body.card_ids).toEqual(expectedIds);
  expect(JSON.stringify(await reread(s, items.map((i) => i.id)))).toBe(snapshot);
  expect(messagesTo(s.lead.instance_token)).toHaveLength(0);
  expect(messagesTo(s.worker.instance_token)).toHaveLength(0);
});

test("a wrong group secret, an unsigned author and a claimed peer author are refused before any effect", async () => {
  const s = await scenario();
  const items = await queuedWave(s);
  const intent = intentFor(s, items);
  const wrongSecret = await dispatch(s, "execute", intent, broker, await sha256Hex("not-the-secret"));
  expect(wrongSecret.status).toBe(401);
  const unsigned = await post<Reply>(`${broker.url}/roadmap/dispatch-atomic`, {
    by: "unregistered-fixture",
    action: "execute",
    intent,
    group_secret_hash: s.group.hash,
  });
  expect(unsigned.status).toBe(403);
  const claimed = await post<Reply>(`${broker.url}/roadmap/dispatch-atomic`, {
    by: s.lead.peer_id,
    action: "execute",
    intent,
    group_secret_hash: s.group.hash,
  });
  expect(claimed.status).toBe(401);
  expect((await reread(s, items.map((i) => i.id))).map((i) => i.queue)).toEqual([1, 1]);
  expect(messagesTo(s.lead.instance_token)).toHaveLength(0);
  expect(operations(s.group.id)).toHaveLength(0);
});

const FAULTS: [string, (s: Scenario, items: RoadmapItem[]) => string][] = [
  [
    "the second card write, after the first was written",
    (_s, items) => `CREATE TRIGGER inject_fault AFTER UPDATE ON roadmap_items WHEN NEW.id = '${items[1]!.id}' BEGIN SELECT RAISE(ABORT, 'injected'); END`,
  ],
  ["the message insert", () => "CREATE TRIGGER inject_fault BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'injected'); END"],
  [
    "the sent-result record, after the message was inserted",
    () =>
      `CREATE TRIGGER inject_fault BEFORE INSERT ON roadmap_dispatch_operations
         WHEN NEW.result_json LIKE '%"delivery":"sent"%' BEGIN SELECT RAISE(ABORT, 'injected'); END`,
  ],
];

test.each(FAULTS)("a fault at %s leaves no card, message or sent result and records write-failed", async (_name, trigger) => {
  const s = await scenario();
  const items = await queuedWave(s);
  const intent = intentFor(s, items);
  const snapshot = JSON.stringify(await reread(s, items.map((i) => i.id)));
  writeDb(trigger(s, items));
  try {
    const res = await dispatch(s, "execute", intent);
    expect([res.status, res.body.delivery, res.body.reason]).toEqual([409, "not-sent", "write-failed"]);
    expect(JSON.stringify(await reread(s, items.map((i) => i.id)))).toBe(snapshot);
    expect(messagesTo(s.lead.instance_token)).toHaveLength(0);
    expect(operations(s.group.id)).toHaveLength(1);
  } finally {
    writeDb("DROP TRIGGER IF EXISTS inject_fault");
  }
  const retried = await dispatch(s, "execute", intent);
  expect([retried.status, retried.body.reason]).toEqual([409, "write-failed"]);
  expect(messagesTo(s.lead.instance_token)).toHaveLength(0);
});

test("a failure that also stops the result from being kept answers an error and the same id runs later", async () => {
  const s = await scenario();
  const items = await queuedWave(s);
  const intent = intentFor(s, items);
  writeDb("CREATE TRIGGER inject_fault BEFORE INSERT ON roadmap_dispatch_operations BEGIN SELECT RAISE(ABORT, 'injected'); END");
  try {
    const res = await dispatch(s, "execute", intent);
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect((await reread(s, items.map((i) => i.id))).map((i) => i.queue)).toEqual([1, 1]);
    expect(messagesTo(s.lead.instance_token)).toHaveLength(0);
  } finally {
    writeDb("DROP TRIGGER IF EXISTS inject_fault");
  }
  expect((await dispatch(s, "execute", intent)).body.delivery).toBe("sent");
});

async function openLeadSocket(token: string): Promise<{ frames: { type: string; id: number; text: string }[]; ws: WebSocket }> {
  const frames: { type: string; id: number; text: string }[] = [];
  const ws = new WebSocket(broker.wsUrl);
  ws.addEventListener("message", (ev) => {
    const text = typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
    frames.push(JSON.parse(text));
  });
  await reachedWithin(
    new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ type: "auth", instance_token: token }));
        resolve();
      });
      ws.addEventListener("error", () => reject(new Error("ws error")));
    }),
    "lead websocket open"
  );
  return { frames, ws };
}

async function nextMessageFrame(frames: { type: string }[], from: number): Promise<number> {
  return reachedWithin(
    (async () => {
      for (;;) {
        const at = frames.findIndex((f, i) => i >= from && f.type === "message");
        if (at >= 0) return at;
        await Bun.sleep(10);
      }
    })(),
    "a message frame on the lead socket"
  );
}

test("no frame leaves for a rolled-back dispatch, and the committed one arrives with the stored message", async () => {
  const s = await scenario();
  const items = await queuedWave(s);
  const { frames, ws } = await openLeadSocket(s.lead.instance_token);
  try {
    writeDb(
      `CREATE TRIGGER inject_fault BEFORE INSERT ON roadmap_dispatch_operations
         WHEN NEW.result_json LIKE '%"delivery":"sent"%' BEGIN SELECT RAISE(ABORT, 'injected'); END`
    );
    try {
      const failed = await dispatch(s, "execute", intentFor(s, items));
      expect(failed.body.reason).toBe("write-failed");
    } finally {
      writeDb("DROP TRIGGER IF EXISTS inject_fault");
    }
    // The sentinel travels the same socket after the failed attempt: a frame
    // pushed from inside the rolled-back transaction would precede it.
    const sentinel = await post<{ sent: number }>(`${broker.url}/announce`, {
      group_id: s.group.id,
      group_secret_hash: s.group.hash,
      to_peer_id: s.lead.peer_id,
      text: "sentinel after the rolled-back dispatch",
    });
    expect(sentinel.body.sent).toBe(1);
    const first = await nextMessageFrame(frames, 0);
    expect(frames[first]!.text).toBe("sentinel after the rolled-back dispatch");

    const ok = await dispatch(s, "execute", intentFor(s, items));
    expect(ok.body.delivery).toBe("sent");
    const second = await nextMessageFrame(frames, first + 1);
    expect(frames[second]!.id).toBe(ok.body.message_id!);
    expect(frames[second]!.text).toBe(messagesTo(s.lead.instance_token).find((m) => m.id === ok.body.message_id)!.text);
    expect(operations(s.group.id).filter((o) => o.result_json.includes('"sent"'))).toHaveLength(1);
  } finally {
    ws.close();
  }
});

test("resolve of an unknown operation cancels it, and the delayed execute with that id acts on nothing", async () => {
  const s = await scenario();
  const items = await queuedWave(s);
  const intent = intentFor(s, items);
  const resolved = await dispatch(s, "resolve", intent);
  expect([resolved.status, resolved.body.delivery, resolved.body.reason]).toEqual([409, "not-sent", "cancelled-before-execution"]);
  const late = await dispatch(s, "execute", intent);
  expect([late.status, late.body.reason]).toEqual([409, "cancelled-before-execution"]);
  expect((await reread(s, items.map((i) => i.id))).map((i) => i.queue)).toEqual([1, 1]);
  expect(messagesTo(s.lead.instance_token)).toHaveLength(0);
});

test("an operation past its deadline cannot execute and an unknown one resolves to unknown expired", async () => {
  const s = await scenario();
  const items = await queuedWave(s);
  const intent = intentFor(s, items, { operation_id: `${Date.now() - 1}:${crypto.randomUUID()}` });
  const executed = await dispatch(s, "execute", intent);
  expect([executed.status, executed.body.code]).toEqual([409, "dispatch-operation-expired"]);
  const resolved = await dispatch(s, "resolve", intent);
  expect(resolved.status).toBe(200);
  expect(resolved.body).toEqual({ delivery: "unknown", operation_id: intent.operation_id, reason: "expired" });
  expect(messagesTo(s.lead.instance_token)).toHaveLength(0);
  expect(operations(s.group.id)).toHaveLength(0);
});

test("a reserved identity as the target is an invalid request, never a lookup", async () => {
  const s = await scenario();
  const items = await queuedWave(s);
  for (const reserved of ["operator", "deck"]) {
    const res = await dispatch(s, "execute", intentFor(s, items, { to_peer_id: reserved }));
    expect([reserved, res.status, res.body.code]).toEqual([reserved, 400, "dispatch-invalid-request"]);
  }
  expect(messagesTo(OPERATOR_INSTANCE_TOKEN)).toHaveLength(0);
  expect(operations(s.group.id)).toHaveLength(0);
});

test("a deadline beyond the advertised maximum and an intent with an unknown field are invalid requests", async () => {
  const s = await scenario();
  const items = await queuedWave(s);
  const far = await dispatch(s, "execute", intentFor(s, items, { operation_id: `${Date.now() + 3_600_000}:${crypto.randomUUID()}` }));
  expect([far.status, far.body.code]).toEqual([400, "dispatch-invalid-request"]);
  const extra = await dispatch(s, "execute", { ...intentFor(s, items), status: "done" } as AtomicDispatchIntent);
  expect([extra.status, extra.body.code]).toEqual([400, "dispatch-invalid-request"]);
});

function signedBy(operator: ReturnType<typeof generateCredential>, payload: Record<string, unknown>): Record<string, unknown> {
  const body = { ...payload, by: "deck", public_key: operator.publicKey };
  return {
    ...body,
    auth: buildAuthProof(operator.privateKey, body, { kind: "operator", operator_id: deriveOperatorId(operator.publicKey) }),
  };
}

test("another operator never reads this operator's result, even with the same operation id and intent", async () => {
  const s = await scenario();
  const items = await queuedWave(s);
  const intent = intentFor(s, items);
  const mine = await dispatch(s, "execute", intent);
  expect(mine.body.delivery).toBe("sent");
  const theirs = await post<Reply>(
    `${broker.url}/roadmap/dispatch-atomic`,
    signedBy(otherOperator, { route: "/roadmap/dispatch-atomic", action: "resolve", intent, group_secret_hash: s.group.hash })
  );
  expect([theirs.status, theirs.body.reason]).toEqual([409, "cancelled-before-execution"]);
  expect((await dispatch(s, "resolve", intent)).body).toEqual(mine.body);
  expect(messagesTo(s.lead.instance_token)).toHaveLength(1);
});

test("the result survives a broker restart on the same database, and another database refuses the identity", async () => {
  const first = await startBroker({}, { trustedOperators: [FIXTURE_OPERATOR.publicKey] });
  let second: TestBroker | null = null;
  try {
    const firstId = (await get<{ atomic_dispatch: AtomicDispatchCapability }>(`${first.url}/health`)).body.atomic_dispatch.broker_id;
    const s = await scenario(first);
    const created: RoadmapItem[] = [];
    for (let n = 0; n < 2; n++) created.push(await card(s, { queue: 1 }, first));
    const items = await reread(s, created.map((c) => c.id).sort(), first);
    const intent = intentFor(s, items, {}, firstId);
    const sent = await dispatch(s, "execute", intent, first);
    expect(sent.body.delivery).toBe("sent");

    first.proc.kill();
    await first.proc.exited;
    second = await startBroker({ CLAUDE_PEERS_DB: first.dbPath }, { trustedOperators: [FIXTURE_OPERATOR.publicKey] });
    const restarted = (await get<{ atomic_dispatch: AtomicDispatchCapability }>(`${second.url}/health`)).body.atomic_dispatch.broker_id;
    expect(restarted).toBe(firstId);
    const resolved = await dispatch(s, "resolve", intent, second);
    expect(resolved.body).toEqual(sent.body);

    const elsewhere = await dispatch(s, "execute", intent, broker);
    expect([elsewhere.status, elsewhere.body.code]).toEqual([409, "dispatch-broker-mismatch"]);
    expect(operations(s.group.id)).toHaveLength(0);
  } finally {
    if (second) await stopBroker(second);
    await stopBroker(first);
  }
}, 40_000);

test("a ranked card of a named lot is not part of the head wave", async () => {
  const s = await scenario();
  const items = await queuedWave(s);
  const named = await card(s, { status: "planned" });
  writeDb(`UPDATE roadmap_items SET lot_id = 'lot-named', queue = 1 WHERE id = '${named.id}'`);

  const res = await dispatch(s, "execute", intentFor(s, items));

  expect(res.body.delivery, JSON.stringify(res.body)).toBe("sent");
  expect(readDb("SELECT queue FROM roadmap_items WHERE id = ?", named.id)).toEqual([{ queue: 1 }]);
});

test("an intent naming no lot refuses a named lot's card, assigned or as a wave, and writes nothing", async () => {
  const s = await scenario();
  const named = await card(s, { status: "planned" });
  writeDb(`UPDATE roadmap_items SET lot_id = 'lot-named', queue = 4 WHERE id = '${named.id}'`);
  const [listed] = await reread(s, [named.id]);

  const res = await dispatch(
    s,
    "execute",
    intentFor(s, [listed!], { mode: "assign", target_kind: "assignee", to_peer_id: s.worker.peer_id })
  );

  expect([res.body.delivery, res.body.reason, res.body.card_ids]).toEqual(["not-sent", "ineligible", [named.id]]);
  const wave = await dispatch(s, "execute", intentFor(s, [listed!]));
  expect([wave.body.delivery, wave.body.reason, wave.body.card_ids]).toEqual(["not-sent", "ineligible", [named.id]]);
  expect(readDb("SELECT queue, status FROM roadmap_items WHERE id = ?", named.id)).toEqual([{ queue: 4, status: "planned" }]);
  expect([...messagesTo(s.worker.instance_token), ...messagesTo(s.lead.instance_token)]).toHaveLength(0);
});

describe("dispatching a named lot", () => {
  interface LotScenario extends Scenario {
    run: RunCredential;
    lot: NamedLot & { ids: string[] };
  }

  async function attested(run: RunCredential, project: string, cwd: string): Promise<Peer> {
    const res = await registerAttestedInstance(broker, run, "lot-host", cwd, { project_key: project });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  }

  /** An attested lead and worker, and a named lot holding one card per rank. */
  async function lotScenario(): Promise<LotScenario> {
    seq += 1;
    const secret = `atomic-lot-${seq}-${broker.port}`;
    const group = { id: await groupId(secret), hash: await sha256Hex(secret) };
    const project = `github.com/vocsap/atomic-lot-${seq}-${broker.port}`;
    const run = await mintRunCredential(broker, group, project);
    const lead = await attested(run, project, `/atomic/lot-lead${seq}`);
    const worker = await attested(run, project, `/atomic/lot-worker${seq}`);
    const lot = await createNamedLot(broker, project, "release", [{ title: "first" }, { title: "second" }]);
    lot.ids.forEach((id, n) => writeDb(`UPDATE roadmap_items SET queue = ${n + 1} WHERE id = '${id}'`));
    return { group, project, run, lead, worker, lot };
  }

  /** Sends the card of one rank as the operator's Deck signs it, to the lead unless told otherwise. */
  async function send(
    s: LotScenario,
    index: 0 | 1,
    epoch: number | null,
    over: Partial<AtomicDispatchIntent> = {},
    signed: { run_ref?: string } = { run_ref: s.run.run }
  ): Promise<{ status: number; body: Reply }> {
    const items = await reread(s, [s.lot.ids[index]!]);
    const lotId = s.lot.lotId;
    const lot = epoch === null ? { lot_id: lotId, epoch, closed_epoch: 0 } : { lot_id: lotId, epoch };
    const intent = intentFor(s, items, { lot, ...over });
    return post<Reply>(
      `${broker.url}/roadmap/dispatch-atomic`,
      deckAuthored({ action: "execute", intent, group_secret_hash: s.group.hash, ...signed }, "/roadmap/dispatch-atomic")
    );
  }

  const assignTo = (peer: Peer): Partial<AtomicDispatchIntent> => ({
    mode: "assign",
    target_kind: "assignee",
    to_peer_id: peer.peer_id,
  });
  const executions = (s: LotScenario) =>
    readDb("SELECT * FROM roadmap_lot_executions WHERE project_key = ? ORDER BY epoch", s.project);
  const sends = (s: LotScenario) =>
    readDb(
      "SELECT card_id, lot_id, epoch, mode, target_peer_id FROM roadmap_lot_dispatched WHERE project_key = ? ORDER BY rowid",
      s.project
    );
  const cardsOf = (s: LotScenario) =>
    s.lot.ids.map((id) => readDb("SELECT status, queue, lot_id, content_rev FROM roadmap_items WHERE id = ?", id)[0]);
  const traces = (s: LotScenario) => ({
    cards: cardsOf(s),
    executions: executions(s),
    sends: sends(s),
    messages: [...messagesTo(s.lead.instance_token), ...messagesTo(s.worker.instance_token)].length,
  });

  type Attempt = [string, () => Promise<{ body: Reply }>, string];
  async function expectRefused(attempts: Attempt[]): Promise<void> {
    for (const [name, attempt, reason] of attempts) {
      const res = await attempt();
      expect([name, res.body.delivery, res.body.reason]).toEqual([name, "not-sent", reason]);
    }
  }

  test("the capability says the broker reads a lot", async () => {
    const health = await get<{ atomic_dispatch: AtomicDispatchCapability }>(`${broker.url}/health`);
    expect([health.body.atomic_dispatch.version, health.body.atomic_dispatch.lots]).toEqual([1, 1]);
  });

  test("a start opens the execution on the target's binding, sends the lot's head wave and records it", async () => {
    const s = await lotScenario();
    await queuedWave(s);

    const res = await send(s, 0, null);

    expect(res.body.delivery, JSON.stringify(res.body)).toBe("sent");
    expect(executions(s)).toMatchObject([
      {
        lot_id: s.lot.lotId,
        epoch: 1,
        state: "running",
        operator_id: FIXTURE_OPERATOR_ID,
        group_id: s.group.id,
        run_ref: s.run.run,
        controller_ref: deriveInstanceRef(s.lead.instance_token),
        controller_peer_id: s.lead.peer_id,
      },
    ]);
    expect(cardsOf(s)[0]).toMatchObject({ status: "planned", queue: null, lot_id: s.lot.lotId });
    expect(cardsOf(s)[1]).toMatchObject({ queue: 2 });
    const first = { card_id: s.lot.ids[0], lot_id: s.lot.lotId, epoch: 1, mode: "wave", target_peer_id: s.lead.peer_id };
    expect(sends(s)).toEqual([first]);
    expect(messagesTo(s.lead.instance_token)).toHaveLength(1);

    const next = await send(s, 1, 1);
    expect(next.body.delivery, JSON.stringify(next.body)).toBe("sent");
    expect(sends(s)).toEqual([first, { ...first, card_id: s.lot.ids[1] }]);
    expect(executions(s)).toHaveLength(1);

    const claim = await post(`${broker.url}/roadmap/upsert`, {
      id: s.lot.ids[0],
      by: s.lead.peer_id,
      instance_token: s.lead.instance_token,
      status: "in_progress",
    });
    expect(claim.status, JSON.stringify(claim.body)).toBe(200);
  });

  test("a lot composed and ordered through its routes alone takes a start", async () => {
    const s = await lotScenario();
    const operator = async <T>(path: string, body: Record<string, unknown>): Promise<T> => {
      const res = await post<T>(`${broker.url}${path}`, await lotAuthored(broker, path, { project_key: s.project, ...body }));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body;
    };
    const { lot } = await operator<{ lot: { id: string } }>("/roadmap/lot/create", { name: "composed" });
    const ids = [(await card(s)).id, (await card(s)).id];
    await operator("/roadmap/lot/move", { ids, from: null, to: lot.id });
    const { queue_rev } = await operator<{ queue_rev: number }>("/roadmap/lot/execution/state", { lot_id: lot.id });
    await operator("/roadmap/lot/order", {
      lot_id: lot.id,
      waves: ids.map((id) => [id]),
      expected_queue_rev: queue_rev,
    });
    const composed: LotScenario = { ...s, lot: { projectKey: s.project, lotId: lot.id, ids } };

    const res = await send(composed, 0, null);

    expect(res.body.delivery, JSON.stringify(res.body)).toBe("sent");
    expect(messagesTo(s.lead.instance_token)).toHaveLength(1);
    expect(cardsOf(composed)).toMatchObject([
      { queue: null, lot_id: lot.id },
      { queue: 2, lot_id: lot.id },
    ]);
  });

  test("a start with no provable controller, no signed run or no open epoch writes nothing", async () => {
    const s = await lotScenario();
    const bare = await register(broker, "lot-bare", `/atomic/lot-bare${seq}`, s.group);
    const otherRun = await mintRunCredential(broker, s.group, s.project);
    const far = await attested(otherRun, s.project, `/atomic/lot-far${seq}`);
    const before = traces(s);

    await expectRefused([
      ["an unattested target", () => send(s, 0, null, { to_peer_id: bare.peer_id }), "lot_execution_controller"],
      ["a target of another run", () => send(s, 0, null, { to_peer_id: far.peer_id }), "lot_execution_controller"],
      ["no signed run", () => send(s, 0, null, {}, {}), "lot_execution_controller"],
      ["another signed run", () => send(s, 0, null, {}, { run_ref: otherRun.run }), "lot_execution_controller"],
      ["the only active session", () => send(s, 0, null, { target_kind: "sole-active-fallback" }), "lot_execution_controller"],
      ["an assignment", () => send(s, 0, null, assignTo(s.worker)), "lot_execution_controller"],
      ["an epoch nobody opened", () => send(s, 0, 1), "lot_execution_not_started"],
    ]);

    expect(traces(s)).toEqual(before);
  });

  test("an open execution takes a send from its run, under its epoch, to its controller only", async () => {
    const s = await lotScenario();
    expect((await send(s, 0, null)).body.delivery).toBe("sent");
    const second = await attested(s.run, s.project, `/atomic/lot-second${seq}`);
    const otherRun = await mintRunCredential(broker, s.group, s.project);
    const before = traces(s);

    await expectRefused([
      ["a later epoch", () => send(s, 1, 2), "lot_execution_stale"],
      ["a second lead", () => send(s, 1, 1, { to_peer_id: second.peer_id }), "lot_execution_held"],
      ["an assignment to a worker", () => send(s, 1, 1, assignTo(s.worker)), "lot_execution_held"],
      ["another run", () => send(s, 1, 1, {}, { run_ref: otherRun.run }), "lot_execution_held"],
      ["a second start", () => send(s, 1, null), "lot_execution_held"],
    ]);
    expect(traces(s)).toEqual(before);

    const assigned = await send(s, 1, 1, assignTo(s.lead));
    expect(assigned.body.delivery, JSON.stringify(assigned.body)).toBe("sent");
    expect(cardsOf(s)[1]).toMatchObject({ status: "in_progress", queue: null });
    expect(sends(s)[1]).toMatchObject({ epoch: 1, mode: "assign" });
  });

  test("a send naming the epoch an execution left behind reaches nothing", async () => {
    const s = await lotScenario();
    expect((await send(s, 0, null)).body.delivery).toBe("sent");
    writeDb(`UPDATE roadmap_lot_executions SET epoch = 2 WHERE project_key = '${s.project}'`);
    const before = traces(s);

    await expectRefused([["the epoch left behind", () => send(s, 1, 1), "lot_execution_stale"]]);

    expect(traces(s)).toEqual(before);
  });

  test("an interruption found by a dispatch stays recorded after the refusal", async () => {
    const s = await lotScenario();
    expect((await send(s, 0, null)).body.delivery).toBe("sent");
    writeDb(
      `UPDATE approval_session_tokens SET revoked_at = '${new Date().toISOString()}' WHERE token_id = '${s.run.tokenId}'`
    );

    await expectRefused([["a send after the run ended", () => send(s, 1, 1), "lot_execution_interrupted"]]);

    expect(executions(s)).toMatchObject([{ state: "interrupted", interrupted_reason: "run-ended" }]);
    expect(sends(s)).toHaveLength(1);
  });

  test("a start whose message cannot be stored leaves no execution and no send", async () => {
    const s = await lotScenario();
    const before = traces(s);
    writeDb(
      `CREATE TRIGGER inject_fault BEFORE INSERT ON messages WHEN NEW.to_token = '${s.lead.instance_token}' BEGIN SELECT RAISE(ABORT, 'injected'); END`
    );
    try {
      await expectRefused([["a start under a failing message store", () => send(s, 0, null), "write-failed"]]);
    } finally {
      writeDb("DROP TRIGGER inject_fault");
    }
    expect(traces(s)).toEqual(before);
  });

  test("a closed lot takes no send", async () => {
    const s = await lotScenario();
    writeDb(`UPDATE roadmap_lots SET closed_at = '${new Date().toISOString()}' WHERE project_key = '${s.project}'`);
    const before = traces(s);

    await expectRefused([["a start on a closed lot", () => send(s, 0, null), "ineligible"]]);

    expect(traces(s)).toEqual(before);
  });

  describe("the execution routes and the send registry", () => {
    type RouteReply = Record<string, unknown> & { error?: string };

    const route = async (name: string, body: Record<string, unknown>) => {
      const path = `/roadmap/lot/execution/${name}`;
      const signed = name === "state" || name === "grant" ? deckAuthored(body, path) : await lotAuthored(broker, path, body);
      return post<RouteReply>(`${broker.url}${path}`, signed);
    };
    const named = (s: LotScenario) => ({ project_key: s.project, lot_id: s.lot.lotId });
    const stateOf = async (s: LotScenario) => {
      const res = await route("state", named(s));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body as unknown as RoadmapLotExecutionStateResponse;
    };
    const resumeBody = (s: LotScenario, to: Peer, run: RunCredential, epoch: number) => ({
      ...named(s),
      broker_id: brokerId,
      expected_epoch: epoch,
      to_peer_id: to.peer_id,
      group_id: s.group.id,
      group_secret_hash: s.group.hash,
      run_ref: run.run,
    });
    const close = (s: LotScenario, epoch: number, extra: Record<string, unknown> = {}) =>
      route("close", { ...named(s), expected_epoch: epoch, ...extra });
    const removeSend = (s: LotScenario, index: 0 | 1, epoch: number) =>
      route("remove-send", { ...named(s), expected_epoch: epoch, card_id: s.lot.ids[index] });
    const registry = (s: LotScenario) =>
      readDb<{ card_id: string; epoch: number; settled_as: string | null; claimed_at: string | null }>(
        "SELECT card_id, epoch, settled_as, claimed_at FROM roadmap_lot_dispatched WHERE project_key = ? ORDER BY rowid",
        s.project
      );
    const settlements = (s: LotScenario) => registry(s).map((r) => r.settled_as);
    const endRun = (run: RunCredential) =>
      writeDb(
        `UPDATE approval_session_tokens SET revoked_at = '${new Date().toISOString()}' WHERE token_id = '${run.tokenId}'`
      );
    const asPeer = (peer: Peer, id: string, fields: Record<string, unknown>) =>
      post<RouteReply>(`${broker.url}/roadmap/upsert`, {
        id,
        by: peer.peer_id,
        instance_token: peer.instance_token,
        ...fields,
      });
    const asOperator = (id: string, fields: Record<string, unknown>) =>
      post<RouteReply>(`${broker.url}/roadmap/upsert`, deckAuthored({ id, ...fields }, "/roadmap/upsert"));
    async function ok(pending: Promise<{ status: number; body: unknown }>): Promise<void> {
      const res = await pending;
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }

    /** A lot whose first card was sent to its lead under epoch 1. */
    async function started(): Promise<LotScenario> {
      const s = await lotScenario();
      const res = await send(s, 0, null);
      expect(res.body.delivery, JSON.stringify(res.body)).toBe("sent");
      return s;
    }

    /** The next window of the operator: a new run and the lead it attests. */
    async function nextWindow(s: LotScenario): Promise<{ run: RunCredential; lead: Peer }> {
      const run = await mintRunCredential(broker, s.group, s.project);
      return { run, lead: await attested(run, s.project, `/atomic/lot-next${++seq}`) };
    }

    test("state shows the execution without its run, the open sends and the ranked cards", async () => {
      const s = await started();

      const view = await stateOf(s);

      const [execution] = readDb<{ controller_ref: string }>(
        "SELECT controller_ref FROM roadmap_lot_executions WHERE project_key = ?",
        s.project
      );
      expect(JSON.stringify(view)).not.toContain(s.run.run);
      expect(JSON.stringify(view)).not.toContain(execution!.controller_ref);
      expect(view.execution).toEqual({
        epoch: 1,
        state: "running",
        group_id: s.group.id,
        controller_peer_id: s.lead.peer_id,
        started_at: expect.any(String),
        interrupted_at: null,
        interrupted_reason: null,
        own: true,
        held_by_window: false,
      });
      expect(view.closed_epoch).toBe(0);
      expect(view.open_sends).toEqual([
        {
          card_id: s.lot.ids[0]!,
          epoch: 1,
          mode: "wave",
          target_peer_id: s.lead.peer_id,
          sent_at: expect.any(String),
          claimed_at: null,
          own: true,
        },
      ]);
      const [ranked] = await reread(s, [s.lot.ids[1]!]);
      expect(view.queue).toEqual([
        { card_id: ranked!.id, queue: 2, content_rev: ranked!.content_rev!, dispatch_state_tag: ranked!.dispatch_state_tag! },
      ]);

      const theirs = await post<RoadmapLotExecutionStateResponse>(
        `${broker.url}/roadmap/lot/execution/state`,
        signedBy(otherOperator, named(s))
      );
      expect([theirs.body.execution?.own, theirs.body.open_sends[0]?.own]).toEqual([false, false]);
    });

    test("state says a window holds the execution only on that run's own proof", async () => {
      const s = await started();
      const proofOf = (run: RunCredential, signed: Record<string, unknown> = named(s), gate: InboxGate = INBOX_GATES.lotExecutionState) =>
        runInboxProof(run, signed, gate);
      const held = async (fields: Record<string, unknown>) => {
        const res = await route("state", { ...named(s), ...fields });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return (res.body as unknown as RoadmapLotExecutionStateResponse).execution!.held_by_window;
      };
      const otherRun = await mintRunCredential(broker, s.group, s.project);
      const holder = { run_ref: s.run.run, group_id: s.group.id };

      expect(await held({ window_auth: proofOf(s.run) })).toBe(true);
      expect(await held({}), "no proof").toBe(false);
      expect(await held(holder), "the holder's identifiers, signed by the same operator").toBe(false);
      expect(await held({ ...holder, window_auth: proofOf(otherRun) }), "another window of the operator").toBe(false);

      for (const [name, window_auth] of [
        ["a proof for another door", proofOf(s.run, named(s), INBOX_GATES.dispatchRequestList)],
        ["a proof of another lot", proofOf(s.run, { ...named(s), lot_id: "elsewhere" })],
        ["no proof at all", "holder"],
      ] as const) {
        const res = await route("state", { ...named(s), window_auth });
        expect([name, res.status, res.body.code]).toEqual([name, 401, "lot_execution_unproven"]);
      }

      const theirs = await post<RoadmapLotExecutionStateResponse>(
        `${broker.url}/roadmap/lot/execution/state`,
        signedBy(otherOperator, { ...named(s), window_auth: proofOf(s.run) })
      );
      expect(theirs.body.execution?.held_by_window).toBe(false);
    });

    test("state refuses a run proof of another project, under the same operator, group and run", async () => {
      const s = await started();
      const other = await mintRunCredential(broker, s.group, `${s.project}-elsewhere`);
      writeDb(`UPDATE roadmap_lot_executions SET run_ref = '${other.run}' WHERE project_key = '${s.project}'`);

      const res = await route("state", {
        ...named(s),
        window_auth: runInboxProof(other, named(s), INBOX_GATES.lotExecutionState),
      });

      expect([res.status, res.body.code, res.body.execution]).toEqual([403, "lot_execution_unproven", undefined]);
    });

    test("state records an interruption already due", async () => {
      const s = await started();
      endRun(s.run);

      expect((await stateOf(s)).execution).toMatchObject({ state: "interrupted", interrupted_reason: "run-ended" });
    });

    test("every execution route refuses a session that is not the operator", async () => {
      const s = await started();
      const before = traces(s);
      for (const name of ["state", "resume", "close", "remove-send"]) {
        const res = await post<RouteReply>(`${broker.url}/roadmap/lot/execution/${name}`, {
          ...resumeBody(s, s.lead, s.run, 1),
          card_id: s.lot.ids[0],
          confirm_card_ids: [s.lot.ids[0]],
          by: s.lead.peer_id,
          instance_token: s.lead.instance_token,
        });
        expect([name, res.status]).toEqual([name, 403]);
      }
      expect(traces(s)).toEqual(before);
    });

    test("a gesture on an execution signs its route and its broker, or leaves the execution as it was", async () => {
      const s = await started();
      const before = traces(s);
      const { broker_id: _own, ...resume } = resumeBody(s, s.lead, s.run, 1);
      const bodies: [string, Record<string, unknown>][] = [
        ["resume", resume],
        ["close", { ...named(s), expected_epoch: 1, confirm_card_ids: [s.lot.ids[0]] }],
        ["remove-send", { ...named(s), expected_epoch: 1, card_id: s.lot.ids[0] }],
        ["confirm-branch", { ...named(s), digest: "0".repeat(64) }],
      ];
      for (const [name, body] of bodies) {
        const path = `/roadmap/lot/execution/${name}`;
        const refused: unknown[] = [];
        for (const binding of [
          { broker_id: brokerId },
          { route: "/roadmap/lot/execution/state", broker_id: brokerId },
          { route: path },
          { route: path, broker_id: "another-broker-01" },
        ]) {
          const res = await post<RouteReply>(`${broker.url}${path}`, deckAuthored({ ...body, ...binding }));
          refused.push([res.status, res.body.code]);
        }
        expect([name, ...refused]).toEqual([
          name,
          [400, "lot_invalid_request"],
          [403, "lot_unauthorized"],
          [400, "lot_invalid_request"],
          [409, "lot_broker_mismatch"],
        ]);
      }
      expect(traces(s)).toEqual(before);
    });

    test("a proof signed for one route creates and closes no lot at another", async () => {
      const s = await lotScenario();
      const stored = () => readDb("SELECT id, name, closed_at FROM roadmap_lots WHERE project_key = ? ORDER BY id", s.project);
      const before = stored();
      const lot = { project_key: s.project, lot_id: s.lot.lotId };
      const traces = () =>
        readFileSync(join(broker.tmpDir, "logs", "broker.log"), "utf8").split("/roadmap/lot/close: refused (403 lot_unauthorized)").length;
      const traced = traces();

      for (const [signed, posted, body] of [
        ["rename", "close", { ...lot, name: "renamed" }],
        ["rename", "create", { ...lot, name: "replayed" }],
        ["order", "close", { ...lot, waves: [], expected_queue_rev: 0 }],
        ["execution/state", "close", lot],
      ] as const) {
        const proof = await lotAuthored(broker, `/roadmap/lot/${signed}`, body);
        const res = await post<RouteReply>(`${broker.url}/roadmap/lot/${posted}`, proof);
        expect([signed, posted, res.status, res.body.code]).toEqual([signed, posted, 403, "lot_unauthorized"]);
      }
      // A read of the execution state signs no route at all.
      const read = await post<RouteReply>(`${broker.url}/roadmap/lot/close`, deckAuthored(lot));

      expect([read.status, read.body.code]).toEqual([400, "lot_invalid_request"]);
      expect(stored()).toEqual(before);
      expect(traces(), "each refusal of another route is traced").toBe(traced + 3);
    });

    test("a proof signed for a resume closes no execution", async () => {
      const s = await started();
      // No send left open: a close taken on this proof would go through.
      await ok(asOperator(s.lot.ids[0]!, { status: "done" }));
      const resume = await lotAuthored(broker, "/roadmap/lot/execution/resume", resumeBody(s, s.lead, s.run, 1));

      const res = await post<RouteReply>(`${broker.url}/roadmap/lot/execution/close`, resume);

      expect([res.status, res.body.code]).toEqual([403, "lot_unauthorized"]);
      expect(executions(s)).toMatchObject([{ epoch: 1, state: "running" }]);
    });

    test("resume hands an interrupted lot to the next window's lead, and sends nothing", async () => {
      const s = await started();
      endRun(s.run);
      const next = await nextWindow(s);
      const before = { cards: cardsOf(s), sends: sends(s), messages: messagesTo(next.lead.instance_token).length };

      const res = await route("resume", resumeBody(s, next.lead, next.run, 1));

      expect([res.status, res.body], JSON.stringify(res.body)).toEqual([200, { lot_id: s.lot.lotId, epoch: 2 }]);
      expect(executions(s)).toMatchObject([
        { epoch: 1, state: "closed" },
        {
          epoch: 2,
          state: "running",
          run_ref: next.run.run,
          controller_ref: deriveInstanceRef(next.lead.instance_token),
          controller_peer_id: next.lead.peer_id,
        },
      ]);
      expect({ cards: cardsOf(s), sends: sends(s), messages: messagesTo(next.lead.instance_token).length }).toEqual(before);
      expect((await stateOf(s)).open_sends.map((o) => o.epoch)).toEqual([1]);

      const nextScenario = { ...s, run: next.run, lead: next.lead };
      await expectRefused([["the epoch left behind", () => send(nextScenario, 1, 1), "lot_execution_stale"]]);
      expect((await send(nextScenario, 1, 2)).body.delivery).toBe("sent");
    });

    test("a refused resume changes nothing", async () => {
      const s = await started();
      const next = await nextWindow(s);
      const running = await route("resume", resumeBody(s, next.lead, next.run, 1));
      expect([running.status, running.body.error?.split(":")[0]]).toEqual([409, "lot_execution_held"]);
      endRun(s.run);
      await stateOf(s);
      const bare = await register(broker, "lot-bare", `/atomic/lot-bare${++seq}`, s.group);
      const before = traces(s);
      const good = resumeBody(s, next.lead, next.run, 1);
      const attempts: [string, Record<string, unknown>, number, string][] = [
        ["another epoch", { ...good, expected_epoch: 2 }, 409, "lot_execution_stale"],
        ["an unattested lead", { ...good, to_peer_id: bare.peer_id }, 403, "lot_execution_controller"],
        ["another signed run", { ...good, run_ref: s.run.run }, 403, "lot_execution_controller"],
        ["nobody", { ...good, to_peer_id: "nobody-here" }, 403, "lot_execution_controller"],
        ["the operator sentinel", { ...good, to_peer_id: "operator" }, 403, "lot_execution_controller"],
        ["no epoch", { ...good, expected_epoch: undefined }, 400, "expected_epoch"],
        ["a text epoch", { ...good, expected_epoch: "1" }, 400, "expected_epoch"],
        ["an unsafe epoch", { ...good, expected_epoch: 2 ** 60 }, 400, "expected_epoch"],
        ["a wrong group secret", { ...good, group_secret_hash: "0".repeat(64) }, 401, "group_secret_hash mismatch"],
        ["an unknown lot", { ...good, lot_id: "nowhere" }, 404, "unknown lot"],
      ];
      for (const [name, body, status, error] of attempts) {
        const res = await route("resume", body);
        expect([name, res.status, res.body.error?.includes(error)], res.body.error).toEqual([name, status, true]);
      }
      const theirs = await post<RouteReply>(`${broker.url}/roadmap/lot/execution/resume`, signedBy(otherOperator, { route: "/roadmap/lot/execution/resume", ...good }));
      expect([theirs.status, theirs.body.error?.split(":")[0]]).toEqual([409, "lot_execution_interrupted"]);
      expect(traces(s)).toEqual(before);
    });

    test("a resume that cannot open the next epoch leaves the interrupted one open", async () => {
      const s = await started();
      endRun(s.run);
      await stateOf(s);
      const next = await nextWindow(s);
      writeDb(
        `CREATE TRIGGER inject_fault BEFORE INSERT ON roadmap_lot_executions WHEN NEW.project_key = '${s.project}' BEGIN SELECT RAISE(ABORT, 'injected'); END`
      );
      try {
        expect((await route("resume", resumeBody(s, next.lead, next.run, 1))).status).toBe(500);
      } finally {
        writeDb("DROP TRIGGER inject_fault");
      }
      expect(executions(s)).toMatchObject([{ epoch: 1, state: "interrupted" }]);
    });

    test("close is refused while a send is open, and settles every one once confirmed", async () => {
      const s = await started();

      const seen = { confirm_card_ids: [s.lot.ids[0]] };

      const refused = await close(s, 1);
      expect([refused.status, refused.body.code, refused.body.open_card_ids]).toEqual([
        409,
        "lot_execution_open_sends",
        [s.lot.ids[0]],
      ]);
      expect([executions(s)[0], settlements(s)]).toMatchObject([{ state: "running" }, [null]]);
      for (const [extra, epoch, status, code] of [
        [{ confirm_card_ids: "yes" }, 1, 400, "lot_invalid_request"],
        [{ confirm_card_ids: [1] }, 1, 400, "lot_invalid_request"],
        [{ confirm_card_ids: [] }, 1, 409, "lot_execution_open_sends"],
        [{ confirm_card_ids: [s.lot.ids[1]] }, 1, 409, "lot_execution_open_sends"],
        [{ confirm_card_ids: s.lot.ids }, 1, 409, "lot_execution_open_sends"],
        [seen, 2, 409, "lot_execution_stale"],
      ] as const) {
        const res = await close(s, epoch, extra);
        expect([extra, res.status, res.body.code]).toEqual([extra, status, code]);
      }
      const theirs = await post<RouteReply>(
        `${broker.url}/roadmap/lot/execution/close`,
        signedBy(otherOperator, { ...named(s), route: "/roadmap/lot/execution/close", broker_id: brokerId, expected_epoch: 1, ...seen })
      );
      expect([theirs.status, theirs.body.code]).toEqual([409, "lot_execution_held"]);
      expect([executions(s)[0], settlements(s)]).toMatchObject([{ state: "running" }, [null]]);

      const closed = await close(s, 1, seen);

      expect([closed.status, closed.body]).toEqual([200, { lot_id: s.lot.lotId, epoch: 1, settled: [s.lot.ids[0]] }]);
      expect(executions(s)).toMatchObject([{ epoch: 1, state: "closed" }]);
      expect(settlements(s)).toEqual(["closed"]);
      const view = await stateOf(s);
      expect([view.execution, view.closed_epoch, view.open_sends]).toEqual([null, 1, []]);
      const replayed = await close(s, 1, seen);
      expect([replayed.status, replayed.body.code]).toEqual([409, "lot_execution_not_started"]);
    });

    test("a confirmation settles no send that appeared after the operator read the open ones", async () => {
      const s = await started();
      const refused = await close(s, 1);
      expect((await send(s, 1, 1)).body.delivery).toBe("sent");

      const late = await close(s, 1, { confirm_card_ids: refused.body.open_card_ids });

      expect([late.status, late.body.code, [...(late.body.open_card_ids as string[])].sort()]).toEqual([
        409,
        "lot_execution_open_sends",
        [...s.lot.ids].sort(),
      ]);
      expect([executions(s)[0], settlements(s)]).toMatchObject([{ state: "running" }, [null, null]]);
      await ok(close(s, 1, { confirm_card_ids: late.body.open_card_ids }));
      expect(settlements(s)).toEqual(["closed", "closed"]);
    });

    test("a confirmation naming a send settled since it was read is refused, though none is open", async () => {
      const s = await started();
      const refused = await close(s, 1);
      await ok(asPeer(s.lead, s.lot.ids[0]!, { status: "done" }));

      const late = await close(s, 1, { confirm_card_ids: refused.body.open_card_ids });

      expect([late.status, late.body.code, late.body.open_card_ids]).toEqual([409, "lot_execution_open_sends", []]);
      expect(executions(s)).toMatchObject([{ state: "running" }]);
      await ok(close(s, 1, { confirm_card_ids: [] }));
    });

    test("a lot being processed, or still waiting on a send, is neither ordered nor closed", async () => {
      const s = await started();
      const lotRoute = async (name: "order" | "close") =>
        post<RouteReply>(
          `${broker.url}/roadmap/lot/${name}`,
          await lotAuthored(broker, `/roadmap/lot/${name}`, { ...named(s), waves: [[s.lot.ids[1]]], expected_queue_rev: 0 })
        );
      const refusals = async () => {
        const out: [number, unknown][] = [];
        for (const name of ["order", "close"] as const) {
          const res = await lotRoute(name);
          out.push([res.status, res.body.code]);
        }
        return out;
      };
      const before = traces(s);

      expect(await refusals()).toEqual([
        [409, "lot_execution_held"],
        [409, "lot_execution_held"],
      ]);
      endRun(s.run);
      expect(await refusals()).toEqual([
        [409, "lot_execution_interrupted"],
        [409, "lot_execution_interrupted"],
      ]);
      expect({ ...traces(s), executions: null }).toEqual({ ...before, executions: null });

      writeDb(`UPDATE roadmap_lot_executions SET state = 'closed' WHERE project_key = '${s.project}'`);
      const waiting = await lotRoute("close");
      expect([waiting.status, waiting.body.code, waiting.body.open_card_ids]).toEqual([
        409,
        "lot_open_send",
        [s.lot.ids[0]],
      ]);
      expect(readDb("SELECT closed_at FROM roadmap_lots WHERE project_key = ?", s.project)).toEqual([{ closed_at: null }]);
      expect(cardsOf(s)).toEqual(before.cards);
    });

    test("close needs no confirmation once every sent card is closed", async () => {
      const s = await started();
      await ok(asPeer(s.lead, s.lot.ids[0]!, { status: "done" }));

      await ok(close(s, 1));
    });

    test("a start signed before a close reaches nothing after it, and one signed since starts", async () => {
      const s = await lotScenario();
      // Signed on the second card, which becomes the head wave once the first is sent.
      const items = await reread(s, [s.lot.ids[1]!]);
      const signedEarlier = intentFor(s, items, { lot: { lot_id: s.lot.lotId, epoch: null, closed_epoch: 0 } });
      expect((await send(s, 0, null)).body.delivery).toBe("sent");
      await ok(close(s, 1, { confirm_card_ids: [s.lot.ids[0]] }));
      const before = traces(s);

      const res = await post<Reply>(
        `${broker.url}/roadmap/dispatch-atomic`,
        deckAuthored({ action: "execute", intent: signedEarlier, group_secret_hash: s.group.hash, run_ref: s.run.run }, "/roadmap/dispatch-atomic")
      );

      expect([res.body.delivery, res.body.reason], JSON.stringify(res.body)).toEqual(["not-sent", "lot_execution_stale"]);
      expect(traces(s)).toEqual(before);
      const current = await send(s, 1, null, { lot: { lot_id: s.lot.lotId, epoch: null, closed_epoch: 1 } });
      expect(current.body.delivery, JSON.stringify(current.body)).toBe("sent");
      expect(executions(s)).toMatchObject([{ epoch: 1 }, { epoch: 2, state: "running" }]);
    });

    test("a closed card settles its send for good", async () => {
      for (const status of ["done", "archived"]) {
        const s = await started();
        await ok(asPeer(s.lead, s.lot.ids[0]!, { status }));
        expect([status, settlements(s)]).toEqual([status, ["card_closed"]]);
        await ok(asOperator(s.lot.ids[0]!, { status: "planned" }));
        expect([status, (await stateOf(s)).open_sends]).toEqual([status, []]);
      }
    });

    test("a card its running holder releases settles the send, a card never claimed keeps it", async () => {
      const s = await started();
      await ok(asOperator(s.lot.ids[0]!, { status: "idea" }));
      expect(settlements(s)).toEqual([null]);
      await ok(asPeer(s.lead, s.lot.ids[0]!, { status: "in_progress" }));
      expect([registry(s)[0]!.claimed_at === null, settlements(s)]).toEqual([false, [null]]);

      await ok(asPeer(s.lead, s.lot.ids[0]!, { release: true }));

      expect(settlements(s)).toEqual(["abandoned"]);
    });

    /** The write the broker's lock sweep makes on a card whose holder is gone. */
    const sweep = (id: string) =>
      writeDb(
        `UPDATE roadmap_items SET status = 'planned', locked = 0, locked_by = NULL, updated_by = 'lock-sweep' WHERE id = '${id}'`
      );

    // Runs the broker's own sweep, on a broker of its own: a short sweep period on
    // the shared one would record interruptions before the tests that look for them.
    test("a text write after the lock sweep leaves a lot's send open", async () => {
      const shared = { broker, brokerId };
      broker = await startBroker({ CLAUDE_PEERS_LOCK_SWEEP_SEC: "1" }, { trustedOperators: [FIXTURE_OPERATOR.publicKey] });
      try {
        brokerId = (await get<{ atomic_dispatch: AtomicDispatchCapability }>(`${broker.url}/health`)).body.atomic_dispatch.broker_id;
        for (const writer of ["bystander", "operator"]) {
          const s = await started();
          const id = s.lot.ids[0]!;
          await ok(asPeer(s.lead, id, { status: "in_progress" }));
          writeDb(`UPDATE roadmap_items SET updated_at = datetime('now', '-30 days') WHERE id = '${id}'`);
          const card = () => readDb("SELECT status, locked, updated_by FROM roadmap_items WHERE id = ?", id)[0];
          const swept = { status: "planned", locked: 0, updated_by: "lock-sweep" };
          for (const deadline = Date.now() + 8_000; !Bun.deepEquals(card(), swept) && Date.now() < deadline; ) {
            await Bun.sleep(50);
          }
          expect(card()).toEqual(swept);
          const bystander = await register(broker, "lot-bystander", `/atomic/lot-bystander${++seq}`, s.group);

          const edit = { description: "a text edit" };
          await ok(writer === "operator" ? asOperator(id, edit) : asPeer(bystander, id, edit));

          expect([writer, settlements(s)]).toEqual([writer, [null]]);
        }
      } finally {
        await stopBroker(broker);
        ({ broker, brokerId } = shared);
      }
    }, 30_000);

    test("a card taken back from work settles its send even when no lock held it", async () => {
      const s = await scenario();
      const [item] = await queuedWave(s, 1);
      expect((await dispatch(s, "execute", intentFor(s, [item!]))).body.delivery).toBe("sent");
      await ok(asOperator(item!.id, { status: "in_progress" }));
      expect(readDb("SELECT locked FROM roadmap_items WHERE id = ?", item!.id)).toEqual([{ locked: 0 }]);

      await ok(asOperator(item!.id, { status: "planned" }));

      expect(readDb("SELECT settled_as FROM roadmap_lot_dispatched WHERE card_id = ?", item!.id)).toEqual([
        { settled_as: "abandoned" },
      ]);
    });

    test("a lock dropped after the status had already moved still settles the send", async () => {
      const s = await scenario();
      const [item] = await queuedWave(s, 1);
      expect((await dispatch(s, "execute", intentFor(s, [item!]))).body.delivery).toBe("sent");
      await ok(asPeer(s.lead, item!.id, { status: "in_progress" }));
      const settled = () => readDb("SELECT settled_as FROM roadmap_lot_dispatched WHERE card_id = ?", item!.id);
      // A content write that leaves the lock in place, as a replica's push does, then its release.
      writeDb(`UPDATE roadmap_items SET status = 'planned' WHERE id = '${item!.id}'`);
      expect(settled()).toEqual([{ settled_as: null }]);

      writeDb(`UPDATE roadmap_items SET locked = 0, locked_by = NULL WHERE id = '${item!.id}'`);

      expect(settled()).toEqual([{ settled_as: "abandoned" }]);
    });

    test("a release by the lock sweep keeps a lot's send open, and settles a default queue one", async () => {
      const s = await started();
      await ok(asPeer(s.lead, s.lot.ids[0]!, { status: "in_progress" }));
      sweep(s.lot.ids[0]!);
      expect(settlements(s)).toEqual([null]);

      const plain = await scenario();
      const [item] = await queuedWave(plain, 1);
      expect((await dispatch(plain, "execute", intentFor(plain, [item!]))).body.delivery).toBe("sent");
      await ok(asPeer(plain.lead, item!.id, { status: "in_progress" }));
      sweep(item!.id);
      expect(readDb("SELECT settled_as FROM roadmap_lot_dispatched WHERE card_id = ?", item!.id)).toEqual([
        { settled_as: "abandoned" },
      ]);
    });

    test("on an interrupted lot only the operator's gesture on the card settles its send", async () => {
      const s = await started();
      await ok(asPeer(s.lead, s.lot.ids[0]!, { status: "in_progress" }));
      endRun(s.run);
      await stateOf(s);

      await ok(asOperator(s.lot.ids[0]!, { status: "planned", force: true }));
      expect(settlements(s)).toEqual([null]);
      const theirs = await post<RouteReply>(
        `${broker.url}/roadmap/lot/execution/remove-send`,
        signedBy(otherOperator, { ...named(s), route: "/roadmap/lot/execution/remove-send", broker_id: brokerId, expected_epoch: 1, card_id: s.lot.ids[0] })
      );
      expect([theirs.status, (await removeSend(s, 0, 2)).status, (await removeSend(s, 1, 1)).status]).toEqual([409, 409, 404]);
      expect(settlements(s)).toEqual([null]);

      const removed = await removeSend(s, 0, 1);

      expect([removed.status, removed.body]).toEqual([200, { lot_id: s.lot.lotId, card_id: s.lot.ids[0], settled: 1 }]);
      expect(settlements(s)).toEqual(["removed"]);
    });

    test("after a resume, the new controller releasing an earlier send leaves it open until it is sent again", async () => {
      const s = await started();
      await ok(asPeer(s.lead, s.lot.ids[0]!, { status: "in_progress" }));
      endRun(s.run);
      await stateOf(s);
      const next = await nextWindow(s);
      await ok(route("resume", resumeBody(s, next.lead, next.run, 1)));
      const resumed = { ...s, run: next.run, lead: next.lead };
      await ok(asOperator(s.lot.ids[0]!, { status: "planned", force: true }));
      await ok(asPeer(next.lead, s.lot.ids[0]!, { status: "in_progress" }));
      await ok(asPeer(next.lead, s.lot.ids[0]!, { release: true }));
      expect(settlements(s)).toEqual([null]);

      const resent = await send(resumed, 0, 2, assignTo(next.lead));

      expect(resent.body.delivery, JSON.stringify(resent.body)).toBe("sent");
      expect(registry(s).map((r) => [r.epoch, r.settled_as, r.claimed_at === null])).toEqual([
        [1, "resent", false],
        [2, null, false],
      ]);
    });

    test("a card an import replaces as done is not waited on", async () => {
      const s = await scenario();
      const [item] = await queuedWave(s, 1);
      expect((await dispatch(s, "execute", intentFor(s, [item!]))).body.delivery).toBe("sent");
      const [stored] = await reread(s, [item!.id]);
      await ok(
        post<RouteReply>(
          `${broker.url}/roadmap/import`,
          deckAuthored({ project_key: s.project, items: [{ ...stored!, status: "done" }] }, "/roadmap/import")
        )
      );

      const view = await post<RoadmapLotExecutionStateResponse>(
        `${broker.url}/roadmap/lot/execution/state`,
        deckAuthored({ project_key: s.project, lot_id: "default" })
      );

      expect(view.body.open_sends).toEqual([]);
    });

    test("a card with an open send keeps its lot, and may change it once the send is settled", async () => {
      for (const settle of ["done", "removed"]) {
        const s = await scenario();
        const [item] = await queuedWave(s, 1);
        const unranked = await card(s, { status: "planned" });
        const [listed] = await reread(s, [unranked.id]);
        expect((await dispatch(s, "execute", intentFor(s, [item!]))).body.delivery).toBe("sent");
        const assignment = intentFor(s, [listed!], { mode: "assign", target_kind: "assignee", to_peer_id: s.worker.peer_id });
        expect((await dispatch(s, "execute", assignment)).body.delivery).toBe("sent");
        const lot = await post<{ lot: { id: string } }>(
          `${broker.url}/roadmap/lot/create`,
          await lotAuthored(broker, "/roadmap/lot/create", { project_key: s.project, name: "elsewhere" })
        );
        const move = async (id: string, from: string | null, to: string | null) =>
          post<RouteReply>(
            `${broker.url}/roadmap/lot/move`,
            await lotAuthored(broker, "/roadmap/lot/move", { project_key: s.project, ids: [id], from, to })
          );
        const places = () => readDb("SELECT id, lot_id FROM roadmap_items WHERE project_key = ? ORDER BY id", s.project);
        const before = places();

        // One send from the default queue lot, one of a card that has no lot at all.
        for (const [id, from] of [[item!.id, "default"], [unranked.id, null]] as const) {
          const refused = await move(id, from, lot.body.lot.id);
          expect([refused.status, refused.body.error?.split(":")[0]], refused.body.error).toEqual([409, "lot_open_send"]);
        }
        expect(places()).toEqual(before);
        await ok(move(unranked.id, null, "default"));

        for (const [id, from] of [[item!.id, "default"], [unranked.id, "default"]] as const) {
          if (settle === "done") await ok(asOperator(id, { status: "done" }));
          else {
            await ok(
              post<RouteReply>(
                `${broker.url}/roadmap/lot/execution/remove-send`,
                await lotAuthored(broker, "/roadmap/lot/execution/remove-send", { project_key: s.project, lot_id: "default", expected_epoch: 0, card_id: id })
              )
            );
          }
          await ok(move(id, from, lot.body.lot.id));
        }
      }
    });

    test("the operator removes a default queue send it made, and no other operator's", async () => {
      const s = await scenario();
      const [item] = await queuedWave(s, 1);
      expect((await dispatch(s, "execute", intentFor(s, [item!]))).body.delivery).toBe("sent");
      const path = "/roadmap/lot/execution/remove-send";
      const body = { project_key: s.project, lot_id: "default", expected_epoch: 0, card_id: item!.id, route: path, broker_id: brokerId };
      const url = `${broker.url}${path}`;

      const theirs = await post<RouteReply>(url, signedBy(otherOperator, body));
      expect(theirs.status).toBe(404);
      expect((await post<RouteReply>(url, deckAuthored({ ...body, expected_epoch: 1 }))).status).toBe(400);
      await ok(post<RouteReply>(url, deckAuthored(body)));
      const view = await post<RoadmapLotExecutionStateResponse>(
        `${broker.url}/roadmap/lot/execution/state`,
        deckAuthored({ project_key: s.project, lot_id: "default" })
      );
      expect([view.body.execution, view.body.open_sends]).toEqual([null, []]);
    });

    const refs = (s: LotScenario) =>
      executions(s).map((e) => [e.epoch, e.state, e.execution_ref] as [number, string, string | null]);
    const facts = (s: LotScenario) =>
      readDb<Record<string, string | null>>(
        "SELECT * FROM roadmap_lot_facts WHERE project_key = ? AND lot_id = ? ORDER BY seq",
        s.project,
        s.lot.lotId
      ).map(({ seq: _seq, received_at: _received, shared: _shared, fingerprint, replica_id, written_here, parents, frontier, payload, ...row }) => ({
        fingerprint,
        replica_id,
        written_here,
        fact: {
          ...row,
          parents: JSON.parse(parents!),
          payload: JSON.parse(payload!),
          ...(frontier === null ? {} : { frontier: JSON.parse(frontier!) }),
        } as unknown as LotFact,
      }));
    const written = (s: LotScenario) => facts(s).map((row) => row.fact);

    test("with the flag off no execution takes a ref and no fact is written", async () => {
      const s = await started();
      await ok(asPeer(s.lead, s.lot.ids[0]!, { status: "in_progress" }));
      expect((await send(s, 1, 1)).body.delivery).toBe("sent");
      await ok(removeSend(s, 1, 1));
      endRun(s.run);
      await stateOf(s);
      const next = await nextWindow(s);
      await ok(route("resume", resumeBody(s, next.lead, next.run, 1)));
      await ok(close(s, 2, { confirm_card_ids: [s.lot.ids[0]] }));

      expect(refs(s)).toEqual([[1, "closed", null], [2, "closed", null]]);
      expect(settlements(s)).toEqual(["closed", "removed"]);
      expect(readDb("SELECT kind FROM roadmap_lot_facts WHERE project_key = ?", s.project)).toEqual([]);
      expect(readDb("SELECT * FROM roadmap_lot_pending_facts")).toEqual([]);
    });

    describe("the facts of an execution, on a broker receiving offline lots", () => {
      const OFFLINE = { CLAUDE_PEERS_SERVE_REPLICAS: "1", CLAUDE_PEERS_LOT_OFFLINE: "1" };
      const ELSEWHERE = "foreign-broker-01";
      let plain: { broker: TestBroker; brokerId: string };

      /** Points every helper of this file at another broker. */
      async function use(next: TestBroker): Promise<void> {
        const health = await get<{ atomic_dispatch: AtomicDispatchCapability }>(`${next.url}/health`);
        broker = next;
        brokerId = health.body.atomic_dispatch.broker_id;
      }
      const offlineBroker = (env: Record<string, string> = {}) =>
        startBroker(
          { ...OFFLINE, ...env },
          {
            trustedOperators: [FIXTURE_OPERATOR.publicKey, otherOperator.publicKey],
            command: ["bun", "--preload", "./tests/_query-count.ts", "broker.ts"],
          }
        );

      beforeAll(async () => {
        plain = { broker, brokerId };
        await use(await offlineBroker());
      }, 30_000);
      afterAll(async () => {
        await stopBroker(broker);
        ({ broker, brokerId } = plain);
      });

      const foreignClose = (
        s: LotScenario,
        id: string,
        { project = s.project, lot = s.lot.lotId, ref = `run-${id}`, origin = ELSEWHERE, parents = [] as string[] } = {}
      ) =>
        `INSERT INTO roadmap_lot_facts
           (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, payload)
         VALUES ('${id}', '${"0".repeat(64)}', '${origin}', '${project}', '${lot}', '${ref}', 'close', '${JSON.stringify(parents)}', '{}')`;
      const refuseFact = (s: LotScenario, kind: LotFact["kind"]) =>
        writeDb(
          `CREATE TRIGGER inject_fault BEFORE INSERT ON roadmap_lot_facts
             WHEN NEW.project_key = '${s.project}' AND NEW.kind = '${kind}' BEGIN SELECT RAISE(ABORT, 'injected'); END`
        );
      async function underFault(s: LotScenario, kind: LotFact["kind"], act: () => Promise<void>): Promise<void> {
        refuseFact(s, kind);
        try {
          await act();
        } finally {
          writeDb("DROP TRIGGER inject_fault");
        }
      }

      test("each state an execution passes through writes its fact over the last, and a new ref follows the closure", async () => {
        const s = await started();
        const [[, , first]] = refs(s) as [[number, string, string]];
        expect(first).toEqual(expect.any(String));
        const [start] = facts(s);
        const common = { origin_broker_id: brokerId, project_key: s.project, lot_id: s.lot.lotId };
        const startedAt = (n: number) =>
          readDb<{ started_at: string }>("SELECT started_at FROM roadmap_lot_executions WHERE project_key = ? ORDER BY epoch", s.project)[n]!
            .started_at;
        expect(start!.fact).toEqual({
          ...common,
          fact_id: expect.any(String),
          execution_ref: first,
          kind: "start",
          parents: [],
          frontier: { seen_facts: [], accepted_closed_predecessors: [] },
          payload: { epoch: 1, started_at: startedAt(0) },
        });
        expect([start!.replica_id, start!.fingerprint]).toEqual([null, await sha256Hex(canonicalLotFact(start!.fact))]);

        endRun(s.run);
        await stateOf(s);
        const next = await nextWindow(s);
        await ok(route("resume", resumeBody(s, next.lead, next.run, 1)));

        const second = refs(s)[1]![2]!;
        expect(second).toEqual(expect.any(String));
        expect(second).not.toBe(first);
        const [one, sent, interrupt, shut, two] = written(s);
        expect([interrupt, shut, two]).toEqual([
          { ...common, fact_id: expect.any(String), execution_ref: first, kind: "interrupt", parents: [sent!.fact_id], payload: { reason: "run-ended" } },
          { ...common, fact_id: expect.any(String), execution_ref: first, kind: "close", parents: [interrupt!.fact_id], payload: {} },
          {
            ...common,
            fact_id: expect.any(String),
            execution_ref: second,
            kind: "start",
            parents: [shut!.fact_id],
            frontier: { seen_facts: [shut!.fact_id], accepted_closed_predecessors: [shut!.fact_id] },
            payload: { epoch: 2, started_at: startedAt(1) },
          },
        ]);

        await ok(close(s, 2, { confirm_card_ids: [s.lot.ids[0]] }));
        // The send of the first epoch is settled by this close, on the chain of its own execution.
        const [settled, shutAgain] = written(s).slice(5) as [LotFact, LotFact];
        expect(settled).toMatchObject({ kind: "settle", execution_ref: first, parents: [shut!.fact_id] });
        expect(shutAgain).toMatchObject({ kind: "close", execution_ref: second, parents: [two!.fact_id] });

        const again = { ...s, run: next.run, lead: next.lead };
        const restarted = await send(again, 1, null, { lot: { lot_id: s.lot.lotId, epoch: null, closed_epoch: 2 } });
        expect(restarted.body.delivery, JSON.stringify(restarted.body)).toBe("sent");
        const all = written(s);
        // Each one is a fact another broker accepts as sent.
        for (const fact of all) expect(() => readWireLotFact(fact)).not.toThrow();
        const three = all[7] as LotStartFact;
        expect([three.parents, three.frontier.accepted_closed_predecessors]).toEqual([
          [settled.fact_id, shutAgain.fact_id].sort(),
          [shutAgain.fact_id],
        ]);
        const held = new Map(all.map((fact) => [fact.fact_id, fact]));
        for (const earlier of [one, two] as LotStartFact[]) {
          expect(relateStarts(two as LotStartFact, one as LotStartFact, held)).toBe("a_after_b");
          expect(relateStarts(three, earlier, held)).toBe("a_after_b");
        }
      });

      test("a fact that cannot be written leaves the state it tells of unwritten", async () => {
        const s = await lotScenario();
        const before = traces(s);
        await underFault(s, "start", () => expectRefused([["a start", () => send(s, 0, null), "write-failed"]]));
        expect([traces(s), written(s)]).toEqual([before, []]);

        expect((await send(s, 0, null)).body.delivery).toBe("sent");
        writeDb(`DELETE FROM peers WHERE instance_token = '${s.lead.instance_token}'`);
        // A card write finds the interruption outside any transaction of its own.
        await underFault(s, "interrupt", async () => {
          expect((await asOperator(s.lot.ids[1]!, { status: "idea" })).status).toBe(500);
        });
        expect([refs(s)[0]![1], written(s).map((f) => f.kind)]).toEqual(["running", ["start", "send"]]);
        await stateOf(s);
        expect(written(s)[2]).toMatchObject({ kind: "interrupt", payload: { reason: "controller-gone" } });

        const next = await nextWindow(s);
        for (const kind of ["close", "start"] as const) {
          await underFault(s, kind, async () => {
            expect([kind, (await route("resume", resumeBody(s, next.lead, next.run, 1))).status]).toEqual([kind, 500]);
          });
          expect([kind, refs(s).map((r) => r[1]), written(s).map((f) => f.kind)]).toEqual([
            kind,
            ["interrupted"],
            ["start", "send", "interrupt"],
          ]);
        }

        await ok(route("resume", resumeBody(s, next.lead, next.run, 1)));
        await underFault(s, "close", async () => {
          expect((await close(s, 2, { confirm_card_ids: [s.lot.ids[0]] })).status).toBe(500);
        });
        expect([refs(s)[1]![1], settlements(s), written(s).length]).toEqual(["running", [null], 5]);
      });

      test("a start accepts every closure it holds of the lot, another broker's included, and an end cites only its own chain", async () => {
        const s = await lotScenario();
        writeDb(
          foreignClose(s, "foreign-close"),
          foreignClose(s, "other-lot-close", { lot: "another-lot" }),
          foreignClose(s, "other-project-close", { project: `${s.project}-elsewhere` }),
          // Declares this broker's id without having been written by it.
          foreignClose(s, "claimed-close", { origin: brokerId })
        );

        expect((await send(s, 0, null)).body.delivery).toBe("sent");

        const start = written(s)[2]!;
        expect(start).toMatchObject({
          kind: "start",
          parents: ["claimed-close", "foreign-close"],
          frontier: {
            seen_facts: ["claimed-close", "foreign-close"],
            accepted_closed_predecessors: ["claimed-close", "foreign-close"],
          },
        });

        writeDb(
          foreignClose(s, "foreign-later"),
          foreignClose(s, "foreign-same-ref", { ref: refs(s)[0]![2]! }),
          foreignClose(s, "claimed-same-ref", { ref: refs(s)[0]![2]!, origin: brokerId })
        );
        await ok(close(s, 1, { confirm_card_ids: [s.lot.ids[0]] }));
        const own = facts(s).flatMap((row) => (Number(row.written_here) === 1 ? [row.fact] : []));
        expect(own.map((fact) => [fact.kind, fact.parents])).toEqual([
          ["start", ["claimed-close", "foreign-close"]],
          ["send", [start.fact_id]],
          ["settle", [own[1]!.fact_id]],
          ["close", [own[2]!.fact_id]],
        ]);
      });

      const foreignStart = (
        s: LotScenario,
        id: string,
        {
          ref = `run-${id}`,
          epoch = 1,
          seen = [] as string[],
          accepted = [] as string[],
          project = s.project,
          lot = s.lot.lotId,
          startedAt = undefined as string | undefined,
        } = {}
      ) =>
        `INSERT INTO roadmap_lot_facts
           (fact_id, fingerprint, origin_broker_id, project_key, lot_id, execution_ref, kind, parents, frontier, payload)
         VALUES ('${id}', '${"0".repeat(64)}', '${ELSEWHERE}', '${project}', '${lot}', '${ref}', 'start',
           '${JSON.stringify(seen)}', '${JSON.stringify({ seen_facts: seen, accepted_closed_predecessors: accepted })}',
           '${JSON.stringify({ epoch, started_at: startedAt })}')`;
      const branchesOf = async (s: LotScenario) => (await stateOf(s)).branches!;
      const confirmBranch = (s: LotScenario, digest: string, extra: Record<string, unknown> = {}) =>
        route("confirm-branch", { ...named(s), digest, ...extra });

      test("a send of a lot another broker started apart is refused as concurrent, and the execution stays running", async () => {
        const s = await started();
        const local = refs(s)[0]![2]!;
        // A later epoch over there orders nothing: only the frontiers do.
        writeDb(foreignStart(s, "apart", { epoch: 5 }));

        await expectRefused([["a wave beside another execution", () => send(s, 1, 1), "lot_execution_concurrent"]]);

        const view = await stateOf(s);
        expect([view.execution?.state, refs(s)[0]![1]]).toEqual(["running", "running"]);
        expect(view.branches).toMatchObject({
          concurrent: [local, "run-apart"].sort(),
          awaiting: [],
          confirmed: false,
          suspended: true,
        });
      });

      test("a branch of another broker shows the date its first held start declares, which the digest does not sign", async () => {
        const s = await started();
        const [ahead, behind, redated] = ["2999-01-01T00:00:00.000Z", "2001-01-01T00:00:00.000Z", "2150-01-01T00:00:00.000Z"];
        writeDb(
          foreignStart(s, "dated-first", { ref: "run-dated", startedAt: ahead }),
          foreignStart(s, "dated-second", { ref: "run-dated", startedAt: behind }),
          foreignStart(s, "dated-never", { ref: "run-never-dated" })
        );
        const view = await branchesOf(s);
        expect(view.foreign).toStrictEqual([
          { execution_ref: "run-dated", origin_broker_id: ELSEWHERE, started_at: ahead },
          { execution_ref: "run-never-dated", origin_broker_id: ELSEWHERE },
        ]);

        writeDb(`UPDATE roadmap_lot_facts SET payload = '${JSON.stringify({ epoch: 1, started_at: redated })}' WHERE fact_id = 'dated-never'`);
        const after = await branchesOf(s);

        expect([after.foreign[1]!.started_at, after.digest]).toEqual([redated, view.digest]);
      });

      test("a confirmed digest lets the lot go on, and a new branch holds it back again", async () => {
        const s = await started();
        writeDb(foreignStart(s, "apart-once"));
        const { digest } = await branchesOf(s);

        await ok(confirmBranch(s, digest));
        const sent = await send(s, 1, 1);
        expect(sent.body.delivery, JSON.stringify(sent.body)).toBe("sent");
        expect(await branchesOf(s)).toMatchObject({ confirmed: true, suspended: false });

        writeDb(foreignStart(s, "apart-twice"));
        expect(await branchesOf(s)).toMatchObject({ confirmed: false, suspended: true });
      });

      test("a confirmation answers only for its broker and the digest the operator read", async () => {
        const s = await started();
        writeDb(foreignStart(s, "apart-signed"));
        const { digest } = await branchesOf(s);

        const elsewhere = await confirmBranch(s, digest, { broker_id: "another-broker-01" });
        expect([elsewhere.status, elsewhere.body.code]).toEqual([409, "lot_broker_mismatch"]);
        const stale = await confirmBranch(s, "0".repeat(64));
        expect([stale.status, stale.body.code]).toEqual([409, "lot_execution_stale"]);
        expect(await branchesOf(s)).toMatchObject({ confirmed: false, suspended: true });
      });

      /** The row of one lot holds the very digest the other lot reads: only the other lot's own key may confirm it. */
      async function confirmedBesideASameBranch(first: LotScenario, second: LotScenario): Promise<void> {
        const tag = crypto.randomUUID();
        writeDb(
          foreignStart(first, `apart-first-${tag}`, { ref: "run-apart" }),
          foreignStart(second, `apart-second-${tag}`, { ref: "run-apart" })
        );
        await ok(confirmBranch(first, (await branchesOf(first)).digest));
        const { digest } = await branchesOf(second);
        writeDb(
          `UPDATE roadmap_lot_branch_confirmations SET digest = '${digest}' WHERE project_key = '${first.project}' AND lot_id = '${first.lot.lotId}'`
        );

        await expectRefused([["a wave of the other lot under a confirmation recorded for another lot", () => send(second, 1, 1), "lot_execution_concurrent"]]);
        expect(await branchesOf(second)).toMatchObject({ confirmed: false, suspended: true });
      }

      test("a confirmation covers its own lot, not the other lot of the project that rests on the same branch", async () => {
        const first = await started();
        const lot = await createNamedLot(broker, first.project, "second", [{ title: "first" }, { title: "second" }]);
        lot.ids.forEach((id, n) => writeDb(`UPDATE roadmap_items SET queue = ${n + 1} WHERE id = '${id}'`));
        const second: LotScenario = { ...first, lot };
        expect((await send(second, 0, null)).body.delivery).toBe("sent");

        await confirmedBesideASameBranch(first, second);
      });

      test("a confirmation covers its own project, not the lot of that id in another project", async () => {
        const first = await started();
        const elsewhere = await lotScenario();
        writeDb(
          `UPDATE roadmap_lots SET id = '${first.lot.lotId}' WHERE project_key = '${elsewhere.project}' AND id = '${elsewhere.lot.lotId}'`,
          `UPDATE roadmap_items SET lot_id = '${first.lot.lotId}' WHERE project_key = '${elsewhere.project}' AND lot_id = '${elsewhere.lot.lotId}'`
        );
        const second: LotScenario = { ...elsewhere, lot: { ...elsewhere.lot, lotId: first.lot.lotId } };
        expect((await send(second, 0, null)).body.delivery).toBe("sent");

        await confirmedBesideASameBranch(first, second);
      });

      test("a start another broker wrote under this broker's id is a branch to confirm, not an execution of this one", async () => {
        const s = await started();
        writeDb(foreignStart(s, "claims-ours"), `UPDATE roadmap_lot_facts SET origin_broker_id = '${brokerId}' WHERE fact_id = 'claims-ours'`);
        const { digest } = await branchesOf(s);

        await ok(confirmBranch(s, digest));

        expect(await branchesOf(s)).toMatchObject({ concurrent: expect.arrayContaining(["run-claims-ours"]), confirmed: true, suspended: false });
        const sent = await send(s, 1, 1);
        expect(sent.body.delivery, JSON.stringify(sent.body)).toBe("sent");
      });

      test("a start beside an execution that rests on a fact not held is refused, even once its digest is confirmed", async () => {
        const s = await lotScenario();
        writeDb(foreignStart(s, "rests-on-gone", { seen: ["gone"] }));
        const view = await branchesOf(s);
        expect(view).toMatchObject({ awaiting: ["run-rests-on-gone"], suspended: true });

        await ok(confirmBranch(s, view.digest));

        expect(await branchesOf(s)).toMatchObject({ confirmed: true, suspended: true });
        await expectRefused([["a start beside an execution awaiting its facts", () => send(s, 0, null), "lot_execution_concurrent"]]);
        expect(refs(s)).toEqual([]);
      });

      test("an execution started over there after this one closed follows it, and holds nothing back", async () => {
        const s = await started();
        await ok(close(s, 1, { confirm_card_ids: [s.lot.ids[0]] }));
        const shut = written(s).find((fact) => fact.kind === "close")!.fact_id;
        writeDb(foreignStart(s, "after-ours", { seen: [shut], accepted: [shut] }));

        expect(await branchesOf(s)).toMatchObject({ concurrent: [], awaiting: [], suspended: false });
      });

      test("a lot closed over there and started here goes on without a confirmation", async () => {
        const s = await lotScenario();
        writeDb(foreignStart(s, "ran-before"), foreignClose(s, "closed-before", { ref: "run-ran-before", parents: ["ran-before"] }));

        expect((await send(s, 0, null)).body.delivery).toBe("sent");
        const next = await send(s, 1, 1);
        expect(next.body.delivery, JSON.stringify(next.body)).toBe("sent");
        expect(await branchesOf(s)).toMatchObject({ concurrent: [], suspended: false });
      });

      test("a start observed over there and still open is seen by a start here, never accepted", async () => {
        const s = await lotScenario();
        writeDb(foreignStart(s, "still-open"));
        await ok(confirmBranch(s, (await branchesOf(s)).digest));

        expect((await send(s, 0, null)).body.delivery).toBe("sent");
        const start = written(s).find((fact) => fact.kind === "start" && fact.origin_broker_id === brokerId) as LotStartFact;
        expect(start.frontier).toEqual({ seen_facts: ["still-open"], accepted_closed_predecessors: [] });
      });

      test("a start beside an open start of another broker is refused until its digest is confirmed, and the next wave then needs no second confirmation", async () => {
        const s = await lotScenario();
        writeDb(foreignStart(s, "open-over-there"));
        const [cards, heldFacts] = [traces(s), written(s)];

        await expectRefused([["a start beside an execution open over there", () => send(s, 0, null), "lot_execution_concurrent"]]);

        expect([traces(s), written(s), refs(s)], "a refused start opens no execution, sends nothing and writes no fact").toEqual([cards, heldFacts, []]);
        const { digest } = await branchesOf(s);
        await ok(confirmBranch(s, digest));

        const started = await send(s, 0, null);
        expect(started.body.delivery, JSON.stringify(started.body)).toBe("sent");
        const next = await send(s, 1, 1);
        expect(next.body.delivery, JSON.stringify(next.body)).toBe("sent");
        expect(await branchesOf(s)).toMatchObject({ confirmed: true, suspended: false });
      });

      const quarantined = (project: string, lotId: string, ref: string, source: string) =>
        `INSERT INTO roadmap_lot_origin_quarantine
           (project_key, lot_id, execution_ref, held_origin, other_origin, source, refusals, seen_at)
         VALUES ('${project}', '${lotId}', '${ref}', 'origin-held', 'origin-other', '${source}', 1, 'then')`;

      test.each(["pull", "startup"])(
        "a lot quarantined by a %s collision takes no wave, start, resume or confirmation, and still removes a send and closes",
        async (source) => {
          const s = await started();
          expect((await send(s, 1, 1)).body.delivery).toBe("sent");
          const ref = refs(s)[0]![2]!;
          // The stored facts hold the execution of this broker under a second origin.
          writeDb(foreignStart(s, `claims-ours-${source}`, { ref }), quarantined(s.project, s.lot.lotId, ref, source));
          const view = await branchesOf(s);
          expect(view).toMatchObject({ quarantined: true, suspended: true });

          await expectRefused([["a send of a quarantined lot", () => send(s, 0, 1, assignTo(s.lead)), "lot_quarantined"]]);
          const confirmed = await confirmBranch(s, view.digest);
          expect([confirmed.status, confirmed.body.code]).toEqual([409, "lot_quarantined"]);
          expect(await branchesOf(s)).toMatchObject({ quarantined: true, suspended: true });
          await ok(removeSend(s, 1, 1));

          endRun(s.run);
          expect((await stateOf(s)).execution?.state, "the interruption writes its fact").toBe("interrupted");
          const next = await nextWindow(s);
          const resumed = await route("resume", resumeBody(s, next.lead, next.run, 1));
          expect([resumed.status, resumed.body.code]).toEqual([409, "lot_quarantined"]);
          const again = { ...s, run: next.run, lead: next.lead };
          await ok(close(again, 1, { confirm_card_ids: [s.lot.ids[0]] }));
          writeDb(`UPDATE roadmap_items SET queue = 1 WHERE id = '${s.lot.ids[0]}'`);
          const restart = { lot: { lot_id: s.lot.lotId, epoch: null, closed_epoch: 1 } };
          await expectRefused([["a start of a quarantined lot", () => send(again, 0, null, restart), "lot_quarantined"]]);

          expect(written(s).filter((fact) => fact.origin_broker_id === brokerId).map((fact) => fact.kind)).toEqual(
            ["start", "send", "send", "settle", "interrupt", "settle", "close"]
          );

          await lotRoute(s, "close", { lot_id: s.lot.lotId });
          writeDb(
            `UPDATE roadmap_lots SET closed_at = '2000-01-01T00:00:00.000Z' WHERE project_key = '${s.project}' AND id = '${s.lot.lotId}'`
          );
          expect((await get(`${broker.url}/admin/purge-messages`)).status).toBe(200);
          expect(readDb("SELECT id FROM roadmap_lots WHERE id = ?", s.lot.lotId), "the closed lot is purged").toEqual([]);
          expect(
            readDb("SELECT execution_ref, source FROM roadmap_lot_origin_quarantine WHERE project_key = ?", s.project),
            "closing and purging a lot keeps its quarantine"
          ).toEqual([{ execution_ref: ref, source }]);
        }
      );

      test("a closed or purged lot of one project hides no quarantined lot of the same id in another", async () => {
        const of = (name: string) => `github.com/000/twin-${name}`;
        const [shared, gone] = [crypto.randomUUID(), crypto.randomUUID()];
        const lotRow = (project: string, closedAt: string) =>
          `INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at)
           VALUES ('${project}', '${shared}', 'lot', 'deck', '2026-01-01T00:00:00.000Z', ${closedAt})`;
        writeDb(
          lotRow(of("closed"), "'2026-02-01T00:00:00.000Z'"),
          lotRow(of("open"), "NULL"),
          `INSERT INTO roadmap_lot_tombstones (project_key, lot_id, closed_at, final_queue_rev, deleted_at, seq)
           VALUES ('${of("purged")}', '${gone}', 'then', 0, 'then', (SELECT COALESCE(MAX(seq), 0) + 1 FROM roadmap_lot_tombstones))`,
          quarantined(of("closed"), shared, "run-twin", "pull"),
          quarantined(of("open"), shared, "run-twin", "pull"),
          quarantined(of("purged"), gone, "run-twin", "pull"),
          quarantined(of("unknown"), gone, "run-twin", "pull")
        );
        try {
          const { body } = await post<{ lot_quarantine: { lots: { project_key: string }[] } }>(`${broker.url}/roadmap/sync/status`, {});

          const listed = body.lot_quarantine.lots.map((lot) => lot.project_key).filter((project) => project.startsWith(of("")));
          expect(listed).toEqual([of("open"), of("unknown")]);
        } finally {
          writeDb(
            ...["roadmap_lot_origin_quarantine", "roadmap_lots", "roadmap_lot_tombstones"].map(
              (table) => `DELETE FROM ${table} WHERE project_key LIKE '${of("")}%'`
            )
          );
        }
      });

      test("the sync status leaves a closed lot out, purged or not, while its quarantine stays stored", async () => {
        const shared = broker;
        const alone = await offlineBroker();
        try {
          await use(alone);
          const s = await started();
          const other = await createNamedLot(broker, s.project, "also-quarantined", [{ title: "third" }]);
          writeDb(
            quarantined(s.project, s.lot.lotId, refs(s)[0]![2]!, "pull"),
            quarantined(s.project, other.lotId, "run-other", "startup")
          );
          const shown = async () => {
            const { body } = await post<{ lot_quarantine?: { total: number; lots: { lot_id: string }[] } }>(
              `${broker.url}/roadmap/sync/status`,
              {}
            );
            return "lot_quarantine" in body ? [body.lot_quarantine!.total, body.lot_quarantine!.lots.map((lot) => lot.lot_id)] : null;
          };
          const both = [2, [s.lot.lotId, other.lotId].sort()];
          expect(await shown()).toEqual(both);

          await ok(close(s, 1, { confirm_card_ids: [s.lot.ids[0]] }));
          expect(await shown(), "a closed execution leaves its open lot listed").toEqual(both);
          await lotRoute(s, "close", { lot_id: s.lot.lotId });
          expect(await shown()).toEqual([1, [other.lotId]]);
          await lotRoute(s, "close", { lot_id: other.lotId });
          expect(await shown(), "no open lot quarantined, no field").toBeNull();

          writeDb("UPDATE roadmap_lots SET closed_at = '2000-01-01T00:00:00.000Z' WHERE closed_at IS NOT NULL");
          expect((await get(`${broker.url}/admin/purge-messages`)).status).toBe(200);
          expect(readDb("SELECT id FROM roadmap_lots"), "both lots are purged").toEqual([]);
          expect(await shown(), "a purged lot stays out").toBeNull();
          expect(readDb("SELECT lot_id FROM roadmap_lot_origin_quarantine")).toHaveLength(2);
        } finally {
          await stopBroker(alone);
          await use(shared);
        }
      }, 40_000);

      test("a push refused against an execution of this broker leaves its lot taking sends, a restart included", async () => {
        const shared = broker;
        const bearer = crypto.randomUUID();
        const first = await offlineBroker();
        const others: TestBroker[] = [];
        const restarted = async (previous: TestBroker, env: Record<string, string> = {}) => {
          previous.proc.kill();
          await previous.proc.exited;
          const next = await offlineBroker({ ...env, CLAUDE_PEERS_DB: first.dbPath });
          others.push(next);
          return next;
        };
        try {
          await use(first);
          const s = await started();
          const rival = {
            fact_id: "rival-of-a-live-run",
            origin_broker_id: ELSEWHERE,
            project_key: s.project,
            lot_id: s.lot.lotId,
            execution_ref: refs(s)[0]![2]!,
            kind: "close",
            parents: [],
            payload: {},
          };
          const upstream = await restarted(first, { CLAUDE_PEERS_BROKER_TOKEN: bearer });
          const pushed = await fetch(`${upstream.url}/roadmap/sync/push`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
            body: JSON.stringify({ replica_id: "rival-replica-01", facts: [rival] }),
          });
          expect([pushed.status, ((await pushed.json()) as { code?: string }).code]).toEqual([400, "lot_fact_origin"]);
          await use({ ...(await restarted(upstream)), dbPath: first.dbPath });

          const sent = await send(s, 1, 1);

          expect(sent.body.delivery, JSON.stringify(sent.body)).toBe("sent");
          expect(await branchesOf(s)).not.toHaveProperty("quarantined");
          expect(readDb("SELECT source FROM roadmap_lot_origin_quarantine")).toEqual([{ source: "push-refused" }]);
        } finally {
          for (const other of others) await stopBroker(other);
          await stopBroker(first);
          await use(shared);
        }
      }, 40_000);

      test("a refused push suspends nothing, and a collision of another lot or project does not reach this one", async () => {
        const s = await started();
        writeDb(
          quarantined(s.project, s.lot.lotId, "run-refused", "push-refused"),
          quarantined(s.project, "another-lot", "run-other", "pull"),
          quarantined("github.com/vocsap/another", s.lot.lotId, "run-abroad", "pull")
        );

        const sent = await send(s, 1, 1);

        expect(sent.body.delivery, JSON.stringify(sent.body)).toBe("sent");
        expect(await branchesOf(s)).toMatchObject({ suspended: false });
        expect(await branchesOf(s)).not.toHaveProperty("quarantined");
      });

      test("the sync status counts every quarantined lot and names the first 256, a suspending source before a refused push", async () => {
        const project = "github.com/000/quarantine-cap";
        const lot = (n: number) => `cap-lot-${String(n).padStart(3, "0")}`;
        writeDb(
          "BEGIN",
          ...Array.from({ length: 257 }, (_, n) => quarantined(project, lot(n), "run-one", "push-refused")),
          quarantined(project, lot(0), "run-two", "pull"),
          quarantined(project, lot(1), "run-two", "startup"),
          "COMMIT"
        );
        try {
          const status = (await post<{ lot_quarantine: { total: number; lots: { lot_id: string; source: string }[] } }>(
            `${broker.url}/roadmap/sync/status`,
            {}
          )).body.lot_quarantine;

          expect(status.total).toBeGreaterThanOrEqual(257);
          expect(status.lots).toHaveLength(256);
          expect(status.lots.slice(0, 3)).toEqual([
            { project_key: project, lot_id: lot(0), source: "pull" },
            { project_key: project, lot_id: lot(1), source: "startup" },
            { project_key: project, lot_id: lot(2), source: "push-refused" },
          ] as never);
        } finally {
          writeDb(`DELETE FROM roadmap_lot_origin_quarantine WHERE project_key = '${project}'`);
        }
      });

      // Two origins of one execution: a state the push door refuses, held by a database written past it.
      const originOf = (id: string, origin: string) =>
        `UPDATE roadmap_lot_facts SET origin_broker_id = '${origin}' WHERE fact_id = '${id}'`;

      test("a branch state names what its digest signs, each with the origin its first held start declares", async () => {
        const s = await lotScenario();
        writeDb(foreignStart(s, "lone-open"));
        expect(await branchesOf(s)).toMatchObject({
          concurrent: [],
          concurrent_total: 0,
          awaiting: [],
          awaiting_total: 0,
          foreign: [{ execution_ref: "run-lone-open", origin_broker_id: ELSEWHERE }],
          foreign_total: 1,
        });
        const alone = (await branchesOf(s)).digest;

        writeDb(foreignStart(s, "waiting-open", { seen: ["gone"] }));
        expect((await branchesOf(s)).digest, "an open start awaiting its facts is signed").not.toBe(alone);

        writeDb(
          foreignStart(s, "late-closed", { seen: ["gone"] }),
          foreignClose(s, "shut-late", { ref: "run-late-closed", parents: ["late-closed"] }),
          foreignStart(s, "twin-first", { ref: "run-twin" }),
          foreignStart(s, "twin-second", { ref: "run-twin" }),
          originOf("twin-first", "broker-twin-first"),
          originOf("twin-second", "broker-twin-second")
        );
        const view = await branchesOf(s);
        expect(view.awaiting, "awaiting its facts, closed or not").toEqual(["run-late-closed", "run-waiting-open"]);
        expect(view.foreign, "the open one alone of the two awaiting").toEqual([
          { execution_ref: "run-lone-open", origin_broker_id: ELSEWHERE },
          { execution_ref: "run-twin", origin_broker_id: "broker-twin-first" },
          { execution_ref: "run-waiting-open", origin_broker_id: ELSEWHERE },
        ]);

        writeDb(originOf("lone-open", "broker-renamed-one"));
        expect((await branchesOf(s)).digest, "an origin is informative, outside the digest").toBe(view.digest);

        const here = await started();
        writeDb(foreignStart(here, "beside-ours"));
        const beside = await branchesOf(here);
        expect(beside.concurrent).toEqual([refs(here)[0]![2]!, "run-beside-ours"].sort());
        expect(beside.foreign, "an execution of this broker is never foreign").toEqual([
          { execution_ref: "run-beside-ours", origin_broker_id: ELSEWHERE },
        ]);
      });

      test("each list of a branch state is cut to 32 in the answer, its total and the digest taken over the whole", async () => {
        const s = await lotScenario();
        const numbered = Array.from({ length: 33 }, (_, n) => String(n).padStart(2, "0"));
        const openStart = (n: string) => foreignStart(s, `cut-open-${n}`);
        /** An execution awaiting its facts and closed: in `awaiting`, outside what the digest signs. */
        const closedLate = (n: string) => [
          foreignStart(s, `cut-late-${n}`, { seen: ["gone"] }),
          foreignClose(s, `cut-shut-${n}`, { ref: `run-cut-late-${n}`, parents: [`cut-late-${n}`] }),
        ];
        const first32 = (prefix: string) => numbered.slice(0, 32).map((n) => `${prefix}-${n}`);
        const lists = async () => {
          const view = await branchesOf(s);
          const foreign = view.foreign.map((entry) => entry.execution_ref);
          return {
            digest: view.digest,
            served: [view.concurrent, view.concurrent_total, view.awaiting, view.awaiting_total, foreign, view.foreign_total],
          };
        };
        const [open, late] = [first32("run-cut-open"), first32("run-cut-late")];

        writeDb(...numbered.slice(0, 32).flatMap((n) => [openStart(n), ...closedLate(n)]));
        const full = await lists();
        expect(full.served, "32 entries are served whole").toEqual([open, 32, late, 32, open, 32]);

        writeDb(openStart("32"), ...closedLate("32"));
        const over = await lists();
        expect(over.served, "the 33rd is counted and not served").toEqual([open, 33, late, 33, open, 33]);
        expect(over.digest, "the entry past the cut is signed").not.toBe(full.digest);
      });

      const lotRoute = async (s: LotScenario, name: string, body: Record<string, unknown>) => {
        const path = `/roadmap/lot/${name}`;
        const res = await post<Record<string, unknown>>(
          `${broker.url}${path}`,
          await lotAuthored(broker, path, { project_key: s.project, ...body })
        );
        expect(res.status, JSON.stringify(res.body)).toBe(200);
      };
      const orderWaves = async (s: LotScenario, waves: string[][]) =>
        lotRoute(s, "order", { lot_id: s.lot.lotId, waves, expected_queue_rev: (await stateOf(s)).queue_rev });
      /** The same lot with its cards in another order, so that `send(view, 0, ...)` sends the card now at its head. */
      const headedBy = (s: LotScenario, ids: string[]): LotScenario => ({ ...s, lot: { ...s.lot, ids } });
      const confirmCurrent = async (s: LotScenario) => ok(confirmBranch(s, (await branchesOf(s)).digest));
      const storedDigest = (s: LotScenario) =>
        readDb<{ digest: string }>(
          "SELECT digest FROM roadmap_lot_branch_confirmations WHERE project_key = ? AND lot_id = ?",
          s.project,
          s.lot.lotId
        )[0]?.digest;
      /** A lot of four cards in four waves, with a start of another broker held open beside it. */
      async function plannedBesideAForeignStart(): Promise<LotScenario> {
        const s = await lotScenario();
        const more = [(await card(s)).id, (await card(s)).id];
        await lotRoute(s, "move", { ids: more, from: null, to: s.lot.lotId });
        const planned = headedBy(s, [...s.lot.ids, ...more]);
        await orderWaves(planned, planned.lot.ids.map((id) => [id]));
        writeDb(foreignStart(planned, `plan-open-${crypto.randomUUID()}`));
        return planned;
      }

      test("a confirmation does not cover a reordering of the waves, and the operator confirms again", async () => {
        const s = await plannedBesideAForeignStart();
        const [a, b, c, d] = s.lot.ids as [string, string, string, string];
        await confirmCurrent(s);
        const signed = await branchesOf(s);
        await orderWaves(s, [[b], [a], [c], [d]]);
        const reordered = headedBy(s, [b, a, c, d]);
        const moved = await branchesOf(s);
        expect(moved.digest, "the plan is signed").not.toBe(signed.digest);
        expect([moved.concurrent, moved.awaiting, moved.foreign], "a new plan alone leaves the lists").toEqual([
          signed.concurrent,
          signed.awaiting,
          signed.foreign,
        ]);

        await expectRefused([["a start over waves reordered since the confirmation", () => send(reordered, 0, null), "lot_execution_concurrent"]]);
        expect(await branchesOf(s)).toMatchObject({ confirmed: false, suspended: false });

        await confirmCurrent(s);
        const started = await send(reordered, 0, null);
        expect(started.body.delivery, JSON.stringify(started.body)).toBe("sent");
      });

      test("a confirmation does not cover a card added to the lot, and the operator confirms again", async () => {
        const s = await plannedBesideAForeignStart();
        await confirmCurrent(s);
        const added = await card(s);
        await lotRoute(s, "move", { ids: [added.id], from: null, to: s.lot.lotId });

        await expectRefused([["a start over a lot that gained a card since the confirmation", () => send(s, 0, null), "lot_execution_concurrent"]]);

        await confirmCurrent(s);
        const started = await send(s, 0, null);
        expect(started.body.delivery, JSON.stringify(started.body)).toBe("sent");
      });

      test("a confirmation still covers the lot after its name and its colour changed", async () => {
        const s = await plannedBesideAForeignStart();
        await confirmCurrent(s);
        const digest = (await branchesOf(s)).digest;
        await lotRoute(s, "rename", { lot_id: s.lot.lotId, name: "renamed after the confirmation" });
        writeDb(`UPDATE roadmap_lots SET color = 5 WHERE project_key = '${s.project}' AND id = '${s.lot.lotId}'`);

        expect(await branchesOf(s)).toMatchObject({ digest, confirmed: true });
        const started = await send(s, 0, null);
        expect(started.body.delivery, JSON.stringify(started.body)).toBe("sent");
      });

      test("each send made here under a confirmation keeps it valid, and moves the digest stored with the plan it leaves", async () => {
        const s = await plannedBesideAForeignStart();
        await confirmCurrent(s);
        const digests = [storedDigest(s)];

        for (const [index, epoch] of [[0, null], [1, 1]] as const) {
          const sent = await send(headedBy(s, s.lot.ids.slice(index)), 0, epoch);
          expect(sent.body.delivery, JSON.stringify(sent.body)).toBe("sent");
          digests.push(storedDigest(s));
          expect(await branchesOf(s)).toMatchObject({ digest: digests.at(-1), confirmed: true, suspended: false });
        }
        expect(new Set(digests).size, "each send moved the stored digest").toBe(3);
      });

      test("a confirmation that did not match the lot before a send is not renewed by it", async () => {
        const s = await plannedBesideAForeignStart();
        await confirmCurrent(s);
        const confirmedDigest = storedDigest(s);
        // With no foreign start held the lot is not suspended, while the stored digest names one.
        writeDb(`DELETE FROM roadmap_lot_facts WHERE project_key = '${s.project}' AND fact_id LIKE 'plan-open-%'`);
        expect(await branchesOf(s)).toMatchObject({ confirmed: false, suspended: false });

        const sent = await send(s, 0, null);

        expect(sent.body.delivery, JSON.stringify(sent.body)).toBe("sent");
        expect(storedDigest(s), "the stored confirmation is left as it was").toBe(confirmedDigest);
      });

      test("the renewal of a confirmation is undone with the send that failed after it", async () => {
        const s = await plannedBesideAForeignStart();
        await confirmCurrent(s);
        expect((await send(s, 0, null)).body.delivery).toBe("sent");
        const [kept, before] = [storedDigest(s), traces(s)];
        const next = headedBy(s, s.lot.ids.slice(1));
        writeDb(
          `CREATE TRIGGER inject_fault BEFORE INSERT ON messages WHEN NEW.to_token = '${s.lead.instance_token}' BEGIN SELECT RAISE(ABORT, 'injected'); END`
        );
        try {
          await expectRefused([["a wave whose message cannot be stored", () => send(next, 0, 1), "write-failed"]]);
        } finally {
          writeDb("DROP TRIGGER inject_fault");
        }

        expect([storedDigest(s), traces(s)]).toEqual([kept, before]);
        expect(await branchesOf(s)).toMatchObject({ digest: kept, confirmed: true });
        expect((await send(next, 0, 1)).body.delivery).toBe("sent");
        expect(storedDigest(s)).not.toBe(kept);
      });

      test("the renewal of one lot's confirmation leaves the row of another lot of the project alone", async () => {
        const s = await plannedBesideAForeignStart();
        await confirmCurrent(s);
        const before = storedDigest(s)!;
        const other = await createNamedLot(broker, s.project, "bystander", [{ title: "bystander" }]);
        writeDb(
          `INSERT INTO roadmap_lot_branch_confirmations (project_key, lot_id, digest, operator_id, confirmed_at)
           VALUES ('${s.project}', '${other.lotId}', '${before}', 'operator', '2026-01-01T00:00:00.000Z')`
        );

        expect((await send(s, 0, null)).body.delivery).toBe("sent");

        expect(storedDigest(s)).not.toBe(before);
        expect(storedDigest({ ...s, lot: other })).toBe(before);
      });

      test("a lot holding more heads than one fact may cite takes no start", async () => {
        const s = await lotScenario();
        // One commit for them all: a commit each costs seconds on Windows.
        writeDb("BEGIN", ...Array.from({ length: LOT_FRONTIER_MAX + 1 }, (_, n) => foreignClose(s, `wide-${n}`)), "COMMIT");
        const before = traces(s);

        await expectRefused([["a start over too many heads", () => send(s, 0, null), "lot_frontier_too_wide"]]);

        expect([traces(s), written(s).length]).toEqual([before, LOT_FRONTIER_MAX + 1]);
        writeDb("DELETE FROM roadmap_lot_facts WHERE fact_id = 'wide-0'");
        expect((await send(s, 0, null)).body.delivery).toBe("sent");
        const start = written(s).find((fact) => fact.kind === "start" && fact.origin_broker_id === brokerId);
        expect((start as LotStartFact).frontier.seen_facts).toHaveLength(LOT_FRONTIER_MAX);
      });

      test("a resume over too many heads answers 409 with the count and the limit and keeps the interrupted execution", async () => {
        const s = await lotScenario();
        expect((await send(s, 0, null)).body.delivery).toBe("sent");
        endRun(s.run);
        await stateOf(s);
        const next = await nextWindow(s);
        writeDb("BEGIN", ...Array.from({ length: LOT_FRONTIER_MAX + 1 }, (_, n) => foreignClose(s, `resume-wide-${n}`)), "COMMIT");
        const before = [refs(s).map((r) => r[1]), written(s).map((f) => f.kind), traces(s)];

        const res = await route("resume", resumeBody(s, next.lead, next.run, 1));

        expect([res.status, res.body.code, res.body.limit]).toEqual([409, "lot_frontier_too_wide", LOT_FRONTIER_MAX]);
        // The 257 foreign closures and the closure of the interrupted execution, which the start would cite.
        expect(res.body.count).toBe(LOT_FRONTIER_MAX + 2);
        expect([refs(s).map((r) => r[1]), written(s).map((f) => f.kind), traces(s)]).toEqual(before);
        expect(before[0]).toEqual(["interrupted"]);
      });

      /** `n` executions of another broker, each closed and followed by the next: one head, nothing awaiting. */
      const closedElsewhere = (s: LotScenario, n: number): string[] =>
        Array.from({ length: n }, (_, k) => {
          const [id, ref] = [`${s.lot.lotId}-${k}`, `run-${s.lot.lotId}-${k}`];
          return [
            foreignStart(s, `start-${id}`, { ref, accepted: k === 0 ? [] : [`close-${s.lot.lotId}-${k - 1}`] }),
            foreignClose(s, `close-${id}`, { ref, parents: [`start-${id}`] }),
          ];
        }).flat();

      test("a lot takes its last execution at the bound and no further one, by a resume or a start, while the open one sends", async () => {
        const s = await lotScenario();
        writeDb("BEGIN", ...closedElsewhere(s, LOT_EXECUTIONS_LOCAL_MAX - 1), "COMMIT");
        const startsHeld = () => written(s).filter((fact) => fact.kind === "start").length;

        const first = await send(s, 0, null);
        expect(first.body.delivery, JSON.stringify(first.body)).toBe("sent");
        expect(startsHeld()).toBe(LOT_EXECUTIONS_LOCAL_MAX);
        const second = await send(s, 1, 1);
        expect(second.body.delivery, JSON.stringify(second.body)).toBe("sent");

        endRun(s.run);
        await stateOf(s);
        const next = await nextWindow(s);
        const before = [refs(s).map((r) => r[1]), written(s).length, traces(s)];
        const resumed = await route("resume", resumeBody(s, next.lead, next.run, 1));
        expect([resumed.status, resumed.body.code, resumed.body.count, resumed.body.limit]).toEqual([
          409,
          "lot_executions_full",
          LOT_EXECUTIONS_LOCAL_MAX,
          LOT_EXECUTIONS_LOCAL_MAX,
        ]);
        expect(resumed.body.error).toContain("create a new lot");
        expect([refs(s).map((r) => r[1]), written(s).length, traces(s)]).toEqual(before);
        expect(before[0]).toEqual(["interrupted"]);

        await ok(close(s, 1, { confirm_card_ids: s.lot.ids }));
        s.lot.ids.forEach((id, n) => writeDb(`UPDATE roadmap_items SET queue = ${n + 1} WHERE id = '${id}'`));
        const again = { ...s, run: next.run, lead: next.lead };
        const closed = traces(s);
        await expectRefused([
          ["a start past the bound", () => send(again, 0, null, { lot: { lot_id: s.lot.lotId, epoch: null, closed_epoch: 1 } }), "lot_executions_full"],
        ]);
        expect([traces(s), startsHeld()]).toEqual([closed, LOT_EXECUTIONS_LOCAL_MAX]);
      }, 30_000);

      test("the bound counts the start facts of this lot alone, whatever their ref, and is judged ahead of the branches", async () => {
        const s = await lotScenario();
        const open = (prefix: string, n: number, over: { project?: string; lot?: string } = {}) =>
          Array.from({ length: n }, (_, k) => foreignStart(s, `${prefix}-${s.lot.lotId}-${k}`, { ref: "run-one-ref", ...over }));
        writeDb(
          "BEGIN",
          ...open("abroad", LOT_EXECUTIONS_LOCAL_MAX, { project: `${s.project}-elsewhere` }),
          ...open("beside", LOT_EXECUTIONS_LOCAL_MAX, { lot: "another-lot" }),
          "COMMIT"
        );
        // Held open and unconfirmed: a lot below the bound asks the operator about the branch.
        writeDb(...open("here", 1));
        await expectRefused([["a start beside an open execution", () => send(s, 0, null), "lot_execution_concurrent"]]);

        writeDb("BEGIN", ...open("more", LOT_EXECUTIONS_LOCAL_MAX - 1), "COMMIT");
        const before = traces(s);

        await expectRefused([["a start on a full lot", () => send(s, 0, null), "lot_executions_full"]]);
        expect(traces(s)).toEqual(before);
      }, 30_000);

      test("with the flag off a lot holding more start facts than the bound still starts and resumes", async () => {
        const offline = { broker, brokerId };
        await use(plain.broker);
        try {
          const s = await lotScenario();
          writeDb("BEGIN", ...closedElsewhere(s, LOT_EXECUTIONS_LOCAL_MAX + 1), "COMMIT");
          const sent = await send(s, 0, null);
          expect(sent.body.delivery, JSON.stringify(sent.body)).toBe("sent");
          endRun(s.run);
          await stateOf(s);
          const next = await nextWindow(s);
          await ok(route("resume", resumeBody(s, next.lead, next.run, 1)));
        } finally {
          ({ broker, brokerId } = offline);
        }
      }, 30_000);

      test("a lot both quarantined and full is refused as quarantined, at the resume and at the start", async () => {
        const s = await lotScenario();
        writeDb("BEGIN", ...closedElsewhere(s, LOT_EXECUTIONS_LOCAL_MAX - 1), "COMMIT");
        const first = await send(s, 0, null);
        expect(first.body.delivery, JSON.stringify(first.body)).toBe("sent");
        endRun(s.run);
        await stateOf(s);
        const next = await nextWindow(s);
        writeDb(quarantined(s.project, s.lot.lotId, "run-two-origins", "pull"));

        const resumed = await route("resume", resumeBody(s, next.lead, next.run, 1));
        expect([resumed.status, resumed.body.code]).toEqual([409, "lot_quarantined"]);

        await ok(close(s, 1, { confirm_card_ids: [s.lot.ids[0]] }));
        s.lot.ids.forEach((id, n) => writeDb(`UPDATE roadmap_items SET queue = ${n + 1} WHERE id = '${id}'`));
        const again = { ...s, run: next.run, lead: next.lead };
        await expectRefused([
          ["a start", () => send(again, 0, null, { lot: { lot_id: s.lot.lotId, epoch: null, closed_epoch: 1 } }), "lot_quarantined"],
        ]);
      }, 30_000);

      /** The statements the broker asks its database for to send one card of a lot. */
      async function statements(s: LotScenario, index: 0 | 1, epoch: number | null): Promise<number> {
        const lot = epoch === null ? { lot_id: s.lot.lotId, epoch, closed_epoch: 0 } : { lot_id: s.lot.lotId, epoch };
        const intent = intentFor(s, await reread(s, [s.lot.ids[index]!]), { lot });
        const res = await fetch(`${broker.url}/roadmap/dispatch-atomic`, {
          method: "POST",
          headers: { "content-type": "application/json", [COUNT_QUERIES_HEADER]: "1" },
          body: JSON.stringify(deckAuthored({ action: "execute", intent, group_secret_hash: s.group.hash, run_ref: s.run.run }, "/roadmap/dispatch-atomic")),
        });
        expect(((await res.json()) as Reply).delivery).toBe("sent");
        return Number(res.headers.get(QUERY_COUNT_HEADER) ?? Number.NaN);
      }

      test("a send into an open execution reads its branches once less than a start to renew a confirmation", async () => {
        /** A start, then a send into the execution it opened, with or without a confirmation row to renew. */
        async function costs(underConfirmation: boolean): Promise<[number, number]> {
          const s = await lotScenario();
          if (underConfirmation) {
            writeDb(
              `INSERT INTO roadmap_lot_branch_confirmations (project_key, lot_id, digest, operator_id, confirmed_at)
               VALUES ('${s.project}', '${s.lot.lotId}', '${"0".repeat(64)}', 'operator', '2026-01-01T00:00:00.000Z')`
            );
          }
          return [await statements(s, 0, null), await statements(s, 1, 1)];
        }
        const [bare, held] = [await costs(false), await costs(true)];
        const [start, open] = [held[0] - bare[0], held[1] - bare[1]];

        expect(open, "the renewal reads the branches the send leaves").toBeGreaterThan(0);
        // A confirmation row costs a start a reading before its renewal and one after, an open send the latter alone.
        expect(start).toBe(2 * open);
      }, 30_000);

      /** The rows of the lot still waiting for their fact, blocked ones with their code. */
      const waiting = (s: LotScenario) =>
        readDb<{ kind: string; blocked_code: string | null }>(
          `SELECT p.kind, p.blocked_code FROM roadmap_lot_pending_facts p
             JOIN roadmap_lot_dispatched d USING (operator_id, operation_id, card_id)
            WHERE d.project_key = ? AND d.lot_id = ? ORDER BY p.seq`,
          s.project,
          s.lot.lotId
        );
      const unblocked = (kind: string) => ({ kind, blocked_code: null });
      const blocked = (kind: string, blocked_code = "SQLITE_CONSTRAINT_TRIGGER") => ({ kind, blocked_code });
      /** A send of the lot's open epoch written straight in the registry, which no trigger sees. */
      const seededSend = (s: LotScenario, operation: string, cardId: string, operator = FIXTURE_OPERATOR_ID, settledAt = "NULL") =>
        `INSERT INTO roadmap_lot_dispatched
           (project_key, lot_id, epoch, card_id, operator_id, operation_id, mode, target_peer_id, sent_at, settled_at)
         VALUES ('${s.project}', '${s.lot.lotId}', 1, '${cardId}', '${operator}', '${operation}', 'wave', 'peer', 'then', ${settledAt})`;
      const markDone = (...ids: string[]) =>
        writeDb(`UPDATE roadmap_items SET status = 'done' WHERE id IN (${ids.map((id) => `'${id}'`).join(",")})`);
      const list = (s: LotScenario) => post(`${broker.url}/roadmap/list`, { project_key: s.project });
      const blockedCount = async () =>
        (await post<{ lot_blocked_facts?: number }>(`${broker.url}/roadmap/sync/status`, {})).body.lot_blocked_facts;
      /** Each fact of the lot as its kind, the facts it cites by position, and the cards it names by position. */
      function story(s: LotScenario) {
        const all = written(s);
        const at = new Map(all.map((fact, n) => [fact.fact_id, n]));
        return all.map((fact) => [
          fact.kind,
          fact.parents.map((id) => at.get(id)),
          ...(fact.kind === "send" || fact.kind === "claim" ? [s.lot.ids.indexOf(fact.payload.card_id)] : []),
          ...(fact.kind === "settle" ? fact.payload.sends.map((sent) => s.lot.ids.indexOf(sent.card_id)) : []),
        ]);
      }
      const archive = (id: string) => post<RouteReply>(`${broker.url}/roadmap/archive`, deckAuthored({ id }, "/roadmap/archive"));

      test("each send of a card is a fact of its own, a resend settling the earlier one first", async () => {
        const s = await started();
        expect(story(s)).toEqual([["start", []], ["send", [0], 0]]);

        expect((await send(s, 0, 1, assignTo(s.lead))).body.delivery).toBe("sent");

        expect(story(s).slice(2)).toEqual([["settle", [1], 0], ["send", [2], 0], ["claim", [3], 0]]);
        const [first, again] = readDb<{ operation_id: string }>(
          "SELECT operation_id FROM roadmap_lot_dispatched WHERE project_key = ? ORDER BY rowid",
          s.project
        ).map((row) => row.operation_id);
        const sent = (operation_id: string) => ({ operator_id: FIXTURE_OPERATOR_ID, operation_id, card_id: s.lot.ids[0]! });
        const key = (operation_id: string) => ({ origin_broker_id: brokerId, ...sent(operation_id) });
        const all = written(s);
        expect(all.slice(1).map((fact) => fact.payload)).toEqual([
          sent(first!),
          { sends: [key(first!)] },
          sent(again!),
          key(again!),
        ]);
        for (const fact of all) expect(() => readWireLotFact(fact)).not.toThrow();
      });

      test("a claim and every way a send ends write their fact after the last of that send's execution", async () => {
        const s = await started();
        const [[, , first]] = refs(s) as [[number, string, string]];
        let told = 2;
        /** The facts written since the last call, read before any other request reaches the broker. */
        const since = () => {
          const news = story(s).slice(told);
          told += news.length;
          return news;
        };

        await ok(asPeer(s.lead, s.lot.ids[0]!, { status: "in_progress" }));
        expect(since()).toEqual([["claim", [1], 0]]);
        await ok(asPeer(s.lead, s.lot.ids[0]!, { status: "planned" }));
        expect(since()).toEqual([["settle", [2], 0]]);
        expect((await send(s, 1, 1)).body.delivery).toBe("sent");
        expect(since()).toEqual([["send", [3], 1]]);
        await ok(removeSend(s, 1, 1));
        expect(since()).toEqual([["settle", [4], 1]]);
        expect((await send(s, 1, 1, assignTo(s.lead))).body.delivery).toBe("sent");
        expect(since()).toEqual([["send", [5], 1], ["claim", [6], 1]]);

        endRun(s.run);
        const next = await nextWindow(s);
        await ok(route("resume", resumeBody(s, next.lead, next.run, 1)));
        expect(since()).toEqual([["interrupt", [7]], ["close", [8]], ["start", [9]]]);
        // The send outlives its execution: its end still goes to that execution's chain.
        await ok(archive(s.lot.ids[1]!));
        expect(since()).toEqual([["settle", [9], 1]]);
        expect(written(s)[11]!.execution_ref).toBe(first);

        const again = { ...s, run: next.run, lead: next.lead };
        expect((await send(again, 0, 2, assignTo(next.lead))).body.delivery).toBe("sent");
        expect(since()).toEqual([["send", [10], 0], ["claim", [12], 0]]);
        await ok(asOperator(s.lot.ids[0]!, { status: "done" }));
        expect(since()).toEqual([["settle", [13], 0]]);
        expect(settlements(s)).toEqual(["abandoned", "removed", "card_closed", "card_closed"]);
        expect(waiting(s)).toEqual([]);
      });

      test("a close settles every send still open and cites the last settlement", async () => {
        const s = await started();
        expect((await send(s, 1, 1)).body.delivery).toBe("sent");

        await ok(close(s, 1, { confirm_card_ids: s.lot.ids }));

        expect(story(s).slice(3)).toEqual([["settle", [2], 0], ["settle", [3], 1], ["close", [4]]]);
      });

      test("a settlement made where nothing drains it is written before the journal is next read", async () => {
        const s = await started();
        markDone(s.lot.ids[0]!);
        expect([waiting(s), story(s)]).toEqual([[unblocked("settle")], [["start", []], ["send", [0], 0]]]);

        await reread(s, [s.lot.ids[0]!]);
        expect([waiting(s), story(s).slice(2)]).toEqual([[], [["settle", [1], 0]]]);
      });

      test("a send that cannot be written rolls its dispatch back, a claim or settlement waits blocked", async () => {
        const s = await lotScenario();
        const before = traces(s);
        await underFault(s, "send", () => expectRefused([["a send", () => send(s, 0, null), "write-failed"]]));
        expect([traces(s), written(s)]).toEqual([before, []]);
        expect((await send(s, 0, null)).body.delivery).toBe("sent");
        expect((await send(s, 1, 1)).body.delivery).toBe("sent");

        await underFault(s, "claim", () => ok(asPeer(s.lead, s.lot.ids[0]!, { status: "in_progress" })));
        await underFault(s, "settle", async () => {
          await ok(removeSend(s, 0, 1));
          await ok(archive(s.lot.ids[1]!));
        });

        expect([cardsOf(s)[0], cardsOf(s)[1], settlements(s)]).toMatchObject([
          { status: "in_progress" },
          { status: "archived" },
          ["removed", "card_closed"],
        ]);
        expect([written(s).map((fact) => fact.kind), waiting(s)]).toEqual([
          ["start", "send", "send"],
          [blocked("claim"), blocked("settle"), blocked("settle")],
        ]);
      });

      test("a row no fact can be written for blocks alone: the others drain, requests answer, a restart tries it again", async () => {
        const shared = broker;
        const first = await offlineBroker();
        let second: TestBroker | null = null;
        try {
          await use(first);
          const s = await started();
          expect((await send(s, 1, 1)).body.delivery).toBe("sent");
          writeDb(
            `CREATE TRIGGER inject_fault BEFORE INSERT ON roadmap_lot_facts
               WHEN NEW.kind = 'settle' AND NEW.payload LIKE '%${s.lot.ids[0]}%' BEGIN SELECT RAISE(ABORT, 'injected'); END`
          );
          markDone(...s.lot.ids);

          expect((await list(s)).status).toBe(200);

          expect([story(s).slice(3), waiting(s)]).toEqual([[["settle", [2], 1]], [blocked("settle")]]);
          expect(await blockedCount()).toBe(1);
          // The status tells how many are blocked, never which, nor why.
          const status = (await post<Record<string, unknown>>(`${broker.url}/roadmap/sync/status`, {})).body;
          expect([Object.keys(status).sort(), typeof status.lot_blocked_facts]).toEqual([
            ["lot_blocked_facts", "mode"],
            "number",
          ]);
          const log = await Bun.file(`${first.env.CLAUDE_PEERS_LOG_DIR}/broker.log`).text();
          expect(log).toContain("stays blocked (SQLITE_CONSTRAINT_TRIGGER)");

          // A lot holding more own heads than a fact may cite blocks its row under that code.
          const wide = await started();
          const ref = refs(wide)[0]![2]!;
          writeDb(
            "BEGIN",
            ...Array.from({ length: LOT_FRONTIER_MAX + 1 }, (_, n) => foreignClose(wide, `own-${n}`, { ref })),
            "UPDATE roadmap_lot_facts SET written_here = 1 WHERE fact_id LIKE 'own-%'",
            "COMMIT"
          );
          markDone(wide.lot.ids[0]!);
          expect((await list(wide)).status).toBe(200);
          expect([waiting(wide), await blockedCount()]).toEqual([[blocked("settle", "frontier_too_wide")], 2]);

          writeDb("DROP TRIGGER inject_fault", "DELETE FROM roadmap_lot_facts WHERE fact_id LIKE 'own-%'");
          expect((await list(s)).status).toBe(200);
          expect(waiting(s)).toEqual([blocked("settle")]);
          first.proc.kill();
          await first.proc.exited;
          second = await startBroker(
            { ...OFFLINE, CLAUDE_PEERS_DB: first.dbPath },
            { trustedOperators: [FIXTURE_OPERATOR.publicKey] }
          );
          await use({ ...second, dbPath: first.dbPath });

          expect((await list(s)).status).toBe(200);
          expect([waiting(s), waiting(wide), await blockedCount()]).toEqual([[], [], undefined]);
          expect(story(s).slice(4)).toEqual([["settle", [3], 0]]);
        } finally {
          if (second) await stopBroker(second);
          await stopBroker(first);
          await use(shared);
        }
      }, 40_000);

      test("a fault that stays is tried once for each start of the broker, however many requests follow", async () => {
        const shared = broker;
        const first = await offlineBroker();
        let second: TestBroker | null = null;
        const attempts = async (at: TestBroker) =>
          (await Bun.file(`${at.env.CLAUDE_PEERS_LOG_DIR}/broker.log`).text()).split("stays blocked").length - 1;
        try {
          await use(first);
          const s = await started();
          writeDb(
            `CREATE TRIGGER inject_fault BEFORE INSERT ON roadmap_lot_facts
               WHEN NEW.kind = 'settle' BEGIN SELECT RAISE(ABORT, 'injected'); END`
          );
          markDone(s.lot.ids[0]!);
          for (let n = 0; n < 3; n++) expect((await list(s)).status).toBe(200);
          expect([await attempts(first), waiting(s)]).toEqual([1, [blocked("settle")]]);

          first.proc.kill();
          await first.proc.exited;
          second = await startBroker(
            { ...OFFLINE, CLAUDE_PEERS_DB: first.dbPath },
            { trustedOperators: [FIXTURE_OPERATOR.publicKey] }
          );
          await use({ ...second, dbPath: first.dbPath });
          for (let n = 0; n < 3; n++) expect((await list(s)).status).toBe(200);

          expect([await attempts(second), waiting(s)]).toEqual([1, [blocked("settle")]]);
        } finally {
          if (second) await stopBroker(second);
          await stopBroker(first);
          await use(shared);
        }
      }, 40_000);

      const manySends = (project: string, lotId: string, prefix: string, count: number) =>
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
         INSERT INTO roadmap_lot_dispatched
           (project_key, lot_id, epoch, card_id, operator_id, operation_id, mode, target_peer_id, sent_at)
         SELECT '${project}', '${lotId}', 1, '${prefix}-card-' || i, '${FIXTURE_OPERATOR_ID}', '${prefix}-' || i, 'wave', 'peer', 'then' FROM n`;
      /** Settles them where nothing drains, so that each leaves a row waiting for its fact. */
      const settledElsewhere = (prefix: string) =>
        `UPDATE roadmap_lot_dispatched SET settled_at = 'now' WHERE operation_id LIKE '${prefix}-%'`;
      /** An execution holding a ref, without which a settlement leaves nothing to write. */
      const seededExecution = (project: string, lotId: string) =>
        `INSERT INTO roadmap_lot_executions
           (project_key, lot_id, epoch, state, operator_id, group_id, run_ref, controller_ref, controller_peer_id, started_at, execution_ref)
         VALUES ('${project}', '${lotId}', 1, 'closed', 'op', 'g', 'run', 'ref', 'peer', 'then', '${project}-${lotId}')`;
      const waitingOf = (project: string, lotId: string) =>
        readDb(
          `SELECT 1 FROM roadmap_lot_pending_facts p JOIN roadmap_lot_dispatched d USING (operator_id, operation_id, card_id)
            WHERE d.project_key = ? AND d.lot_id = ?`,
          project,
          lotId
        ).length;

      test("a close writes every settlement of its lot before itself, oldest first, and drains no row of another lot", async () => {
        const s = await started();
        const namesake = "github.com/aaa/namesake";
        // Older rows, more than one batch: the head of the request takes the first 200 of them.
        writeDb(
          seededExecution(s.project, "sibling-lot"),
          seededExecution(namesake, s.lot.lotId),
          manySends(s.project, "sibling-lot", "sibling", 300),
          manySends(namesake, s.lot.lotId, "namesake", 10),
          settledElsewhere("sibling"),
          settledElsewhere("namesake"),
          manySends(s.project, s.lot.lotId, "own", 250),
          ...["own-7", "own-3", "own-5"].map(
            (operation) => `UPDATE roadmap_lot_dispatched SET settled_at = 'now' WHERE operation_id = '${operation}'`
          )
        );

        await ok(close(s, 1, { confirm_card_ids: [s.lot.ids[0]] }));

        const all = written(s);
        const kinds = all.map((fact) => fact.kind);
        const settled = all.flatMap((fact) => (fact.kind === "settle" ? fact.payload.sends.map((sent) => sent.card_id) : []));
        expect(settled.slice(0, 3)).toEqual(["own-card-7", "own-card-3", "own-card-5"]);
        expect([kinds.indexOf("close"), kinds.length, kinds.filter((kind) => kind === "settle").length]).toEqual([253, 254, 251]);
        expect(all.at(-1)!.parents).toEqual([all.at(-2)!.fact_id]);
        expect([waiting(s).length, waitingOf(s.project, "sibling-lot"), waitingOf(namesake, s.lot.lotId)]).toEqual([0, 100, 10]);
      });

      test("a resend writes the settlement of the send it replaces before itself, behind rows of another lot", async () => {
        const s = await started();
        writeDb(
          seededExecution(s.project, "backlog-lot"),
          manySends(s.project, "backlog-lot", "backlog", 1000),
          settledElsewhere("backlog")
        );

        expect((await send(s, 0, 1, assignTo(s.lead))).body.delivery).toBe("sent");

        expect(story(s).slice(2)).toEqual([["settle", [1], 0], ["send", [2], 0]]);
        expect(waitingOf(s.project, "backlog-lot")).toBeGreaterThan(0);
      });

      test("past 5000 waiting rows of its lot a close goes ahead of the rest, and the log says so", async () => {
        const s = await started();
        writeDb(manySends(s.project, s.lot.lotId, "deep", 5250), settledElsewhere("deep"));

        await ok(close(s, 1, { confirm_card_ids: [s.lot.ids[0]] }));

        const kinds = written(s).map((fact) => fact.kind);
        expect([kinds.indexOf("close"), kinds.length, waiting(s).length]).toEqual([5202, 5203, 51]);
        const log = await Bun.file(`${broker.env.CLAUDE_PEERS_LOG_DIR}/broker.log`).text();
        expect(log).toContain(`more than 5000 rows of lot ${s.lot.lotId} wait`);
        expect((await list(s)).status).toBe(200);
        expect(waiting(s)).toEqual([]);
      }, 60_000);

      test("exactly 5000 waiting rows of its lot all go ahead of a close, with no word of more", async () => {
        const s = await started();
        writeDb(manySends(s.project, s.lot.lotId, "brim", 200 + 5000 - 1), settledElsewhere("brim"));

        await ok(close(s, 1, { confirm_card_ids: [s.lot.ids[0]] }));

        const kinds = written(s).map((fact) => fact.kind);
        expect([kinds.indexOf("close"), kinds.length, waiting(s).length]).toEqual([5202, 5203, 0]);
        const log = await Bun.file(`${broker.env.CLAUDE_PEERS_LOG_DIR}/broker.log`).text();
        expect(log).not.toContain(`rows of lot ${s.lot.lotId} wait`);
      }, 60_000);

      /** Rows of the lot written here wait behind enough older ones that no request head reaches them. */
      const ownRowsBehind = (s: LotScenario, older: number) =>
        writeDb(
          seededExecution(s.project, "backlog-lot"),
          manySends(s.project, "backlog-lot", `older-${s.lot.lotId}`, older),
          settledElsewhere(`older-${s.lot.lotId}`),
          manySends(s.project, s.lot.lotId, `held-${s.lot.lotId}`, 3),
          settledElsewhere(`held-${s.lot.lotId}`)
        );

      test("a close whose own fact cannot be written gives back the rows it drained along with their facts", async () => {
        const s = await started();
        ownRowsBehind(s, 300);
        const held = () => [written(s).map((fact) => fact.kind), waiting(s), refs(s)];
        const before = held();

        let status = 0;
        await underFault(s, "close", async () => {
          status = (await close(s, 1, { confirm_card_ids: [s.lot.ids[0]] })).status;
        });

        expect(status).toBe(500);
        expect(held()).toEqual(before);
        expect(waitingOf(s.project, "backlog-lot")).toBe(100);
      });

      test("a resend whose own fact cannot be written gives back the rows it drained along with their facts", async () => {
        const s = await started();
        ownRowsBehind(s, 1000);
        const held = () => [written(s).map((fact) => fact.kind), waiting(s)];
        const before = held();

        let outcome: unknown[] = [];
        await underFault(s, "send", async () => {
          const { body } = await send(s, 0, 1, assignTo(s.lead));
          outcome = [body.delivery, body.reason];
        });

        expect(outcome).toEqual(["not-sent", "write-failed"]);
        expect(held()).toEqual(before);
        expect(waitingOf(s.project, "backlog-lot")).toBeGreaterThan(0);
      });

      test("a drain takes a bounded batch, the next takes the rest, and no row leaves without its fact", async () => {
        const s = await started();
        const many = 250;
        writeDb(
          "BEGIN",
          ...Array.from({ length: many }, (_, n) => seededSend(s, `bulk-${n}`, `bulk-card-${n}`)),
          "UPDATE roadmap_lot_dispatched SET settled_at = 'now' WHERE operation_id LIKE 'bulk-%'",
          "COMMIT"
        );
        const settled = () => written(s).filter((fact) => fact.kind === "settle").length;

        expect((await list(s)).status).toBe(200);

        // The batch a drain takes, pinned: a larger one would hold a request longer than the others.
        expect([settled(), waiting(s).length]).toEqual([200, many - 200]);
        expect((await list(s)).status).toBe(200);
        expect([settled(), waiting(s)]).toEqual([many, []]);
        // Each fact cites the one before it, across rows and across drains.
        const all = written(s);
        expect(all.slice(1).map((fact) => fact.parents)).toEqual(all.slice(0, -1).map((fact) => [fact.fact_id]));
      });

      test("a waiting row becomes the fact of its own send, whoever else holds the same operation and card", async () => {
        const s = await started();
        const [mine] = readDb<{ operation_id: string }>(
          "SELECT operation_id FROM roadmap_lot_dispatched WHERE project_key = ?",
          s.project
        );
        writeDb(seededSend(s, mine!.operation_id, s.lot.ids[0]!, "another-operator", "'then'"));
        markDone(s.lot.ids[0]!);

        expect((await list(s)).status).toBe(200);

        expect(written(s).slice(2).map((fact) => fact.payload)).toEqual([
          {
            sends: [
              {
                origin_broker_id: brokerId,
                operator_id: FIXTURE_OPERATOR_ID,
                operation_id: mine!.operation_id,
                card_id: s.lot.ids[0]!,
              },
            ],
          },
        ]);
      });

      test("each send and settlement takes the ref of its own lot, among lots and projects at the same epoch", async () => {
        const s = await lotScenario();
        const sibling = await createNamedLot(broker, s.project, "sibling", [{ title: "third" }]);
        writeDb(`UPDATE roadmap_items SET queue = 1 WHERE id = '${sibling.ids[0]}'`);
        const other: LotScenario = { ...s, lot: sibling };
        // The same lot ids held by a project that sorts first.
        writeDb(
          ...[s.lot.lotId, sibling.lotId].map(
            (lotId) => `INSERT INTO roadmap_lot_executions
               (project_key, lot_id, epoch, state, operator_id, group_id, run_ref, controller_ref, controller_peer_id, started_at, execution_ref)
             VALUES ('github.com/aaa/decoy', '${lotId}', 1, 'closed', 'op', 'g', 'run', 'ref', 'peer', 'then', 'decoy-${lotId}')`
          )
        );

        for (const lot of [s, other]) expect((await send(lot, 0, null)).body.delivery).toBe("sent");
        // Sent again once both executions are open, so that neither lot can take the other's ref by chance.
        for (const lot of [s, other]) expect((await send(lot, 0, 1, assignTo(s.lead))).body.delivery).toBe("sent");
        markDone(s.lot.ids[0]!, sibling.ids[0]!);
        expect((await list(s)).status).toBe(200);

        for (const lot of [s, other]) {
          const ref = executions(lot).find((row) => row.lot_id === lot.lot.lotId)!.execution_ref as string;
          expect(written(lot).map((fact) => [fact.kind, fact.execution_ref])).toEqual(
            ["start", "send", "settle", "send", "claim", "settle"].map((kind) => [kind, ref])
          );
          // One drain wrote both last settlements, each after its own lot's claim.
          const all = written(lot);
          expect(all.slice(1).map((fact) => fact.parents)).toEqual(all.slice(0, -1).map((fact) => [fact.fact_id]));
        }
      });

      test("a request refused for its bearer drains nothing", async () => {
        const shared = broker;
        const guarded = await offlineBroker({ CLAUDE_PEERS_BROKER_TOKEN: "drain-bearer" });
        try {
          await use(guarded);
          const s = { project: "github.com/vocsap/bearer", lot: { lotId: "bearer-lot" } } as LotScenario;
          writeDb(
            `INSERT INTO roadmap_lot_executions
               (project_key, lot_id, epoch, state, operator_id, group_id, run_ref, controller_ref, controller_peer_id, started_at, execution_ref)
             VALUES ('${s.project}', '${s.lot.lotId}', 1, 'closed', 'op', 'g', 'run', 'ref', 'peer', 'then', 'bearer-ref')`,
            seededSend(s, "bearer-operation", "bearer-card"),
            "UPDATE roadmap_lot_dispatched SET settled_at = 'now' WHERE operation_id = 'bearer-operation'"
          );
          const listed = async (bearer: string) =>
            (
              await fetch(`${guarded.url}/roadmap/list`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
                body: JSON.stringify({ project_key: s.project }),
              })
            ).status;

          expect(await listed("wrong-bearer")).toBe(401);
          expect([waiting(s), written(s)]).toEqual([[unblocked("settle")], []]);

          expect(await listed("drain-bearer")).toBe(200);
          expect([waiting(s), written(s).map((fact) => fact.kind)]).toEqual([[], ["settle"]]);
        } finally {
          await stopBroker(guarded);
          await use(shared);
        }
      }, 30_000);

      test("a foreign origin of 8 or 64 characters is stored and served, one outside that grammar leaves nothing", async () => {
        const guarded = await offlineBroker({ CLAUDE_PEERS_BROKER_TOKEN: "origin-bearer" });
        try {
          const replica = async (route: string, body: Record<string, unknown>) => {
            const res = await fetch(`${guarded.url}${route}`, {
              method: "POST",
              headers: { "content-type": "application/json", authorization: "Bearer origin-bearer" },
              body: JSON.stringify({ replica_id: "origin-replica-01", ...body }),
            });
            return { status: res.status, body: (await res.json()) as { code?: string; facts?: LotFact[] } };
          };
          const pushed = async (origin: string) => {
            const id = `origin-${origin.length}-${origin.at(-1)}`;
            const fact = {
              fact_id: id,
              origin_broker_id: origin,
              project_key: "github.com/vocsap/origin",
              lot_id: "origin-lot",
              execution_ref: `run-${id}`,
              kind: "start",
              parents: [],
              frontier: { seen_facts: [], accepted_closed_predecessors: [] },
              payload: { epoch: 1 },
            };
            const res = await replica("/roadmap/sync/push", { facts: [fact] });
            return [res.status, res.body.code];
          };
          const [shortest, widest] = ["a".repeat(8), "b".repeat(64)];

          for (const origin of [shortest, widest]) expect([origin, await pushed(origin)]).toEqual([origin, [200, undefined]]);
          for (const origin of ["c".repeat(7), "d".repeat(65), "origin_underscore"]) {
            expect([origin, await pushed(origin)]).toEqual([origin, [400, "lot_fact_invalid"]]);
          }
          const twin = (fact_id: string, origin_broker_id: string) => ({
            fact_id,
            origin_broker_id,
            project_key: "github.com/vocsap/origin",
            lot_id: "origin-lot",
            execution_ref: `run-origin-8-a`,
            kind: "close",
            parents: [],
            payload: {},
          });
          const rival = await replica("/roadmap/sync/push", { facts: [twin("run-twin-second", widest)] });
          expect([rival.status, rival.body.code], "one execution under a second origin").toEqual([400, "lot_fact_origin"]);

          const db = openBrokerDb(guarded.dbPath, { readonly: true });
          try {
            expect(db.query("SELECT origin_broker_id AS origin FROM roadmap_lot_facts ORDER BY seq").all()).toEqual([
              { origin: shortest },
              { origin: widest },
            ]);
          } finally {
            db.close();
          }
          const page = await replica("/roadmap/sync/pull", { since_rev: 0, lot_offline_protocol: 1 });
          expect(page.body.facts?.map((fact) => fact.origin_broker_id)).toEqual([shortest, widest]);
        } finally {
          await stopBroker(guarded);
        }
      }, 30_000);

      test("a default queue send writes no fact and leaves nothing waiting", async () => {
        const s = await scenario();
        const [item] = await queuedWave(s, 1);
        expect((await dispatch(s, "execute", intentFor(s, [item!]))).body.delivery).toBe("sent");

        await ok(asOperator(item!.id, { status: "done" }));

        expect(readDb("SELECT settled_as FROM roadmap_lot_dispatched WHERE project_key = ?", s.project)).toEqual([
          { settled_as: "card_closed" },
        ]);
        expect(readDb("SELECT kind FROM roadmap_lot_facts WHERE project_key = ?", s.project)).toEqual([]);
        expect(
          readDb(
            `SELECT p.seq FROM roadmap_lot_pending_facts p
               JOIN roadmap_lot_dispatched d USING (operator_id, operation_id, card_id) WHERE d.project_key = ?`,
            s.project
          )
        ).toEqual([]);
      });

      test("an execution that has a ref keeps writing its facts after a restart with the flag off", async () => {
        const shared = broker;
        const first = await offlineBroker();
        let second: TestBroker | null = null;
        try {
          await use(first);
          const s = await started();
          const origin = brokerId;
          endRun(s.run);
          first.proc.kill();
          await first.proc.exited;
          second = await startBroker(
            { CLAUDE_PEERS_DB: first.dbPath },
            { trustedOperators: [FIXTURE_OPERATOR.publicKey] }
          );
          await use({ ...second, dbPath: first.dbPath });

          expect(refs(s).map((r) => r[1])).toEqual(["interrupted"]);
          expect(written(s).map((f) => f.kind)).toEqual(["start", "send", "interrupt"]);

          const next = await nextWindow(s);
          await ok(route("resume", resumeBody(s, next.lead, next.run, 1)));
          expect(refs(s)[1]![2]).toBeNull();
          const [start, sent, interrupt] = written(s);
          expect(written(s).map((f) => [f.kind, f.origin_broker_id, f.parents])).toEqual([
            ["start", origin, []],
            ["send", origin, [start!.fact_id]],
            ["interrupt", origin, [sent!.fact_id]],
            ["close", origin, [interrupt!.fact_id]],
          ]);
        } finally {
          if (second) await stopBroker(second);
          await stopBroker(first);
          await use(shared);
        }
      }, 40_000);
    });
  });

  test("a default queue send is recorded under the default lot and epoch 0", async () => {
    const s = await scenario();
    const items = await queuedWave(s);

    expect((await dispatch(s, "execute", intentFor(s, items))).body.delivery).toBe("sent");

    expect(
      readDb(
        "SELECT card_id, lot_id, epoch, target_peer_id FROM roadmap_lot_dispatched WHERE project_key = ? ORDER BY card_id",
        s.project
      )
    ).toEqual(items.map((i) => ({ card_id: i.id, lot_id: "default", epoch: 0, target_peer_id: s.lead.peer_id })));
  });

  test("a replica broker starts no lot", async () => {
    const replica = await startBroker(
      { CLAUDE_PEERS_BROKER_URL: "http://127.0.0.1:1", CLAUDE_PEERS_OFFLINE_REPLICA: "1" },
      { trustedOperators: [FIXTURE_OPERATOR.publicKey] }
    );
    try {
      const secret = `atomic-lot-replica-${replica.port}`;
      const group = { id: await groupId(secret), hash: await sha256Hex(secret) };
      const project = `github.com/vocsap/atomic-lot-replica-${replica.port}`;
      const run = await mintRunCredential(replica, group, project);
      const lead = await registerAttestedInstance(replica, run, "lot-host", "/atomic/replica-lead", {
        project_key: project,
      });
      expect(lead.status, JSON.stringify(lead.body)).toBe(200);
      const s: Scenario = { group, project, lead: lead.body, worker: lead.body };
      const created = await card(s, {}, replica);
      const db = openBrokerDb(replica.dbPath);
      db.run(
        "INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at) VALUES (?, 'mirrored-lot', 'mirrored', 'deck', ?)",
        [project, new Date().toISOString()]
      );
      db.run("UPDATE roadmap_items SET lot_id = 'mirrored-lot', queue = 1 WHERE id = ?", [created.id]);
      db.close();
      const health = await get<{ atomic_dispatch: AtomicDispatchCapability }>(`${replica.url}/health`);
      const items = await reread(s, [created.id], replica);
      const intent = intentFor(
        s,
        items,
        { lot: { lot_id: "mirrored-lot", epoch: null, closed_epoch: 0 } },
        health.body.atomic_dispatch.broker_id
      );

      const res = await post<Reply>(
        `${replica.url}/roadmap/dispatch-atomic`,
        deckAuthored({ action: "execute", intent, group_secret_hash: group.hash, run_ref: run.run }, "/roadmap/dispatch-atomic")
      );

      expect([res.body.delivery, res.body.reason], JSON.stringify(res.body)).toEqual([
        "not-sent",
        "lot_execution_replica",
      ]);
    } finally {
      await stopBroker(replica);
    }
  }, 30_000);
});
