// Workflow lane: atomic dispatch-queue rewrite via /roadmap/reorder.

import { test, expect, beforeAll, beforeEach, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startBroker, stopBroker, post, get, livePid, type TestBroker , deckAuthored, lotAuthored, openBrokerDb } from "./_helper.ts";
import type { RoadmapItem } from "../shared/types.ts";
import type { RoadmapLot } from "../shared/roadmap-lot.ts";
import { queuedItems } from "../desktop/src/shared/workflow.ts";
import type { RoadmapItem as DeckRoadmapItem } from "../desktop/src/shared/types.ts";

let broker: TestBroker;
const KEY = "github.com/test/reorder-repo";

beforeAll(async () => {
  broker = await startBroker();
});
afterAll(async () => {
  await stopBroker(broker);
});

async function upsert(fields: Record<string, unknown>) {
  // Card 39c40571 layer 2: by:'deck' carries an operator signature now.
  return post<{ item: RoadmapItem } | { error: string }>(
    `${broker.url}/roadmap/upsert`,
    deckAuthored({ project_key: KEY, ...fields }, "/roadmap/upsert")
  );
}

async function reorder(fields: Record<string, unknown>) {
  return post<{ items: RoadmapItem[] } | { error: string }>(
    `${broker.url}/roadmap/reorder`,
    deckAuthored({ project_key: KEY, ...fields }, "/roadmap/reorder")
  );
}

async function create(title: string, extra: Record<string, unknown> = {}): Promise<RoadmapItem> {
  const res = await upsert({ title, status: "planned", ...extra });
  expect(res.status).toBe(200);
  return (res.body as { item: RoadmapItem }).item;
}

// D2 (card f12e34f1 lot 1) refuses any reorder whose `ids` omits a card the
// PROJECT already has queued -- every test below shares KEY, so a card left
// queued by one test would make the next test's own reorder calls fail on
// coverage for a reason that has nothing to do with what that test means to
// exercise. `ids: []` is exempt from the coverage check (see D2's own
// comment in broker.ts), so this always succeeds regardless of prior state.
beforeEach(async () => {
  await reorder({ ids: [], waves: [] });
});

test("reorder rewrites the whole queue: full-coverage ids get 1..N in the given order", async () => {
  const a = await create("wf a", { queue: 1 });
  const b = await create("wf b", { queue: 2 });
  const c = await create("wf c"); // unqueued so far

  const res = await reorder({ ids: [c.id, a.id, b.id], waves: [[c.id], [a.id], [b.id]] });
  expect(res.status).toBe(200);
  const items = (res.body as { items: RoadmapItem[] }).items;
  expect(items.map((i) => i.id)).toEqual([c.id, a.id, b.id]);
  expect(items.map((i) => i.queue)).toEqual([1, 2, 3]);
});

test("D2: reorder REFUSES an ids that omits a card the project currently has queued, and touches nothing", async () => {
  const a = await create("wf d2 a", { queue: 1 });
  const b = await create("wf d2 b", { queue: 2 });
  const c = await create("wf d2 c"); // unqueued so far

  // Non-vacuity probe: the coverage check's own query must see a NON-EMPTY
  // currently-queued set here, or the negative assertion below would pass
  // vacuously (a broken/over-scoped WHERE clause finding zero missing ids
  // for ANY `ids`, including a genuinely incomplete one).
  const before = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/list`, {
    project_key: KEY,
  });
  const queuedBefore = before.body.items.filter((i) => i.queue !== null);
  expect(queuedBefore.length).toBeGreaterThan(0);
  expect(queuedBefore.map((i) => i.id).sort()).toEqual([a.id, b.id].sort());

  // c joins, but b (currently queued) is omitted -- the exact shape that
  // used to silently desenfile it.
  const res = await reorder({ ids: [c.id, a.id], waves: [[c.id], [a.id]] });
  expect(res.status).toBe(400);
  expect((res.body as { error: string }).error).toContain(b.id);

  // Whole-batch refusal (transaction): a and b's ranks are untouched, c is
  // still unqueued.
  const after = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/list`, {
    project_key: KEY,
  });
  expect(after.body.items.find((i) => i.id === a.id)?.queue).toBe(1);
  expect(after.body.items.find((i) => i.id === b.id)?.queue).toBe(2);
  expect(after.body.items.find((i) => i.id === c.id)?.queue).toBeNull();
});

test("an empty ids array clears the queue entirely", async () => {
  const a = await create("wf clear", { queue: 1 });
  const res = await reorder({ ids: [], waves: [] });
  expect(res.status).toBe(200);
  expect((res.body as { items: RoadmapItem[] }).items).toEqual([]);
  const list = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/list`, {
    project_key: KEY,
  });
  const a2 = list.body.items.find((i) => i.id === a.id);
  expect(a2?.queue).toBeNull();
  expect(a2?.updated_by).toBe("deck");
});

test("reorder validates authorship, project scope, duplicates and closed items", async () => {
  const a = await create("wf valid");
  const done = await create("wf done");
  await upsert({ id: done.id, status: "done" });

  // Sent RAW, not through the signing helper: the helper stamps by:'deck' over
  // whatever the caller passed, so routing this case through it would have
  // tested the helper instead of the empty-author rule.
  const noAuthor = await post<{ error: string }>(`${broker.url}/roadmap/reorder`, {
    project_key: KEY,
    ids: [a.id],
    by: "",
  });
  expect(noAuthor.status).toBe(400);
  expect((await reorder({ ids: "nope" })).status).toBe(400);
  expect((await reorder({ ids: [a.id, a.id] })).status).toBe(400);
  expect((await reorder({ ids: ["missing-id"] })).status).toBe(404);
  expect((await reorder({ ids: [done.id] })).status).toBe(400);

  // Foreign project: the same id under another key is unknown.
  const foreign = await reorder({ project_key: "github.com/test/other", ids: [a.id] });
  expect(foreign.status).toBe(404);

  // A failed rewrite must not have touched the queue (transaction).
  await reorder({ ids: [a.id], waves: [[a.id]] });
  const before = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/list`, {
    project_key: KEY,
  });
  expect(before.body.items.find((i) => i.id === a.id)?.queue).toBe(1)
  expect((await reorder({ ids: [a.id, "missing-id"] })).status).toBe(404);
  const after = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/list`, {
    project_key: KEY,
  });
  expect(after.body.items.find((i) => i.id === a.id)?.queue).toBe(1);
});

test("reorder refuses the WHOLE batch, naming the offending id, when any item is inactive (403)", async () => {
  const a = await create("wf inactive a");
  const parked = await create("wf inactive parked", { inactive: true });

  const res = await reorder({ ids: [a.id, parked.id] });
  expect(res.status).toBe(403);
  expect((res.body as { error: string }).error).toContain(parked.id);

  // Whole-batch refusal: `a`'s queue must be untouched too (transaction).
  const list = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/list`, {
    project_key: KEY,
  });
  expect(list.body.items.find((i) => i.id === a.id)?.queue).toBeNull();
  expect(list.body.items.find((i) => i.id === parked.id)?.queue).toBeNull();
});

test("NEGATIVE CONTROL: a batch with no inactive item reorders normally", async () => {
  const a = await create("wf active a");
  const b = await create("wf active b");

  const res = await reorder({ ids: [a.id, b.id], waves: [[a.id], [b.id]] });
  expect(res.status).toBe(200);
  const items = (res.body as { items: RoadmapItem[] }).items;
  expect(items.map((i) => i.queue)).toEqual([1, 2]);
});

test("reorder caps the ids array", async () => {
  const ids = Array.from({ length: 501 }, (_, i) => `id-${i}`);
  expect((await reorder({ ids })).status).toBe(400);
});

// Waves (roadmap card 42edc88b phase 1): additive optional grouping of ids
// into queue-position ties.

test("waves that flatten to exactly ids stamp same-wave items with a tied queue", async () => {
  const a = await create("wf wave a");
  const b = await create("wf wave b");
  const c = await create("wf wave c");

  const res = await reorder({ ids: [a.id, b.id, c.id], waves: [[a.id], [b.id, c.id]] });
  expect(res.status).toBe(200);
  const items = (res.body as { items: RoadmapItem[] }).items;
  const byId = new Map(items.map((i) => [i.id, i]));
  expect(byId.get(a.id)?.queue).toBe(1);
  expect(byId.get(b.id)?.queue).toBe(2);
  expect(byId.get(c.id)?.queue).toBe(2);
});

// D1 (card f12e34f1 lot 1): `waves` is the only way to express a tie, so
// omitting it must refuse the request rather than stamp a flat 1..N order.
test("D1: reorder REFUSES a request whose waves field is omitted entirely", async () => {
  const a = await create("wf noWaves a");
  const b = await create("wf noWaves b");
  const res = await reorder({ ids: [a.id, b.id] });
  expect(res.status).toBe(400);
  expect((res.body as { error: string }).error).toContain("waves");

  // Whole-batch refusal: nothing got queued by the rejected request.
  const list = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/list`, {
    project_key: KEY,
  });
  expect(list.body.items.find((i) => i.id === a.id)?.queue).toBeNull();
  expect(list.body.items.find((i) => i.id === b.id)?.queue).toBeNull();
});

test("waves rejected when they do not flatten to exactly ids (set mismatch, order mismatch, length mismatch)", async () => {
  const a = await create("wf mismatch a");
  const b = await create("wf mismatch b");

  // Order mismatch: same set, wrong order.
  expect((await reorder({ ids: [a.id, b.id], waves: [[b.id], [a.id]] })).status).toBe(400);
  // Set mismatch: an id in waves that is not in ids.
  expect((await reorder({ ids: [a.id], waves: [[a.id, b.id]] })).status).toBe(400);
  // Length mismatch: waves flattens to fewer ids than ids.
  expect((await reorder({ ids: [a.id, b.id], waves: [[a.id]] })).status).toBe(400);
});

test("waves rejects an empty wave", async () => {
  const a = await create("wf empty wave");
  expect((await reorder({ ids: [a.id], waves: [[], [a.id]] })).status).toBe(400);
});

test("a directive-kind item may not share a wave of size > 1, but a singleton wave is fine", async () => {
  const feature = await create("wf directive peer");
  const directive = await create("wf directive card", {
    kind: "directive",
    directive: "clear",
  });

  // Grouped with another item: rejected.
  const grouped = await reorder({
    ids: [feature.id, directive.id],
    waves: [[feature.id, directive.id]],
  });
  expect(grouped.status).toBe(400);

  // Alone in its own wave: accepted.
  const singleton = await reorder({
    ids: [feature.id, directive.id],
    waves: [[feature.id], [directive.id]],
  });
  expect(singleton.status).toBe(200);
});

const DIRECTIVE = { kind: "directive", directive: "clear" };

async function storedCards(): Promise<RoadmapItem[]> {
  return (await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/list`, { project_key: KEY })).body.items;
}

/** The upsert is refused over `directiveId` (a new card has no id the caller knows) and no card changes. */
async function expectSoloWaveRefusal(fields: Record<string, unknown>, directiveId?: string): Promise<void> {
  const before = await storedCards();
  const res = await upsert(fields);
  const error = directiveId
    ? `directive item '${directiveId}' must be in a singleton wave`
    : expect.stringMatching(/^directive item '[0-9a-f-]{36}' must be in a singleton wave$/);
  expect([res.status, res.body]).toEqual([400, { error }]);
  expect(await storedCards()).toEqual(before);
}

test("upsert refuses turning a card of a shared wave into a directive", async () => {
  const a = await create("solo kind a", { queue: 1 });
  await create("solo kind a mate", { queue: 1 });
  await expectSoloWaveRefusal({ id: a.id, ...DIRECTIVE }, a.id);
});

test("upsert refuses turning a card of a shared wave into a directive when the same rank is sent again", async () => {
  const b = await create("solo kind b", { queue: 1 });
  await create("solo kind b mate", { queue: 1 });
  await expectSoloWaveRefusal({ id: b.id, ...DIRECTIVE, queue: 1 }, b.id);
});

test("upsert refuses creating a directive in an occupied wave", async () => {
  await create("solo create occupant", { queue: 1 });
  await expectSoloWaveRefusal({ title: "solo create directive", ...DIRECTIVE, queue: 1 });
});

test("upsert refuses creating a card in the wave of a directive", async () => {
  const directive = await create("solo create holder", { ...DIRECTIVE, queue: 1 });
  await expectSoloWaveRefusal({ title: "solo create plain", queue: 1 }, directive.id);
});

test("upsert refuses moving a directive into an occupied wave", async () => {
  await create("solo move occupant", { queue: 1 });
  const directive = await create("solo move directive", DIRECTIVE);
  await expectSoloWaveRefusal({ id: directive.id, queue: 1 }, directive.id);
});

test("upsert refuses moving a card into the wave of a directive", async () => {
  const directive = await create("solo move holder", { ...DIRECTIVE, queue: 1 });
  const plain = await create("solo move plain");
  await expectSoloWaveRefusal({ id: plain.id, queue: 1 }, directive.id);
});

test("upsert turns a card into a directive when it is alone in its wave or out of the queue", async () => {
  const alone = await create("solo allowed alone", { queue: 1 });
  const unqueued = await create("solo allowed unqueued");
  for (const card of [alone, unqueued]) {
    const res = await upsert({ id: card.id, ...DIRECTIVE });
    expect([card.title, res.status]).toEqual([card.title, 200]);
  }
});

test("a wave already mixed stays editable as long as no card enters it or becomes a directive", async () => {
  const directive = await create("mixed directive", { queue: 1 });
  const mate = await create("mixed mate", { queue: 1 });
  sqlOnBroker("UPDATE roadmap_items SET kind = 'directive', directive = 'clear' WHERE id = ?", directive.id);

  for (const write of [
    { id: directive.id, title: "mixed directive renamed", ...DIRECTIVE, queue: 1 },
    { id: mate.id, title: "mixed mate renamed", kind: "bug", queue: 1 },
    { id: mate.id, queue: 2 },
  ]) {
    const res = await upsert(write);
    expect([write, res.status]).toEqual([write, 200]);
  }
});

test("a card of a named lot is not judged against the default-lot wave of the same rank", async () => {
  const lot = await createLot(KEY, "solo wave lot");
  const held = await create("lot held");
  expect((await moveLot(KEY, [held.id], null, lot.id)).status).toBe(200);
  sqlOnBroker("UPDATE roadmap_items SET kind = 'directive', directive = 'clear', queue = 1 WHERE id = ?", held.id);
  await create("default lot at the same rank", { queue: 1 });
  await create("default lot sharing that rank", { queue: 1 });

  const res = await upsert({ id: held.id, title: "lot directive retitled", ...DIRECTIVE, queue: 1 });

  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(storedPlace(held.id)).toEqual([lot.id, 1]);
});

test("an empty waves array alongside an empty ids array clears the queue", async () => {
  const a = await create("wf clear via waves", { queue: 1 });
  const res = await reorder({ ids: [], waves: [] });
  expect(res.status).toBe(200);
  expect((res.body as { items: RoadmapItem[] }).items).toEqual([]);
  const list = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/list`, {
    project_key: KEY,
  });
  expect(list.body.items.find((i) => i.id === a.id)?.queue).toBeNull();
});

// Reviewer NIT (12d9048): the broker trimmed `ids` (via cleanList) but
// compared it to a raw, untrimmed `waves.flat()`. Symmetric trim fix.

test("wave ids padded the same way as ids are accepted (symmetric trim)", async () => {
  const a = await create("wf trim a");
  const b = await create("wf trim b");

  const res = await reorder({ ids: [` ${a.id} `, b.id], waves: [[` ${a.id} `], [b.id]] });
  expect(res.status).toBe(200);
  const items = (res.body as { items: RoadmapItem[] }).items;
  expect(items.map((i) => i.id)).toEqual([a.id, b.id]);
});

test("a non-string or whitespace-only wave id is rejected explicitly, not silently dropped", async () => {
  const a = await create("wf bad wave id");

  const nonString = await reorder({ ids: [a.id], waves: [[123 as unknown as string]] });
  expect(nonString.status).toBe(400);

  const blank = await reorder({ ids: [a.id], waves: [["   "]] });
  expect(blank.status).toBe(400);
});

// V-A (roadmap card f12e34f1 lot 1): a reorder touching a card locked by a
// DIFFERENT group is refused (409); the caller's own group, and the
// operator ('deck'), keep authority over it -- same convention as
// handleRoadmapUpsert's own lock guard.

async function registerPeer(
  host: string,
  groupId: string
): Promise<{ peer_id: string; instance_token: string }> {
  const res = await post<{ peer_id: string; instance_token: string }>(`${broker.url}/register`, {
    pid: livePid(),
    cwd: "/tmp/va-reorder-repo",
    git_root: null,
    tty: null,
    summary: "",
    host,
    client_pid: livePid(),
    claude_cli_pid: 1,
    project_key: KEY,
    group_id: groupId,
    group_secret_hash: null,
  });
  expect(res.status).toBe(200);
  return res.body;
}

test("V-A: reorder REFUSES touching the rank of a card locked by a DIFFERENT group, whole batch", async () => {
  const owner = await registerPeer("h-va-refuse-owner", "va-refuse-group-owner");
  const outsider = await registerPeer("h-va-refuse-outsider", "va-refuse-group-outsider");

  const locked = await post<{ item: RoadmapItem }>(`${broker.url}/roadmap/upsert`, {
    project_key: KEY,
    by: owner.peer_id,
    instance_token: owner.instance_token,
    title: "wf va locked",
    status: "in_progress",
  });
  expect(locked.body.item.locked).toBe(true);
  const free = await create("wf va free");

  const res = await post<{ error: string }>(`${broker.url}/roadmap/reorder`, {
    project_key: KEY,
    by: outsider.peer_id,
    instance_token: outsider.instance_token,
    ids: [locked.body.item.id, free.id],
    waves: [[locked.body.item.id], [free.id]],
  });
  expect(res.status).toBe(409);
  expect(res.body.error).toContain(locked.body.item.id);

  // Whole-batch refusal: the free card was not queued either.
  const list = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/list`, {
    project_key: KEY,
  });
  expect(list.body.items.find((i) => i.id === free.id)?.queue).toBeNull();
});

// NEGATIVE CONTROL, both directions: neither the true owner's own group nor
// the operator is blocked by the guard the test above measured.

test("V-A NEGATIVE CONTROL: reorder ALLOWS a card locked by a peer in the caller's OWN group", async () => {
  const owner = await registerPeer("h-va-same-owner", "va-same-group");
  const teammate = await registerPeer("h-va-same-teammate", "va-same-group");

  const locked = await post<{ item: RoadmapItem }>(`${broker.url}/roadmap/upsert`, {
    project_key: KEY,
    by: owner.peer_id,
    instance_token: owner.instance_token,
    title: "wf va same-group locked",
    status: "in_progress",
  });
  expect(locked.body.item.locked).toBe(true);

  const res = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/reorder`, {
    project_key: KEY,
    by: teammate.peer_id,
    instance_token: teammate.instance_token,
    ids: [locked.body.item.id],
    waves: [[locked.body.item.id]],
  });
  expect(res.status).toBe(200);
});

test("V-A NEGATIVE CONTROL: the operator ('deck') keeps cross-group authority over a locked card", async () => {
  const owner = await registerPeer("h-va-deck-owner", "va-deck-group");
  const locked = await post<{ item: RoadmapItem }>(`${broker.url}/roadmap/upsert`, {
    project_key: KEY,
    by: owner.peer_id,
    instance_token: owner.instance_token,
    title: "wf va deck locked",
    status: "in_progress",
  });
  expect(locked.body.item.locked).toBe(true);

  const res = await reorder({ ids: [locked.body.item.id], waves: [[locked.body.item.id]] });
  expect(res.status).toBe(200);
});

// V-A composes with D2's empty-ids exemption: an empty `ids` skips the
// per-id loop entirely, yet the transaction still unqueues every currently
// queued row of the project -- the same rank-moving act V-A refuses above,
// applied to rows the loop never saw.

test("V-A: an empty-ids clear REFUSES to unqueue a card locked by a DIFFERENT group", async () => {
  const owner = await registerPeer("h-va-clear-owner", "va-clear-group-owner");
  const outsider = await registerPeer("h-va-clear-outsider", "va-clear-group-outsider");

  const locked = await post<{ item: RoadmapItem }>(`${broker.url}/roadmap/upsert`, {
    project_key: KEY,
    by: owner.peer_id,
    instance_token: owner.instance_token,
    title: "wf va clear locked",
    status: "in_progress",
  });
  expect(locked.body.item.locked).toBe(true);
  await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/reorder`, {
    project_key: KEY,
    by: owner.peer_id,
    instance_token: owner.instance_token,
    ids: [locked.body.item.id],
    waves: [[locked.body.item.id]],
  });

  const res = await post<{ error: string }>(`${broker.url}/roadmap/reorder`, {
    project_key: KEY,
    by: outsider.peer_id,
    instance_token: outsider.instance_token,
    ids: [],
    waves: [],
  });
  expect(res.status).toBe(409);
  expect(res.body.error).toContain(locked.body.item.id);

  const after = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/list`, {
    project_key: KEY,
  });
  expect(after.body.items.find((i) => i.id === locked.body.item.id)?.queue).toBe(1);
});

test("V-A NEGATIVE CONTROL: an empty-ids clear from the SAME group, or 'deck', still empties a queue holding a locked card", async () => {
  const owner = await registerPeer("h-va-clear-ok-owner", "va-clear-ok-group");
  const teammate = await registerPeer("h-va-clear-ok-teammate", "va-clear-ok-group");

  const locked = await post<{ item: RoadmapItem }>(`${broker.url}/roadmap/upsert`, {
    project_key: KEY,
    by: owner.peer_id,
    instance_token: owner.instance_token,
    title: "wf va clear ok locked",
    status: "in_progress",
  });
  await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/reorder`, {
    project_key: KEY,
    by: owner.peer_id,
    instance_token: owner.instance_token,
    ids: [locked.body.item.id],
    waves: [[locked.body.item.id]],
  });

  const sameGroup = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/reorder`, {
    project_key: KEY,
    by: teammate.peer_id,
    instance_token: teammate.instance_token,
    ids: [],
    waves: [],
  });
  expect(sameGroup.status).toBe(200);

  // Re-queue it, then confirm 'deck' clears past it too.
  await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/reorder`, {
    project_key: KEY,
    by: owner.peer_id,
    instance_token: owner.instance_token,
    ids: [locked.body.item.id],
    waves: [[locked.body.item.id]],
  });
  const deckClear = await reorder({ ids: [], waves: [] });
  expect(deckClear.status).toBe(200);
});

test("reorder and dequeue move the queue and leave every card's content date alone", async () => {
  const a = await create("wf date a", { queue: 1 });
  const b = await create("wf date b", { queue: 2 });
  const pinned = "2020-01-01T00:00:00.000Z";
  const db = openBrokerDb(broker.dbPath);
  db.run("UPDATE roadmap_items SET content_updated_at = ? WHERE id IN (?, ?)", [pinned, a.id, b.id]);
  db.close();

  const swapped = await reorder({ ids: [b.id, a.id], waves: [[b.id], [a.id]] });
  expect(swapped.status).toBe(200);
  const items = (swapped.body as { items: RoadmapItem[] }).items;
  expect(items.map((i) => [i.id, i.queue])).toEqual([[b.id, 1], [a.id, 2]]);
  expect(items.map((i) => i.content_updated_at), "a rewritten rank dates nothing").toEqual([pinned, pinned]);

  const dequeued = await upsert({ id: a.id, queue: null });
  const afterDequeue = (dequeued.body as { item: RoadmapItem }).item;
  expect(afterDequeue.queue).toBeNull();
  expect(afterDequeue.status).toBe("planned");
  expect(afterDequeue.content_updated_at, "a dequeue planned -> planned dates nothing").toBe(pinned);
});

test("a status-only patch to done or archived drops the card's queue rank", async () => {
  const toDone = await create("wf terminal done", { queue: 1 });
  const toArchived = await create("wf terminal archived", { queue: 2 });
  expect(toDone.queue, "non-vacuity: the card starts ranked").toBe(1);

  const done = await upsert({ id: toDone.id, status: "done" });
  expect(done.status).toBe(200);
  expect((done.body as { item: RoadmapItem }).item.queue, "done keeps no rank").toBeNull();

  const archived = await upsert({ id: toArchived.id, status: "archived" });
  expect(archived.status).toBe(200);
  expect((archived.body as { item: RoadmapItem }).item.queue, "archived keeps no rank").toBeNull();
});

test("a legacy done card with a rank does not block a reorder of the active set, and loses its rank", async () => {
  const active = await create("wf legacy active", { queue: 1 });
  const legacy = await create("wf legacy done");
  const db = openBrokerDb(broker.dbPath);
  db.run("UPDATE roadmap_items SET status = 'done', queue = 7, lot_id = 'default' WHERE id = ?", [legacy.id]);
  const seeded = db.query("SELECT status, queue FROM roadmap_items WHERE id = ?").get(legacy.id);
  expect(seeded, "non-vacuity: the legacy row is done and ranked").toEqual({ status: "done", queue: 7 });

  const res = await reorder({ ids: [active.id], waves: [[active.id]] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect((res.body as { items: RoadmapItem[] }).items.map((i) => [i.id, i.queue])).toEqual([[active.id, 1]]);

  const after = db.query("SELECT queue FROM roadmap_items WHERE id = ?").get(legacy.id);
  db.close();
  expect(after, "the wide unqueue UPDATE cleans the legacy rank").toEqual({ queue: null });
});

test("a card created done with a rank is stored unranked, and a ranked card created planned keeps its rank", async () => {
  const ranked = await create("wf born planned", { queue: 1 });
  expect(ranked.queue, "negative control: a non-terminal birth keeps its rank").toBe(1);

  const born = await create("wf born done", { status: "done", queue: 2 });
  expect(born.status).toBe("done");
  expect(born.queue, "a terminal birth stores no rank").toBeNull();
  const reordered = await reorder({ ids: [ranked.id], waves: [[ranked.id]] });
  expect(reordered.status, JSON.stringify(reordered.body)).toBe(200);
});

test("archiving a ranked card drops its rank, so the active set reorders without it", async () => {
  const kept = await create("wf archive kept", { queue: 1 });
  const archived = await create("wf archive gone", { queue: 2 });
  const res = await post<{ item: RoadmapItem }>(`${broker.url}/roadmap/archive`, deckAuthored({ id: archived.id }, "/roadmap/archive"));
  expect(res.status).toBe(200);
  expect(res.body.item.status).toBe("archived");
  expect(res.body.item.queue, "an archived card holds no rank").toBeNull();

  const reordered = await reorder({ ids: [kept.id], waves: [[kept.id]] });
  expect(reordered.status, JSON.stringify(reordered.body)).toBe(200);
});

const lotPost = async <T = { error: string }>(path: string, body: Record<string, unknown>) =>
  post<T>(`${broker.url}${path}`, await lotAuthored(broker, path, body));

async function createLot(project: string, name = "lot"): Promise<RoadmapLot> {
  const res = await lotPost<{ lot: RoadmapLot }>("/roadmap/lot/create", { project_key: project, name });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.lot;
}

const moveLot = (project: string, ids: string[], from: string | null, to: string | null) =>
  lotPost<{ items: RoadmapItem[]; error?: string }>("/roadmap/lot/move", { project_key: project, ids, from, to });

function sqlOnBroker(statement: string, ...params: (string | number | null)[]): void {
  const db = openBrokerDb(broker.dbPath);
  try {
    db.run(statement, params);
  } finally {
    db.close();
  }
}

function storedPlace(id: string): [string | null, number | null] {
  const db = openBrokerDb(broker.dbPath);
  try {
    const row = db.query("SELECT lot_id, queue FROM roadmap_items WHERE id = ?").get(id) as {
      lot_id: string | null;
      queue: number | null;
    };
    return [row.lot_id, row.queue];
  } finally {
    db.close();
  }
}

async function placeOf(project: string, id: string): Promise<[string | null | undefined, number | null | undefined]> {
  const res = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/list`, { project_key: project });
  const item = res.body.items.find((i) => i.id === id);
  return [item?.lot_id, item?.queue];
}

test("a lot is born open, dated in ISO 8601 UTC, with the lowest colour no open lot holds", async () => {
  const project = "github.com/test/lot-colour";
  const born = [await createLot(project, "one"), await createLot(project, "two"), await createLot(project, "three")];
  expect(born.map((lot) => [lot.name, lot.color, lot.closed_at, lot.created_by])).toEqual([
    ["one", 0, null, "deck"],
    ["two", 1, null, "deck"],
    ["three", 2, null, "deck"],
  ]);
  expect(born[0]!.created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

  sqlOnBroker("UPDATE roadmap_lots SET closed_at = ? WHERE id = ?", "2026-01-01T00:00:00.000Z", born[1]!.id);
  expect([(await createLot(project)).color, (await createLot(project)).color]).toEqual([1, 3]);
  expect((await createLot("github.com/test/lot-colour-other")).color).toBe(0);

  const listed = await post<{ lots: RoadmapLot[] }>(`${broker.url}/roadmap/lot/list`, { project_key: project });
  expect(listed.body.lots).toHaveLength(5);
  expect(listed.body.lots.map((lot) => lot.id)).toEqual(expect.arrayContaining(born.map((lot) => lot.id)));
});

test("ranking an existing card outside every lot by upsert puts it in the default lot", async () => {
  const card = await create("lot queued later");
  expect(card.lot_id).toBeNull();

  expect((await upsert({ id: card.id, queue: 1 })).status).toBe(200);

  expect(await placeOf(KEY, card.id)).toEqual(["default", 1]);
});

test("a lot name must hold 1 to 120 characters", async () => {
  for (const name of ["", "   ", "x".repeat(121)]) {
    const res = await lotPost("/roadmap/lot/create", { project_key: "github.com/test/lot-name", name });
    expect([name.length, res.status]).toEqual([name.length, 400]);
  }
});

test("a move into an unknown, foreign or closed lot is refused and the card keeps its place", async () => {
  const card = await create("lot refused destination", { queue: 1 });
  const closed = await createLot(KEY, "closed");
  sqlOnBroker("UPDATE roadmap_lots SET closed_at = ? WHERE id = ?", "2026-01-01T00:00:00.000Z", closed.id);
  const foreign = await createLot("github.com/test/lot-foreign");

  const statuses = [];
  for (const to of ["no-such-lot", foreign.id, closed.id]) {
    statuses.push((await moveLot(KEY, [card.id], "default", to)).status);
  }

  expect(statuses).toEqual([404, 404, 409]);
  expect(await placeOf(KEY, card.id)).toEqual(["default", 1]);
});

test("a move names its source: it drops the rank and keeps membership, and a wrong source changes nothing", async () => {
  const card = await create("lot transfer", { queue: 1 });
  const lot = await createLot(KEY);

  expect((await moveLot(KEY, [card.id], null, lot.id)).status).toBe(409);
  expect((await moveLot(KEY, [card.id], "default", "default")).status).toBe(400);
  expect(await placeOf(KEY, card.id)).toEqual(["default", 1]);

  const moved = await moveLot(KEY, [card.id], "default", lot.id);
  expect(moved.body.items.map((i) => [i.id, i.lot_id, i.queue])).toEqual([[card.id, lot.id, null]]);
  expect((await moveLot(KEY, [card.id], "default", null)).status).toBe(409);
  expect((await moveLot(KEY, [card.id], lot.id, null)).status).toBe(200);
  expect(await placeOf(KEY, card.id)).toEqual([null, null]);
});

test("a move holding an unknown card, or one of another project, moves nothing", async () => {
  const card = await create("lot all or nothing", { queue: 1 });
  const elsewhere = await create("lot other project", { project_key: "github.com/test/lot-elsewhere", queue: 1 });

  expect((await moveLot(KEY, [card.id, "missing-card"], "default", null)).status).toBe(404);
  expect((await moveLot(KEY, [card.id, elsewhere.id], "default", null)).status).toBe(404);
  expect(await placeOf(KEY, card.id)).toEqual(["default", 1]);
});

test("a card another group holds does not change lot, except by the operator", async () => {
  const card = await create("lot foreign lock", { queue: 1 });
  sqlOnBroker("UPDATE roadmap_items SET locked = 1, locked_by = 'holder', locked_group = 'other' WHERE id = ?", card.id);

  const agent = await post(`${broker.url}/roadmap/lot/move`, {
    project_key: KEY,
    by: "unregistered-lot-agent",
    ids: [card.id],
    from: "default",
    to: null,
  });

  expect(agent.status).toBe(409);
  expect(await placeOf(KEY, card.id)).toEqual(["default", 1]);
  expect((await moveLot(KEY, [card.id], "default", null)).status).toBe(200);
});

test("no queue write reaches a named lot, and clearing the default queue leaves its ranks alone", async () => {
  const lot = await createLot(KEY);
  const named = await create("lot named member", { queue: 1 });
  expect((await moveLot(KEY, [named.id], "default", lot.id)).status).toBe(200);
  expect((await upsert({ id: named.id, queue: 5 })).status).toBe(400);
  sqlOnBroker("UPDATE roadmap_items SET queue = 1 WHERE id = ?", named.id);
  const plain = await create("lot default member", { queue: 1 });
  expect(plain.lot_id).toBe("default");

  const reordered = await reorder({ ids: [plain.id], waves: [[plain.id]] });
  expect(reordered.status, JSON.stringify(reordered.body)).toBe(200);
  expect((reordered.body as { items: RoadmapItem[] }).items.map((i) => i.id)).toEqual([plain.id]);
  expect((await reorder({ ids: [plain.id, named.id], waves: [[plain.id], [named.id]] })).status).toBe(400);
  expect((await reorder({ ids: [], waves: [] })).status).toBe(200);
  expect(storedPlace(named.id)).toEqual([lot.id, 1]);
  expect(await placeOf(KEY, named.id)).toEqual([lot.id, null]);
  expect(await placeOf(KEY, plain.id), "a dequeued card stays in its lot").toEqual(["default", null]);

  expect((await upsert({ id: named.id, description: "edited" })).status).toBe(200);
  expect(storedPlace(named.id)).toEqual([lot.id, 1]);
  expect((await upsert({ id: named.id, status: "done" })).status).toBe(200);
  expect(storedPlace(named.id)).toEqual([lot.id, null]);
});

/** A named lot's card holding a rank, a state no route writes: the row a newer broker would leave. */
async function rankedNamedCard(title: string): Promise<{ card: RoadmapItem; lot: RoadmapLot }> {
  const lot = await createLot(KEY);
  const card = await create(title, { context: "a context worth deporting" });
  expect((await moveLot(KEY, [card.id], null, lot.id)).status).toBe(200);
  sqlOnBroker("UPDATE roadmap_items SET queue = 1 WHERE id = ?", card.id);
  return { card, lot };
}

test("the card list serves a named lot's card without its rank, while the default lot keeps its own", async () => {
  const { card, lot } = await rankedNamedCard("lot rank hidden from the list");
  const plain = await create("lot rank shown in the default lot", { queue: 2 });

  expect(await placeOf(KEY, card.id)).toEqual([lot.id, null]);
  expect(await placeOf(KEY, plain.id)).toEqual(["default", 2]);
  expect(storedPlace(card.id), "the stored rank survives the read").toEqual([lot.id, 1]);
});

test("the Deck's queue read over the card list holds the default lot alone", async () => {
  const { card } = await rankedNamedCard("lot rank hidden from the Deck queue");
  const first = await create("lot default queue first", { queue: 1 });
  const second = await create("lot default queue second", { queue: 2 });

  const listed = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/list`, { project_key: KEY });
  const queued = queuedItems(listed.body.items as unknown as DeckRoadmapItem[]).map((i) => i.id);

  expect(queued).toEqual([first.id, second.id]);
  expect(listed.body.items.some((i) => i.id === card.id), "non-vacuity: the named card is listed").toBe(true);
});

test("the export, a backup, carries the stored rank of a named lot's card", async () => {
  const { card, lot } = await rankedNamedCard("lot rank kept by the export");
  const res = await fetch(`${broker.url}/roadmap/export?project_key=${encodeURIComponent(KEY)}`);
  const exported = (await res.json()) as { items: RoadmapItem[] };
  const saved = exported.items.find((i) => i.id === card.id);

  expect([saved?.lot_id, saved?.queue]).toEqual([lot.id, 1]);
});

test("an upsert answers a named lot's card without its rank and leaves the stored one", async () => {
  const { card } = await rankedNamedCard("lot rank hidden from the upsert reply");
  const res = await upsert({ id: card.id, description: "edited" });

  expect((res.body as { item: RoadmapItem }).item.queue).toBeNull();
  expect(storedPlace(card.id)[1]).toBe(1);
});

test("an upsert sending queue:null keeps a named lot card's stored rank, applies the rest and says so", async () => {
  const { card, lot } = await rankedNamedCard("lot rank kept over a v1 null");
  const logPath = join(broker.tmpDir, "logs", "broker.log");
  const logStart = readFileSync(logPath, "utf-8").length;

  const res = await upsert({ id: card.id, status: "idea", queue: null });

  expect(res.status).toBe(200);
  expect((res.body as { item: RoadmapItem }).item.status).toBe("idea");
  expect(storedPlace(card.id)).toEqual([lot.id, 1]);
  expect(readFileSync(logPath, "utf-8").slice(logStart)).toContain(`'${card.id}' belongs to a named lot`);
  const closingStart = readFileSync(logPath, "utf-8").length;
  expect((await upsert({ id: card.id, status: "done", queue: null })).status).toBe(200);
  expect(storedPlace(card.id), "a terminal status still takes the card out of its queue").toEqual([lot.id, null]);
  expect(readFileSync(logPath, "utf-8").slice(closingStart), "nothing was ignored").not.toContain("queue:null ignored");
});

test("a context append and a context deportation answer a named lot's card without its rank", async () => {
  const { card } = await rankedNamedCard("lot rank hidden from the context replies");
  const appended = await lotPost<{ item: RoadmapItem }>("/roadmap/append-context", { id: card.id, text: "a note" });
  const deported = await lotPost<{ item: RoadmapItem }>("/roadmap/context-document/deport", {
    id: card.id,
    project_key: KEY,
    targets: ["body"],
  });

  expect([appended.status, deported.status], JSON.stringify([appended.body, deported.body])).toEqual([200, 200]);
  expect([appended.body.item.queue, deported.body.item.queue]).toEqual([null, null]);
  expect(storedPlace(card.id)[1]).toBe(1);
});

interface LotReply {
  error?: string;
  code?: string;
  queue_rev?: number;
  lot?: RoadmapLot;
  released?: string[];
  items?: RoadmapItem[];
}

const orderLot = (project: string, lotId: string, waves: unknown, expected: unknown) =>
  lotPost<LotReply>("/roadmap/lot/order", { project_key: project, lot_id: lotId, waves, expected_queue_rev: expected });
const renameLot = (project: string, lotId: string, name: string) =>
  lotPost<LotReply>("/roadmap/lot/rename", { project_key: project, lot_id: lotId, name });
const closeLot = (project: string, lotId: string) =>
  lotPost<LotReply>("/roadmap/lot/close", { project_key: project, lot_id: lotId });

async function queueRevOf(project: string, lotId: string): Promise<number> {
  const res = await lotPost<{ queue_rev: number }>("/roadmap/lot/execution/state", { project_key: project, lot_id: lotId });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.queue_rev;
}

/** A named lot of its own holding one planned card per title, none ranked. */
async function lotOf(titles: string[]): Promise<{ lot: RoadmapLot; ids: string[] }> {
  const lot = await createLot(KEY);
  const ids: string[] = [];
  for (const title of titles) ids.push((await create(title)).id);
  expect((await moveLot(KEY, ids, null, lot.id)).status).toBe(200);
  return { lot, ids };
}

test("an order writes the waves under the revision it names, and a stale revision writes nothing", async () => {
  const { lot, ids } = await lotOf(["order a", "order b", "order c"]);
  const [a, b, c] = ids as [string, string, string];
  const read = await queueRevOf(KEY, lot.id);

  const ordered = await orderLot(KEY, lot.id, [[` ${c} `], [a, b]], read);

  expect(ordered.status, JSON.stringify(ordered.body)).toBe(200);
  expect(ordered.body.items!.map((i) => [i.id, i.queue])).toEqual([[c, 1], ...[a, b].sort().map((id) => [id, 2])]);
  const written = await queueRevOf(KEY, lot.id);
  expect(ordered.body.queue_rev).toBe(written);
  expect(written).toBeGreaterThan(read);

  const stale = await orderLot(KEY, lot.id, [[a], [b], [c]], read);

  expect([stale.status, stale.body.code, stale.body.queue_rev]).toEqual([409, "lot_queue_stale", written]);
  for (const expected of [undefined, "1", -1, 1.5]) {
    const res = await orderLot(KEY, lot.id, [[a], [b], [c]], expected);
    expect([expected, res.status, res.body.code]).toEqual([expected, 400, "lot_invalid_request"]);
  }
  expect([storedPlace(a), storedPlace(c)]).toEqual([
    [lot.id, 2],
    [lot.id, 1],
  ]);
});

test("an order the lot cannot take writes nothing and says which refusal it is", async () => {
  const { lot, ids } = await lotOf(["refused ranked", "refused spare", "refused done", "refused inactive"]);
  const [ranked, spare, done, inactive] = ids as [string, string, string, string];
  const elsewhere = await lotOf(["refused foreign"]);
  const plain = await create("refused default", { queue: 1 });
  expect((await upsert({ id: done, status: "done" })).status).toBe(200);
  expect((await upsert({ id: inactive, inactive: true })).status).toBe(200);
  expect((await orderLot(KEY, lot.id, [[ranked]], await queueRevOf(KEY, lot.id))).status).toBe(200);
  const rev = await queueRevOf(KEY, lot.id);

  const attempts: [string, unknown, number, string][] = [
    ["a card of another lot", [[ranked], [elsewhere.ids[0]]], 409, "lot_mismatch"],
    ["a card of the default lot", [[ranked], [plain.id]], 409, "lot_mismatch"],
    ["an unknown card", [[ranked], ["no-such-card"]], 404, "lot_unknown_card"],
    ["a done card", [[ranked], [done]], 400, "lot_card_terminal"],
    ["an inactive card", [[ranked], [inactive]], 403, "lot_card_inactive"],
    ["a queued card left out", [[spare]], 400, "lot_queue_incomplete"],
    ["a card named twice", [[ranked], [ranked]], 400, "lot_invalid_request"],
    ["an empty wave", [[ranked], []], 400, "lot_invalid_request"],
    ["a flat list", [ranked], 400, "lot_invalid_request"],
    ["no waves", undefined, 400, "lot_invalid_request"],
  ];
  for (const [name, waves, status, code] of attempts) {
    const res = await orderLot(KEY, lot.id, waves, rev);
    expect([name, res.status, res.body.code], res.body.error).toEqual([name, status, code]);
  }

  expect([storedPlace(ranked), storedPlace(spare), storedPlace(plain.id)]).toEqual([
    [lot.id, 1],
    [lot.id, null],
    ["default", 1],
  ]);
  expect(await queueRevOf(KEY, lot.id)).toBe(rev);
});

test("an empty order clears the queue of its lot alone", async () => {
  const { lot, ids } = await lotOf(["cleared one"]);
  const kept = await lotOf(["kept ranked"]);
  const plain = await create("cleared default", { queue: 1 });
  for (const [target, id] of [[lot.id, ids[0]!], [kept.lot.id, kept.ids[0]!]] as const) {
    expect((await orderLot(KEY, target, [[id]], await queueRevOf(KEY, target))).status).toBe(200);
  }

  const cleared = await orderLot(KEY, lot.id, [], await queueRevOf(KEY, lot.id));

  expect([cleared.status, cleared.body.items]).toEqual([200, []]);
  expect([storedPlace(ids[0]!), storedPlace(kept.ids[0]!), storedPlace(plain.id)]).toEqual([
    [lot.id, null],
    [kept.lot.id, 1],
    ["default", 1],
  ]);
});

test("a named lot takes no directive: a move brings none in, and a lot holding one takes no order", async () => {
  const { lot, ids } = await lotOf(["beside a directive"]);
  const directive = await create("lot directive", DIRECTIVE);
  const companion = await create("moved with a directive");

  const moved = await moveLot(KEY, [companion.id, directive.id], null, lot.id);

  expect([moved.status, (moved.body as LotReply).code]).toEqual([400, "lot_directive"]);
  expect([storedPlace(directive.id), storedPlace(companion.id)]).toEqual([
    [null, null],
    [null, null],
  ]);
  expect((await moveLot(KEY, [directive.id], null, "default")).status).toBe(200);

  sqlOnBroker("UPDATE roadmap_items SET lot_id = ? WHERE id = ?", lot.id, directive.id);
  for (const waves of [[[ids[0]!]], [[directive.id]], []]) {
    const res = await orderLot(KEY, lot.id, waves, await queueRevOf(KEY, lot.id));
    expect([res.status, res.body.code]).toEqual([400, "lot_directive"]);
  }
  expect(storedPlace(ids[0]!)).toEqual([lot.id, null]);
  expect((await moveLot(KEY, [directive.id], lot.id, "default")).status, "a directive may still leave").toBe(200);
  expect((await orderLot(KEY, lot.id, [[ids[0]!]], await queueRevOf(KEY, lot.id))).status).toBe(200);
});

test("an upsert turns no card of a named lot into a directive, and edits one already there", async () => {
  const { lot, ids } = await lotOf(["turned into a directive"]);
  const [id] = ids as [string];
  const stored = () => {
    const db = openBrokerDb(broker.dbPath);
    try {
      return db.query("SELECT kind, title, lot_id FROM roadmap_items WHERE id = ?").get(id);
    } finally {
      db.close();
    }
  };
  const before = stored();

  const turned = await upsert({ id, title: "renamed along the way", ...DIRECTIVE });

  expect([turned.status, (turned.body as LotReply).code]).toEqual([400, "lot_directive"]);
  expect(stored()).toEqual(before);

  sqlOnBroker("UPDATE roadmap_items SET kind = 'directive', directive = 'clear' WHERE id = ?", id);
  expect((await upsert({ id, title: "already a directive", ...DIRECTIVE })).status).toBe(200);
  expect(stored()).toEqual({ kind: "directive", title: "already a directive", lot_id: lot.id });
});

test("closing a lot releases its live cards, keeps the finished ones and frees its colour", async () => {
  const project = "github.com/test/lot-close";
  const lot = await createLot(project, "ending");
  const ids: string[] = [];
  for (const title of ["ranked", "unranked", "finished", "dropped"]) {
    ids.push((await create(title, { project_key: project })).id);
  }
  const [ranked, unranked, finished, dropped] = ids as [string, string, string, string];
  expect((await moveLot(project, ids, null, lot.id)).status).toBe(200);
  expect((await orderLot(project, lot.id, [[ranked]], await queueRevOf(project, lot.id))).status).toBe(200);
  expect((await upsert({ id: finished, status: "done" })).status).toBe(200);
  expect((await upsert({ id: dropped, status: "archived" })).status).toBe(200);

  const closed = await closeLot(project, lot.id);

  expect(closed.status, JSON.stringify(closed.body)).toBe(200);
  expect([...closed.body.released!].sort()).toEqual([ranked, unranked].sort());
  expect(closed.body.lot).toMatchObject({ id: lot.id, name: "ending", color: null });
  expect(closed.body.lot!.closed_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  expect(ids.map(storedPlace)).toEqual([
    [null, null],
    [null, null],
    [lot.id, null],
    [lot.id, null],
  ]);
  const listed = await post<{ lots: RoadmapLot[]; writable: boolean }>(`${broker.url}/roadmap/lot/list`, {
    project_key: project,
  });
  expect([listed.body.lots, listed.body.writable]).toEqual([[closed.body.lot!], true]);
  expect((await createLot(project)).color).toBe(lot.color);

  for (const [name, again] of [
    ["close", () => closeLot(project, lot.id)],
    ["rename", () => renameLot(project, lot.id, "revived")],
    ["order", () => orderLot(project, lot.id, [], 0)],
  ] as const) {
    const res = await again();
    expect([name, res.status, res.body.code]).toEqual([name, 409, "lot_closed"]);
  }
});

/** Runs `act` while the database refuses the statement `when` describes. */
async function withFailingWrite<T>(when: string, act: () => Promise<T>): Promise<T> {
  sqlOnBroker(`CREATE TRIGGER inject_lot_fault BEFORE ${when} BEGIN SELECT RAISE(ABORT, 'injected'); END`);
  try {
    return await act();
  } finally {
    sqlOnBroker("DROP TRIGGER inject_lot_fault");
  }
}

/** A lot ordered one card per rank, and a reader of everything a lot route may write. */
async function orderedLot(titles: string[]) {
  const { lot, ids } = await lotOf(titles);
  const waves = ids.map((id) => [id]);
  expect((await orderLot(KEY, lot.id, waves, await queueRevOf(KEY, lot.id))).status).toBe(200);
  const state = async () => {
    const listed = await post<{ lots: RoadmapLot[] }>(`${broker.url}/roadmap/lot/list`, { project_key: KEY });
    return {
      lot: listed.body.lots.find((l) => l.id === lot.id),
      places: ids.map(storedPlace),
      queue_rev: await queueRevOf(KEY, lot.id),
    };
  };
  return { lot, ids, state };
}

test("a close that fails after releasing the cards writes nothing", async () => {
  const { lot, state } = await orderedLot(["atomic close a", "atomic close b"]);
  const before = await state();

  const res = await withFailingWrite(`UPDATE ON roadmap_lots WHEN NEW.id = '${lot.id}'`, () => closeLot(KEY, lot.id));

  expect(res.status).toBe(500);
  expect(await state()).toEqual(before);
});

test("an order that fails between two ranks writes nothing", async () => {
  const { lot, ids, state } = await orderedLot(["atomic order a", "atomic order b"]);
  const [a, b] = ids as [string, string];
  const before = await state();

  const res = await withFailingWrite(
    `UPDATE OF queue ON roadmap_items WHEN NEW.id = '${a}' AND NEW.queue IS NOT NULL`,
    () => orderLot(KEY, lot.id, [[b], [a]], before.queue_rev)
  );

  expect(res.status).toBe(500);
  expect(await state()).toEqual(before);
});

test("an order writes no card of another project, even one holding the same lot id", async () => {
  const { lot, ids } = await lotOf(["own card"]);
  const foreign = await create("foreign card", { project_key: "github.com/test/lot-order-foreign" });
  sqlOnBroker("UPDATE roadmap_items SET lot_id = ? WHERE id = ?", lot.id, foreign.id);
  const row = () => {
    const db = openBrokerDb(broker.dbPath);
    try {
      return db.query("SELECT * FROM roadmap_items WHERE id = ?").get(foreign.id);
    } finally {
      db.close();
    }
  };
  const before = row();

  const res = await orderLot(KEY, lot.id, [[ids[0]!], [foreign.id]], await queueRevOf(KEY, lot.id));

  expect([res.status, res.body.code]).toEqual([404, "lot_unknown_card"]);
  expect(row()).toEqual(before);
});

test("a rename changes the name of an open named lot and nothing else", async () => {
  const lot = await createLot(KEY, "before");

  const renamed = await renameLot(KEY, lot.id, "  after  ");

  expect([renamed.status, renamed.body.lot]).toEqual([200, { ...lot, name: "after" }]);
  for (const [name, id, to, status, code] of [
    ["an empty name", lot.id, " ", 400, "lot_invalid_request"],
    ["a long name", lot.id, "x".repeat(121), 400, "lot_invalid_request"],
    ["an unknown lot", "no-such-lot", "other", 404, "lot_unknown"],
    ["the default lot", "default", "other", 400, "lot_invalid_request"],
  ] as const) {
    const res = await renameLot(KEY, id, to);
    expect([name, res.status, res.body.code]).toEqual([name, status, code]);
  }
  expect((await renameLot("github.com/test/lot-foreign-rename", lot.id, "stolen")).body.code).toBe("lot_unknown");
  const listed = await post<{ lots: RoadmapLot[] }>(`${broker.url}/roadmap/lot/list`, { project_key: KEY });
  expect(listed.body.lots.find((l) => l.id === lot.id)?.name).toBe("after");
});

test("every lot route answers a refusal with a stable code", async () => {
  const lot = await createLot(KEY);
  const base = { project_key: KEY, lot_id: lot.id };
  const { broker_id } = (await get<{ atomic_dispatch: { broker_id: string } }>(`${broker.url}/health`)).body.atomic_dispatch;
  const refusals: [string, Record<string, unknown>, number, string][] = [
    ["create", { project_key: KEY, name: "" }, 400, "lot_invalid_request"],
    ["list", {}, 400, "lot_invalid_request"],
    ["move", { project_key: KEY, ids: ["x"], from: null, to: "no-such-lot" }, 404, "lot_unknown"],
    ["rename", { ...base, lot_id: "no-such-lot", name: "x" }, 404, "lot_unknown"],
    ["close", { ...base, lot_id: "default" }, 400, "lot_invalid_request"],
    ["order", { ...base, waves: [] }, 400, "lot_invalid_request"],
    ["execution/grant", { ...base, to_peer_id: "nobody" }, 409, "lot_execution_not_started"],
    ["execution/state", { ...base, lot_id: "no-such-lot" }, 404, "lot_unknown"],
    ["execution/resume", { ...base, broker_id, expected_epoch: 0 }, 400, "lot_invalid_request"],
    ["execution/close", { ...base, broker_id, expected_epoch: 1 }, 409, "lot_execution_not_started"],
    ["execution/confirm-branch", { ...base, broker_id, digest: "not a digest" }, 400, "lot_invalid_request"],
    ["execution/remove-send", { ...base, broker_id, lot_id: "default", expected_epoch: 0, card_id: "x" }, 404, "lot_unknown_send"],
  ];
  const source = readFileSync(join(import.meta.dir, "..", "broker.ts"), "utf8");
  const routes = [...source.matchAll(/case "\/roadmap\/lot\/([a-z/-]+)"/g)].map((m) => m[1]!);
  expect(refusals.map(([route]) => route).sort(), "a lot route has no refusal probed here").toEqual(routes.sort());
  for (const [route, body, status, code] of refusals) {
    const res = await lotPost<LotReply>(`/roadmap/lot/${route}`, body);
    expect([route, res.status, res.body.code], res.body.error).toEqual([route, status, code]);
  }
});

test("a signed write of a lot names its route and its broker, or writes nothing", async () => {
  const { lot, ids } = await orderedLot(["bound a", "bound b"]);
  const loose = await create("bound loose");
  const stored = () => [
    rowsOn("SELECT id, name, closed_at FROM roadmap_lots WHERE project_key = ? ORDER BY id", [KEY]),
    [...ids, loose.id].map(storedPlace),
  ];
  const before = stored();
  const writes: [string, Record<string, unknown>][] = [
    ["create", { name: "bound made" }],
    ["rename", { lot_id: lot.id, name: "bound renamed" }],
    ["order", { lot_id: lot.id, waves: [], expected_queue_rev: await queueRevOf(KEY, lot.id) }],
    ["move", { ids: [loose.id], from: null, to: lot.id }],
    ["close", { lot_id: lot.id }],
  ];
  const elsewhere = "/roadmap/lot/list";
  const refusals: [Record<string, unknown>, number, string, string][] = [
    [{ route: undefined, broker_id: undefined }, 400, "lot_invalid_request", "route is required"],
    [{ route: "" }, 400, "lot_invalid_request", "route is required"],
    [{ route: 7 }, 400, "lot_invalid_request", "route is required"],
    [{ route: elsewhere, broker_id: undefined }, 403, "lot_unauthorized", "made for another route"],
    [{ broker_id: undefined }, 400, "lot_invalid_request", "broker_id is required"],
    [{ broker_id: "" }, 400, "lot_invalid_request", "broker_id is required"],
    [{ broker_id: 7 }, 400, "lot_invalid_request", "broker_id is required"],
    [{ broker_id: "another-broker-01" }, 409, "lot_broker_mismatch", "meant for another broker"],
  ];

  for (const [route, fields] of writes) {
    for (const [binding, status, code, error] of refusals) {
      const res = await lotPost<LotReply>(`/roadmap/lot/${route}`, { project_key: KEY, ...fields, ...binding });
      expect([route, binding, res.status, res.body.code, res.body.error?.includes(error)], res.body.error).toEqual([
        route,
        binding,
        status,
        code,
        true,
      ]);
    }
  }
  expect(stored()).toEqual(before);

  for (const [route, fields] of writes) {
    const res = await lotPost<LotReply>(`/roadmap/lot/${route}`, { project_key: KEY, ...fields });
    expect([route, res.status], res.body.error).toEqual([route, 200]);
  }
});

test("a create and a move by an agent read neither the route nor the broker", async () => {
  const card = await create("moved unbound");
  const agent = { project_key: KEY, by: "unregistered-lot-agent" };
  for (const binding of [{}, { route: "/roadmap/lot/list", broker_id: "another-broker-01" }]) {
    const made = await post<LotReply>(`${broker.url}/roadmap/lot/create`, { ...agent, ...binding, name: "an agent's" });
    expect(made.status, made.body.error).toBe(200);
    const to = made.body.lot!.id;
    const moved = await post<LotReply>(`${broker.url}/roadmap/lot/move`, { ...agent, ...binding, ids: [card.id], from: null, to });
    expect(moved.status, moved.body.error).toBe(200);
    expect((await moveLot(KEY, [card.id], to, null)).status).toBe(200);
  }
});

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

type Purge = { purged_lots: number; lot_cutoff_days: number };

async function purge(url = broker.url): Promise<Purge> {
  const res = await fetch(`${url}/admin/purge-messages`);
  expect(res.status).toBe(200);
  const { purged_lots, lot_cutoff_days } = (await res.json()) as Purge;
  return { purged_lots, lot_cutoff_days };
}

function rowsOn(statement: string, params: string[], dbPath = broker.dbPath): unknown[] {
  const db = openBrokerDb(dbPath);
  try {
    return db.query(statement).all(...params);
  } finally {
    db.close();
  }
}

/** A closed lot row written directly, for a broker no route has to fill. */
function seedClosedLot(dbPath: string, project: string, id: string, closedAt: string): void {
  const db = openBrokerDb(dbPath);
  try {
    db.run(
      "INSERT INTO roadmap_lots (project_key, id, name, created_by, created_at, closed_at, color) VALUES (?, ?, 'seeded', 'deck', ?, ?, NULL)",
      [project, id, closedAt, closedAt]
    );
  } finally {
    db.close();
  }
}

/** A lot closed through its route around one finished card, its closing date moved back. */
async function closedLot(project: string, ageDays: number): Promise<{ lot: string; card: string }> {
  const lot = await createLot(project, `closed ${ageDays} days ago`);
  const card = (await create("finished in a lot", { project_key: project })).id;
  expect((await moveLot(project, [card], null, lot.id)).status).toBe(200);
  expect((await upsert({ id: card, status: "done" })).status).toBe(200);
  expect((await closeLot(project, lot.id)).status).toBe(200);
  sqlOnBroker("UPDATE roadmap_lots SET closed_at = ? WHERE id = ?", daysAgo(ageDays), lot.id);
  return { lot: lot.id, card };
}

const lotIdsOf = (project: string) =>
  (rowsOn("SELECT id FROM roadmap_lots WHERE project_key = ?", [project]) as { id: string }[]).map((l) => l.id).sort();

test("a closed lot past its retention leaves the list, its cards leave it, and nothing else goes", async () => {
  const project = "github.com/test/lot-expiry";
  const twin = "github.com/test/lot-expiry-twin";
  // Lots earlier tests left with an old closing date, so that the count below is this test's own.
  await purge();
  const old = await closedLot(project, 31);
  const recent = await closedLot(project, 29);
  const open = (await createLot(project, "open")).id;
  sqlOnBroker("UPDATE roadmap_lots SET created_at = ? WHERE id = ?", daysAgo(400), open);
  seedClosedLot(broker.dbPath, twin, old.lot, daysAgo(1));
  const namesake = (await create("same lot id elsewhere", { project_key: twin })).id;
  sqlOnBroker("UPDATE roadmap_items SET lot_id = ? WHERE id = ?", old.lot, namesake);
  sqlOnBroker(
    `INSERT INTO roadmap_lot_executions (project_key, lot_id, epoch, state, operator_id, group_id, run_ref, controller_ref, controller_peer_id, started_at)
     VALUES (?, ?, 1, 'closed', 'op', 'g', 'run', 'ref', 'peer', ?)`,
    project, old.lot, daysAgo(40)
  );
  sqlOnBroker(
    "INSERT INTO roadmap_lot_participants (project_key, lot_id, epoch, instance_ref, granted_at) VALUES (?, ?, 1, 'worker', ?)",
    project, old.lot, daysAgo(40)
  );
  sqlOnBroker(
    `INSERT INTO roadmap_lot_dispatched (project_key, lot_id, epoch, card_id, operator_id, operation_id, mode, target_peer_id, sent_at)
     VALUES (?, ?, 1, ?, 'op', 'expiry-operation', 'wave', 'peer', ?)`,
    project, old.lot, old.card, daysAgo(40)
  );
  sqlOnBroker("UPDATE roadmap_items SET updated_by = 'witness', updated_at = '2026-01-01 00:00:00' WHERE id = ?", old.card);
  const registers = () =>
    ["roadmap_lot_executions", "roadmap_lot_participants", "roadmap_lot_dispatched"].map((table) =>
      rowsOn(`SELECT * FROM ${table} WHERE project_key = ?`, [project])
    );
  const kept = registers();

  expect(await purge()).toEqual({ purged_lots: 1, lot_cutoff_days: 30 });

  const listed = await post<{ lots: RoadmapLot[] }>(`${broker.url}/roadmap/lot/list`, { project_key: project });
  expect(listed.body.lots.map((l) => l.id).sort()).toEqual([recent.lot, open].sort());
  expect(rowsOn("SELECT lot_id, queue, updated_by, updated_at FROM roadmap_items WHERE id = ?", [old.card])).toEqual([
    { lot_id: null, queue: null, updated_by: "witness", updated_at: "2026-01-01 00:00:00" },
  ]);
  expect(storedPlace(recent.card)).toEqual([recent.lot, null]);
  expect([lotIdsOf(twin), storedPlace(namesake)]).toEqual([[old.lot], [old.lot, null]]);
  expect(registers()).toEqual(kept);
  expect(rowsOn("SELECT lot_id FROM roadmap_queue_state WHERE project_key = ? AND lot_id = ?", [project, old.lot])).toHaveLength(1);

  const reopened = await upsert({ id: old.card, status: "planned", queue: 1 });
  expect([reopened.status, storedPlace(old.card)]).toEqual([200, ["default", 1]]);
  expect(await purge()).toEqual({ purged_lots: 0, lot_cutoff_days: 30 });
});

test.each(["running", "interrupted"])("a lot whose execution is still %s outlives its retention", async (state) => {
  const project = `github.com/test/lot-expiry-${state}`;
  const old = await closedLot(project, 31);
  sqlOnBroker(
    `INSERT INTO roadmap_lot_executions (project_key, lot_id, epoch, state, operator_id, group_id, run_ref, controller_ref, controller_peer_id, started_at)
     VALUES (?, ?, 1, ?, 'op', 'g', 'run', 'ref', 'peer', ?)`,
    project, old.lot, state, daysAgo(40)
  );

  expect((await purge()).purged_lots).toBe(0);
  expect([lotIdsOf(project), storedPlace(old.card)]).toEqual([[old.lot], [old.lot, null]]);

  sqlOnBroker("UPDATE roadmap_lot_executions SET state = 'closed' WHERE project_key = ?", project);
  expect((await purge()).purged_lots).toBe(1);
});

const brokerLog = (b: TestBroker) => readFileSync(join(b.tmpDir, "logs", "broker.log"), "utf-8").split("\n");

test("a lot the purge cannot delete keeps its cards and is traced, while the others go", async () => {
  const project = "github.com/test/lot-expiry-atomic";
  const stuck = await closedLot(project, 31);
  const other = await closedLot(project, 31);

  const res = await withFailingWrite(`DELETE ON roadmap_lots WHEN OLD.id = '${stuck.lot}'`, () =>
    fetch(`${broker.url}/admin/purge-messages`)
  );

  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ purged_lots: 1, purge_failures: 1 });
  expect(lotIdsOf(project)).toEqual([stuck.lot]);
  expect([storedPlace(stuck.card), storedPlace(other.card)]).toEqual([
    [stuck.lot, null],
    [null, null],
  ]);
  expect(brokerLog(broker).filter((line) => line.includes(stuck.lot) && line.includes("injected"))).toHaveLength(1);
  expect(await (await fetch(`${broker.url}/admin/purge-messages`)).json()).toMatchObject({ purged_lots: 1, purge_failures: 0 });
  expect(storedPlace(stuck.card)).toEqual([null, null]);
});

test.each([
  ["is reopened", (lot: string) => `UPDATE roadmap_lots SET closed_at = NULL WHERE id = '${lot}'`],
  [
    "gains an execution",
    (lot: string) =>
      `INSERT INTO roadmap_lot_executions (project_key, lot_id, epoch, state, operator_id, group_id, run_ref, controller_ref, controller_peer_id, started_at)
       SELECT project_key, id, 1, 'running', 'op', 'g', 'run', 'ref', 'peer', closed_at FROM roadmap_lots WHERE id = '${lot}'`,
  ],
])("a lot that %s while its cards leave it is kept whole", async (name, change) => {
  const project = `github.com/test/lot-expiry-recheck-${name.replaceAll(" ", "-")}`;
  await purge();
  const old = await closedLot(project, 31);
  const stored = () => [
    rowsOn("SELECT closed_at FROM roadmap_lots WHERE id = ?", [old.lot]),
    rowsOn("SELECT state FROM roadmap_lot_executions WHERE lot_id = ?", [old.lot]),
    storedPlace(old.card),
  ];
  const before = stored();
  sqlOnBroker(
    `CREATE TRIGGER inject_lot_change AFTER UPDATE OF lot_id ON roadmap_items WHEN OLD.lot_id = '${old.lot}' BEGIN ${change(old.lot)}; END`
  );
  try {
    expect(await (await fetch(`${broker.url}/admin/purge-messages`)).json()).toMatchObject({ purged_lots: 0, purge_failures: 1 });
  } finally {
    sqlOnBroker("DROP TRIGGER inject_lot_change");
  }

  expect(stored()).toEqual(before);
  expect(tombstonesOf(old.lot)).toEqual([]);
  expect((await purge()).purged_lots).toBe(1);
});

const tombstonesOf = (lot: string, dbPath?: string) =>
  rowsOn(
    "SELECT project_key, lot_id, closed_at, final_queue_rev FROM roadmap_lot_tombstones WHERE lot_id = ?",
    [lot],
    dbPath
  );

test("a purged lot leaves its closing date and its queue revision once the cards left, replaced by a later purge of the id", async () => {
  const project = "github.com/test/lot-expiry-tombstone";
  await purge();
  const old = await closedLot(project, 31);
  const rev = () =>
    (rowsOn("SELECT rev FROM roadmap_queue_state WHERE project_key = ? AND lot_id = ?", [project, old.lot])[0] as { rev: number }).rev;
  const closedAt = () => (rowsOn("SELECT closed_at FROM roadmap_lots WHERE id = ?", [old.lot])[0] as { closed_at: string }).closed_at;
  const [revBefore, firstClosing] = [rev(), closedAt()];

  expect((await purge()).purged_lots).toBe(1);

  expect(rev()).toBeGreaterThan(revBefore);
  expect(tombstonesOf(old.lot)).toEqual([
    { project_key: project, lot_id: old.lot, closed_at: firstClosing, final_queue_rev: rev() },
  ]);

  const secondClosing = daysAgo(40);
  seedClosedLot(broker.dbPath, project, old.lot, secondClosing);
  seedClosedLot(broker.dbPath, project, "never-held-a-card", secondClosing);

  expect((await purge()).purged_lots).toBe(2);
  expect(tombstonesOf(old.lot)).toEqual([
    { project_key: project, lot_id: old.lot, closed_at: secondClosing, final_queue_rev: rev() },
  ]);
  expect(tombstonesOf("never-held-a-card")).toEqual([
    { project_key: project, lot_id: "never-held-a-card", closed_at: secondClosing, final_queue_rev: 0 },
  ]);
});

test("the database marks a closed lot any writer deletes, never an open one, and nothing for a delete rolled back", () => {
  const project = "github.com/test/lot-tombstone-trigger";
  const closedAt = daysAgo(2);
  seedClosedLot(broker.dbPath, project, "deleted-by-hand", closedAt);
  seedClosedLot(broker.dbPath, project, "delete-undone", closedAt);
  seedClosedLot(broker.dbPath, project, "open-one", closedAt);
  sqlOnBroker("UPDATE roadmap_lots SET closed_at = NULL WHERE id = 'open-one'");

  sqlOnBroker("DELETE FROM roadmap_lots WHERE id IN ('deleted-by-hand', 'open-one')");
  const db = openBrokerDb(broker.dbPath);
  try {
    expect(() =>
      db.transaction(() => {
        db.run("DELETE FROM roadmap_lots WHERE id = 'delete-undone'");
        expect(db.query("SELECT 1 FROM roadmap_lot_tombstones WHERE lot_id = 'delete-undone'").all()).toHaveLength(1);
        throw new Error("undo");
      })()
    ).toThrow("undo");
  } finally {
    db.close();
  }

  expect(tombstonesOf("deleted-by-hand")).toEqual([
    { project_key: project, lot_id: "deleted-by-hand", closed_at: closedAt, final_queue_rev: 0 },
  ]);
  expect([tombstonesOf("open-one"), tombstonesOf("delete-undone")]).toEqual([[], []]);
});

test("a broker starts even when the closed lot sweep cannot read the lots", async () => {
  const first = await startBroker();
  let second: TestBroker | undefined;
  try {
    first.proc.kill();
    await first.proc.exited;
    const db = openBrokerDb(first.dbPath);
    db.run("ALTER TABLE roadmap_lots RENAME COLUMN closed_at TO closed_at_unreadable");
    db.close();

    second = await startBroker({ CLAUDE_PEERS_DB: first.dbPath });

    const traced = brokerLog(second).filter((line) => line.includes("closed lot sweep failed at startup"));
    expect(traced).toHaveLength(1);
    expect(traced[0]).toContain("closed_at");
  } finally {
    if (second) await stopBroker(second);
    await stopBroker(first);
  }
}, 30_000);

test("a broker starts over a lot it cannot purge, and purges the rest", async () => {
  const first = await startBroker();
  let second: TestBroker | undefined;
  try {
    seedClosedLot(first.dbPath, KEY, "stuck-lot", daysAgo(31));
    seedClosedLot(first.dbPath, KEY, "other-lot", daysAgo(31));
    const db = openBrokerDb(first.dbPath);
    db.run(
      "CREATE TRIGGER inject_lot_fault BEFORE DELETE ON roadmap_lots WHEN OLD.id = 'stuck-lot' BEGIN SELECT RAISE(ABORT, 'injected'); END"
    );
    db.close();
    first.proc.kill();
    await first.proc.exited;

    second = await startBroker({ CLAUDE_PEERS_DB: first.dbPath });

    expect(rowsOn("SELECT id FROM roadmap_lots", [], first.dbPath)).toEqual([{ id: "stuck-lot" }]);
    expect(rowsOn("SELECT lot_id FROM roadmap_lot_tombstones", [], first.dbPath)).toEqual([{ lot_id: "other-lot" }]);
    expect(brokerLog(second).filter((line) => line.includes("stuck-lot") && line.includes("injected"))).toHaveLength(1);
  } finally {
    if (second) await stopBroker(second);
    await stopBroker(first);
  }
}, 30_000);

test("a restarted broker purges at startup, under the retention its own variable sets", async () => {
  const first = await startBroker();
  let second: TestBroker | undefined;
  try {
    seedClosedLot(first.dbPath, KEY, "two-days-closed", daysAgo(2));
    first.proc.kill();
    await first.proc.exited;

    second = await startBroker({ CLAUDE_PEERS_DB: first.dbPath, CLAUDE_PEERS_CLOSED_LOT_TTL_DAYS: "1" });

    expect(rowsOn("SELECT id FROM roadmap_lots", [], first.dbPath)).toEqual([]);
    expect(await purge(second.url)).toEqual({ purged_lots: 0, lot_cutoff_days: 1 });
  } finally {
    if (second) await stopBroker(second);
    await stopBroker(first);
  }
}, 30_000);

test("an unusable lot retention falls back to thirty days, whatever the other retentions say", async () => {
  const other = await startBroker({
    CLAUDE_PEERS_CLOSED_LOT_TTL_DAYS: "0",
    CLAUDE_PEERS_APPROVAL_TTL_DAYS: "1",
    CLAUDE_PEERS_MESSAGE_TTL_DAYS: "1",
    CLAUDE_PEERS_GRAPH_DRAFT_TTL_DAYS: "1",
  });
  try {
    seedClosedLot(other.dbPath, KEY, "two-days-closed", daysAgo(2));

    expect(await purge(other.url)).toEqual({ purged_lots: 0, lot_cutoff_days: 30 });
    expect(rowsOn("SELECT id FROM roadmap_lots", [], other.dbPath)).toEqual([{ id: "two-days-closed" }]);
  } finally {
    await stopBroker(other);
  }
}, 30_000);
