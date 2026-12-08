// Card 40ddf1f5: /roadmap/import had three defects sharing one handler --
// no lock guard at all, an INSERT OR REPLACE column list that silently
// erased locked/locked_by/locked_at on every write, and no resolveRoadmapAuthor
// call (created_by/updated_by taken straight from untrusted file content).
//
// The lock guard on THIS route cannot compare a declared `by` against
// locked_by like upsert does: card 39c40571's arbitration exempts the CLI
// import path from a proven-author requirement (it already runs on the
// broker's own host holding the bearer token), so `by` here is a DECLARED
// string an attacker could set to the lock owner's own peer_id. Every locked
// card is therefore skipped unconditionally, with a hand-typed `force:true`
// as the only override -- see the negative control below.

import { test, expect, beforeAll, afterAll } from "bun:test";
import {
  startBroker,
  stopBroker,
  post,
  livePid,
  type TestBroker,
  deckAuthored,
  scrubEnv,
  openBrokerDb,
  createNamedLot,
  seedLotExecution,
} from "./_helper.ts";
import {
  ROADMAP_IMPORT_COLUMNS,
  findUncoveredRoadmapColumns,
  type RoadmapItem,
} from "../shared/types.ts";
import { ROADMAP_FILE_FORMAT, type RoadmapLot, type RoadmapLotFileEntry } from "../shared/roadmap-lot.ts";
import { join } from "node:path";

let broker: TestBroker;

beforeAll(async () => {
  broker = await startBroker();
});

afterAll(async () => {
  await stopBroker(broker);
});

const PK = "github.com/vocsap/import-repo";

type UpsertRes = { item: RoadmapItem };
type ImportRes = { imported: number; skipped: string[] };
type ImportErr = { error: string };

async function listAll(): Promise<RoadmapItem[]> {
  const res = await post<{ items: RoadmapItem[] }>(`${broker.url}/roadmap/list`, {
    project_key: PK,
  });
  return res.body.items;
}

async function lockedCard(owner: string): Promise<RoadmapItem> {
  const res = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: owner,
    title: "held card",
    status: "in_progress", // non-'deck' author writing in_progress claims the lock
  });
  expect(res.status).toBe(200);
  expect(res.body.item.locked).toBe(true);
  expect(res.body.item.locked_by).toBe(owner);
  return res.body.item;
}

function importItem(card: RoadmapItem, overrides: Record<string, unknown> = {}) {
  return {
    id: card.id,
    kind: card.kind,
    title: "renamed by import",
    priority: card.priority,
    value: card.value,
    effort: card.effort,
    status: card.status,
    created_at: card.created_at,
    updated_at: card.updated_at,
    ...overrides,
  };
}

// ----- defect 1: unconditional skip, no author-ownership comparison -----

test("import of a locked card is skipped even when `by` declares the lock owner (negative control)", async () => {
  const card = await lockedCard("owner-peer");
  const res = await post<ImportRes>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "owner-peer", // an attacker (or a compromised script) can declare ANY name here
    items: [importItem(card)],
  });
  expect(res.status).toBe(200);
  expect(res.body.imported).toBe(0);
  expect(res.body.skipped).toEqual([card.id]);

  // Proves the skip, not just an empty-looking response: the card's title is
  // still the pre-import one, not "renamed by import".
  const after = (await listAll()).find((i) => i.id === card.id)!;
  expect(after.title).toBe("held card");
  expect(after.locked).toBe(true);
  expect(after.locked_by).toBe("owner-peer");
});

test("import of a locked card is skipped even when `by` is 'deck' (no exemption on an unproven route)", async () => {
  const card = await lockedCard("owner-peer-2");
  // Signed (card 39c40571 layer 2): the point of this test is that even a
  // PROVEN deck author gets no lock exemption on import, so the signature must
  // be real -- an unsigned 401 would make it pass for the wrong reason.
  const res = await post<ImportRes>(
    `${broker.url}/roadmap/import`,
    deckAuthored({ project_key: PK, items: [importItem(card)] }, "/roadmap/import")
  );
  expect(res.status).toBe(200);
  expect(res.body.imported).toBe(0);
  expect(res.body.skipped).toEqual([card.id]);
});

test("--force overrides the skip for the whole batch", async () => {
  const card = await lockedCard("owner-peer-3");
  const res = await post<ImportRes>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "owner-peer-3",
    force: true,
    items: [importItem(card)],
  });
  expect(res.status).toBe(200);
  expect(res.body.imported).toBe(1);
  expect(res.body.skipped).toEqual([]);

  const after = (await listAll()).find((i) => i.id === card.id)!;
  expect(after.title).toBe("renamed by import");
});

// ----- defect 2: INSERT OR REPLACE must not erase locked/locked_by/locked_at -----
//
// This can only be observed on a LOCKED row (an unlocked row already has
// locked_by=null/locked_at=null by construction -- upsert's own unlock path
// unconditionally nulls both, see broker.ts's `if (!locked) lockedBy = null`),
// so the only reachable path to this defect, once defect 1 is fixed, is
// through the force:true escape hatch. That is still "legitimate" in the
// sense the card asked for: a conscious, hand-typed operator override, not an
// accidental or remotely-declared one.

test("force-importing a locked card with no lock fields in the file preserves locked/locked_by/locked_at (attacks the INSERT directly)", async () => {
  const card = await lockedCard("owner-peer-4");
  const originalLockedAt = card.locked_at;

  const item = importItem(card); // deliberately carries no locked/locked_by/locked_at
  expect("locked" in item).toBe(false);
  expect("locked_by" in item).toBe(false);
  expect("locked_at" in item).toBe(false);

  const res = await post<ImportRes>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "owner-peer-4",
    force: true,
    items: [item],
  });
  expect(res.status).toBe(200);
  expect(res.body.imported).toBe(1);

  const after = (await listAll()).find((i) => i.id === card.id)!;
  expect(after.title).toBe("renamed by import"); // the import DID write through
  expect(after.locked).toBe(true); // ...but did not reset the lock columns
  expect(after.locked_by).toBe("owner-peer-4");
  expect(after.locked_at).toBe(originalLockedAt);
});

test("an import file cannot name the lock holder's credential", async () => {
  const id = crypto.randomUUID();
  const fileSupplied = "holder-named-by-the-file";
  const res = await post<ImportRes>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "importer-peer",
    items: [{ id, kind: "feature", title: "file-supplied holder", locked: true, locked_by: "file-owner", locked_by_token: fileSupplied }],
  });
  expect(res.status).toBe(200);
  expect(res.body.imported).toBe(1);

  const db = openBrokerDb(broker.dbPath, { readonly: true });
  try {
    const row = db.query("SELECT locked, locked_by_token FROM roadmap_items WHERE id = ?").get(id);
    expect(row).toEqual({ locked: 1, locked_by_token: null });
  } finally {
    db.close();
  }
});

test("a brand-new imported item with no lock fields defaults to unlocked (not the row that doesn't exist yet)", async () => {
  const id = crypto.randomUUID();
  const res = await post<ImportRes>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "importer",
    items: [
      {
        id,
        kind: "feature",
        title: "brand new",
        priority: "could",
        value: "medium",
        effort: "medium",
        status: "idea",
      },
    ],
  });
  expect(res.status).toBe(200);
  expect(res.body.imported).toBe(1);
  const after = (await listAll()).find((i) => i.id === id)!;
  expect(after.locked).toBe(false);
  expect(after.locked_by).toBeNull();
});

// ----- card ad6aa6ed (review finding): locked_by is FILE content, must be
// normalized/validated like `by`, not taken raw -----
//
// created_by/updated_by on this route already go through resolveRoadmapAuthor
// (defect 3 below). locked_by does not -- it never reaches that resolver --
// but it lands in the same identity-shaped column and is DISPLAYED verbatim
// by roadmap_get's "locked: by X since ..." line, so an unnormalized/
// out-of-charset value here is the same forgery surface the `by`-claim fix
// closed on a different field.

test("locked_by outside [a-z0-9:_-] refuses the WHOLE import, not just that row", async () => {
  const id = crypto.randomUUID();
  const res = await post<ImportErr>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "trusted-importer",
    items: [
      {
        id, kind: "feature", title: "bad locked_by charset", priority: "could",
        value: "medium", effort: "medium", status: "idea",
        locked: true, locked_by: "Deck Impersonator", locked_at: new Date().toISOString(),
      },
    ],
  });
  expect(res.status).toBe(400);
  expect(res.body.error).toContain("locked_by");
  expect(res.body.error).toContain("disallowed character");

  // The proof that matters: nothing landed, not even a partial write.
  expect((await listAll()).find((i) => i.id === id)).toBeUndefined();
});

test("a legitimate mixed-case locked_by is normalized to lowercase at storage, not rejected or kept raw", async () => {
  const id = crypto.randomUUID();
  const res = await post<ImportRes>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "trusted-importer",
    items: [
      {
        id, kind: "feature", title: "mixed-case locked_by", priority: "could",
        value: "medium", effort: "medium", status: "idea",
        locked: true, locked_by: "Mixed-Case-Peer", locked_at: new Date().toISOString(),
      },
    ],
  });
  expect(res.status).toBe(200);
  expect(res.body.imported).toBe(1);

  const after = (await listAll()).find((i) => i.id === id)!;
  expect(after.locked_by).toBe("mixed-case-peer");
});

test("locked_by as an empty string is refused (review delta: an empty owner defeats by !== existing.locked_by forever)", async () => {
  const id = crypto.randomUUID();
  const res = await post<ImportErr>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "trusted-importer",
    items: [
      {
        id, kind: "feature", title: "empty locked_by", priority: "could",
        value: "medium", effort: "medium", status: "idea",
        locked: true, locked_by: "", locked_at: new Date().toISOString(),
      },
    ],
  });
  expect(res.status).toBe(400);
  expect(res.body.error).toContain("locked_by");
  expect((await listAll()).find((i) => i.id === id)).toBeUndefined();
});

const parkedItem = (id: string, lockParkedBy: string) => ({
  id, kind: "feature", title: "parked import", priority: "could",
  value: "medium", effort: "medium", status: "idea",
  locked: true, locked_by: "some-peer", locked_at: new Date().toISOString(),
  lock_parked_at: new Date().toISOString(), lock_parked_by: lockParkedBy,
});

test("a lock_parked_by past 128 characters, empty or outside the charset refuses the WHOLE import without echoing it", async () => {
  for (const [what, value, expected] of [
    ["129 characters", "x".repeat(129), "longer than 128 characters"],
    ["5000 characters", "x".repeat(5000), "longer than 128 characters"],
    ["an empty string", "", "empty string"],
    ["a disallowed character", "bad!SENSITIVELEAK", "disallowed character"],
  ] as const) {
    const id = crypto.randomUUID();
    const res = await post<ImportErr>(`${broker.url}/roadmap/import`, {
      project_key: PK,
      by: "trusted-importer",
      items: [parkedItem(id, value)],
    });
    expect([what, res.status], what).toEqual([what, 400]);
    expect(res.body.error, what).toContain("lock_parked_by");
    expect(res.body.error, what).toContain(expected);
    expect(res.body.error, `${what}: the value is not echoed`).not.toContain("xxxxx");
    expect(res.body.error.toLowerCase(), `${what}: no part of the value is echoed`).not.toContain("sensitiveleak");
    expect((await listAll()).find((i) => i.id === id), `${what}: nothing landed`).toBeUndefined();
  }
});

test("a lock_parked_by of exactly 128 characters is stored whole, lowercased", async () => {
  const id = crypto.randomUUID();
  const res = await post<ImportRes>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "trusted-importer",
    items: [parkedItem(id, "Y".repeat(128))],
  });
  expect(res.status).toBe(200);
  expect(res.body.imported).toBe(1);
  expect((await listAll()).find((i) => i.id === id)!.lock_parked_by).toBe("y".repeat(128));
});

test("an unparsable locked_at refuses the whole import -- a lock the sweep could never release", async () => {
  // SQLite datetime() on an unparsable string returns NULL, which never
  // satisfies releaseStaleLocks's WHERE comparison: without this check an
  // import like this one would create a permanently stuck lock.
  const id = crypto.randomUUID();
  const res = await post<ImportErr>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "trusted-importer",
    items: [
      {
        id, kind: "feature", title: "unparsable locked_at", priority: "could",
        value: "medium", effort: "medium", status: "idea",
        locked: true, locked_by: "some-peer", locked_at: "nope", updated_at: "nope",
      },
    ],
  });
  expect(res.status).toBe(400);
  expect(res.body.error).toContain("timestamp");
  // The proof that matters: nothing landed, not a partially-applied write.
  expect((await listAll()).find((i) => i.id === id)).toBeUndefined();
});

test("a valid ISO timestamp still imports (positive control for the parseability check)", async () => {
  const id = crypto.randomUUID();
  const validIso = "2026-01-01T00:00:00.000Z";
  const res = await post<ImportRes>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "trusted-importer",
    items: [
      {
        id, kind: "feature", title: "valid timestamps", priority: "could",
        value: "medium", effort: "medium", status: "idea",
        created_at: validIso, updated_at: validIso,
      },
    ],
  });
  expect(res.status).toBe(200);
  expect(res.body.imported).toBe(1);
  const after = (await listAll()).find((i) => i.id === id)!;
  expect(after.created_at).toBe(validIso);
  expect(after.updated_at).toBe(validIso);
});

// ----- defect 3: created_by/updated_by come from the resolved author, not the file -----

test("created_by/updated_by are stamped from the resolved author, ignoring the file's own claim", async () => {
  const id = crypto.randomUUID();
  const res = await post<ImportRes>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "trusted-importer",
    items: [
      {
        id,
        kind: "feature",
        title: "spoofed authorship",
        priority: "could",
        value: "medium",
        effort: "medium",
        status: "idea",
        created_by: "attacker-fake-name",
        updated_by: "attacker-fake-name",
      },
    ],
  });
  expect(res.status).toBe(200);
  const after = (await listAll()).find((i) => i.id === id)!;
  expect(after.created_by).toBe("trusted-importer");
  expect(after.updated_by).toBe("trusted-importer");
});

test("re-importing an existing card preserves its original created_by (immutable attribution)", async () => {
  const created = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: "original-author",
    title: "keep my creator",
  });
  const card = created.body.item;
  expect(card.created_by).toBe("original-author");

  const res = await post<ImportRes>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "re-importer",
    items: [importItem(card, { created_by: "someone-else" })],
  });
  expect(res.status).toBe(200);
  expect(res.body.imported).toBe(1);
  const after = (await listAll()).find((i) => i.id === card.id)!;
  expect(after.created_by).toBe("original-author"); // untouched
  expect(after.updated_by).toBe("re-importer"); // stamped from the resolved author
});

test("an unproven `by` impersonating a real registered peer refuses the whole batch before any write", async () => {
  const reg = await post<{ instance_token: string; peer_id: string }>(`${broker.url}/register`, {
    pid: livePid(), cwd: "/tmp/import-real-peer", git_root: null, tty: null,
    summary: "", host: "h-import", client_pid: livePid(), claude_cli_pid: 1,
    project_key: PK, group_id: "default", group_secret_hash: null,
  });
  expect(reg.status).toBe(200);

  const id = crypto.randomUUID();
  const res = await post<ImportErr>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: reg.body.peer_id, // real, registered peer_id -- but no instance_token to prove it
    items: [
      {
        id, kind: "feature", title: "should never land",
        priority: "could", value: "medium", effort: "medium", status: "idea",
      },
    ],
  });
  expect(res.status).toBe(401);
  expect(res.body.error).toContain("registered peer");

  const after = (await listAll()).find((i) => i.id === id);
  expect(after).toBeUndefined();
});

// ----- duplicate id within one import file -----
//
// Answers team-lead's coverage question: yes it can happen (an untrusted
// file), and the later entry wins UNLESS an earlier entry in the SAME batch
// left the card locked -- there is no special-cased duplicate handling, this
// falls out of re-reading the row fresh (inside the same transaction) before
// every item's skip-check.

// ----- card 8c1effca: a PARTIAL import file must not erase what it omits -----
//
// Same shape as card 40ddf1f5's second defect, but coming from the FILE instead
// of the TABLE: there the INSERT forgot three columns of the schema, so SQLite
// reset them to their DEFAULT; here the column list is complete but the VALUE
// fell back to a literal whenever the file was silent, so real content was
// overwritten with emptiness. Invisible on an export/import round trip, and it
// only bites on the partial file an operator hand-writes for a targeted fix.
//
// Arbitration (a): a key PRESENT wins, including an explicit null; a key truly
// ABSENT falls back to the existing row; only a brand-new row falls back to the
// table default.

async function seedRichCard(by: string): Promise<RoadmapItem> {
  const dependency = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by,
    title: "rich card dependency",
  });
  expect(dependency.status).toBe(200);
  const res = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by,
    title: "rich card",
    kind: "bug",
    description: "the description that must survive",
    rationale: "the rationale that must survive",
    context: "the context that must survive",
    tags: ["alpha", "beta"],
    depends_on: [dependency.body.item.id],
    priority: "must",
    value: "high",
    effort: "high",
    queue: 3,
  });
  expect(res.status).toBe(200);
  const card = res.body.item;
  // The probe is worthless if the seed did not take: prove the fields are
  // really there BEFORE the import, so a red below means "erased", never
  // "never written".
  expect(card.description).toBe("the description that must survive");
  expect(card.rationale).toBe("the rationale that must survive");
  expect(card.context).toBe("the context that must survive");
  expect(card.tags).toEqual(["alpha", "beta"]);
  expect(card.depends_on).toEqual([dependency.body.item.id]);
  expect(card.queue).toBe(3);
  expect(card.locked).toBe(false); // not locked -> the skip guard cannot answer for us
  return card;
}

test("card 8c1effca: a partial import (id/kind/title only) preserves description, rationale, context, tags, depends_on and queue", async () => {
  const card = await seedRichCard("partial-seed-author");

  const res = await post<ImportRes>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "partial-importer",
    items: [{ id: card.id, kind: card.kind, title: "renamed by partial import" }],
  });
  // Red for the RIGHT reason: the import must have been ACCEPTED. If the lock
  // guard or the author check answered instead, imported would be 0 and the
  // assertions below would pass or fail for a foreign reason.
  expect(res.status).toBe(200);
  expect(res.body.imported).toBe(1);
  expect(res.body.skipped).toEqual([]);

  const after = (await listAll()).find((i) => i.id === card.id)!;
  expect(after.title).toBe("renamed by partial import"); // the write DID go through
  expect(after.description).toBe("the description that must survive");
  expect(after.rationale).toBe("the rationale that must survive");
  expect(after.context).toBe("the context that must survive");
  expect(after.tags).toEqual(["alpha", "beta"]);
  expect(after.depends_on).toEqual(card.depends_on);
  expect(after.queue).toBe(3);
  expect(after.priority).toBe("must");
  expect(after.value).toBe("high");
  expect(after.effort).toBe("high");
});

test("a depends_on entry matching no card: upsert refuses it, import keeps it verbatim, a partial import preserves it", async () => {
  const refused = await post<ImportErr>(`${broker.url}/roadmap/upsert`, {
    project_key: PK,
    by: "dangling-seed-author",
    title: "dangling dependency",
    depends_on: ["some-other-id"],
  });
  expect(refused.status).toBe(400);
  expect(refused.body.error).toContain("'some-other-id'");

  const id = crypto.randomUUID();
  const full = await post<ImportRes>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "dangling-importer",
    items: [{ id, kind: "bug", title: "dangling dependency", depends_on: ["some-other-id"] }],
  });
  expect(full.status).toBe(200);
  expect(full.body.imported).toBe(1);
  expect((await listAll()).find((i) => i.id === id)!.depends_on).toEqual(["some-other-id"]);

  const partial = await post<ImportRes>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "dangling-importer",
    items: [{ id, kind: "bug", title: "renamed by partial import" }],
  });
  expect(partial.status).toBe(200);
  expect(partial.body.imported).toBe(1);
  const after = (await listAll()).find((i) => i.id === id)!;
  expect(after.title).toBe("renamed by partial import");
  expect(after.depends_on).toEqual(["some-other-id"]);
});

test("card 8c1effca: an explicit empty value in the file still takes effect (present wins over the existing row)", async () => {
  const card = await seedRichCard("explicit-clear-author");

  const res = await post<ImportRes>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "explicit-clearer",
    items: [
      {
        id: card.id,
        kind: card.kind,
        title: card.title,
        description: "", // present and empty: a genuine clear, not an omission
        tags: [],
        queue: null,
      },
    ],
  });
  expect(res.status).toBe(200);
  expect(res.body.imported).toBe(1);

  const after = (await listAll()).find((i) => i.id === card.id)!;
  expect(after.description).toBe("");
  expect(after.tags).toEqual([]);
  expect(after.queue).toBeNull();
  // ...while what the file stayed silent about is still untouched.
  expect(after.rationale).toBe("the rationale that must survive");
  expect(after.context).toBe("the context that must survive");
});

test("a duplicate id in one import: the later entry wins, unless an earlier entry in the batch locked it", async () => {
  const id = crypto.randomUUID();
  const res = await post<ImportRes>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "batch-importer",
    items: [
      {
        id, kind: "feature", title: "first pass", priority: "could",
        value: "medium", effort: "medium", status: "idea",
        locked: true, locked_by: "batch-importer", locked_at: new Date().toISOString(),
      },
      {
        id, kind: "feature", title: "second pass (should be skipped, not applied)",
        priority: "could", value: "medium", effort: "medium", status: "idea",
      },
    ],
  });
  expect(res.status).toBe(200);
  expect(res.body.imported).toBe(1);
  expect(res.body.skipped).toEqual([id]);

  const after = (await listAll()).find((i) => i.id === id)!;
  expect(after.title).toBe("first pass"); // the second entry was skipped, not applied
  expect(after.locked).toBe(true);
});

// INSERT OR REPLACE deletes the row before reinserting it, so any column
// missing from this statement silently reverts to its table default on every
// import.

test("card aad5e954: the import writes every column the live roadmap_items schema has", () => {
  const db = openBrokerDb(broker.dbPath, { readonly: true });
  try {
    const schemaColumns = (
      db.query("PRAGMA table_info(roadmap_items)").all() as { name: string }[]
    ).map((c) => c.name);

    // The probe must SEE the schema before its silence can mean anything: an
    // empty PRAGMA (wrong table name, wrong database) would make every
    // comparison below trivially true.
    expect(schemaColumns.length).toBeGreaterThan(10);
    expect(schemaColumns).toContain("locked_at"); // the column card 40ddf1f5 lost

    const { missing, extra } = findUncoveredRoadmapColumns(
      schemaColumns,
      ROADMAP_IMPORT_COLUMNS
    );
    expect(missing).toEqual([]); // a column the table has and the import resets
    expect(extra).toEqual([]); // a column written but no longer in the table
  } finally {
    db.close();
  }
});

test("card aad5e954: the comparison NAMES an uncovered column (negative control)", () => {
  // The synthetic column name must be one that can never become a real column:
  // a name that later became a real column left the comparison finding nothing
  // missing, with no error.
  const grown = [...ROADMAP_IMPORT_COLUMNS, "__never_a_real_column__"];
  const uncovered = findUncoveredRoadmapColumns(grown, ROADMAP_IMPORT_COLUMNS);
  expect(uncovered.missing).toEqual(["__never_a_real_column__"]);
  expect(uncovered.extra).toEqual([]);

  // ...and the mirror mistake, a column dropped from the table but still
  // written, which would make the prepared statement throw at runtime.
  const shrunk = ROADMAP_IMPORT_COLUMNS.filter((c) => c !== "queue");
  const dangling = findUncoveredRoadmapColumns(shrunk, ROADMAP_IMPORT_COLUMNS);
  expect(dangling.missing).toEqual([]);
  expect(dangling.extra).toEqual(["queue"]);
});

const HISTORICAL = "2021-05-06T07:08:09.010Z";
const OTHER_DATE = "2022-06-07T08:09:10.011Z";
const LOCAL_DATE = "2020-01-01T00:00:00.000Z";

async function importRaw(items: Record<string, unknown>[]): Promise<void> {
  const res = await post<ImportRes | ImportErr>(`${broker.url}/roadmap/import`, {
    project_key: PK,
    by: "date-importer",
    items,
  });
  expect(res.status).toBe(200);
}

async function storedDate(id: string): Promise<string | null> {
  return (await listAll()).find((i) => i.id === id)!.content_updated_at;
}

function setLocalDate(id: string, value: string | null): void {
  const db = openBrokerDb(broker.dbPath);
  try {
    db.run("UPDATE roadmap_items SET content_updated_at = ? WHERE id = ?", [value, id]);
  } finally {
    db.close();
  }
}

async function datedLocalCard(title: string): Promise<RoadmapItem> {
  const res = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, { project_key: PK, by: "date-author", title });
  expect(res.status).toBe(200);
  setLocalDate(res.body.item.id, LOCAL_DATE);
  return res.body.item;
}

test("import: a new card carries the file's historical date, and none when the file has none", async () => {
  const dated = crypto.randomUUID();
  const undated = crypto.randomUUID();
  const invalid = crypto.randomUUID();
  const sqliteShaped = crypto.randomUUID();
  await importRaw([
    { id: dated, kind: "feature", title: "dated in the file", content_updated_at: HISTORICAL },
    { id: undated, kind: "feature", title: "undated in the file" },
    { id: invalid, kind: "feature", title: "garbage date", content_updated_at: "yesterday" },
    { id: sqliteShaped, kind: "feature", title: "sqlite-shaped date", content_updated_at: "2021-05-06 07:08:09" },
  ]);
  expect(await storedDate(dated)).toBe(HISTORICAL);
  expect(await storedDate(undated), "never the import instant").toBeNull();
  expect(await storedDate(invalid)).toBeNull();
  expect(await storedDate(sqliteShaped)).toBeNull();
});

test("import: changed content without a date in the file leaves the date unknown, not the old local one", async () => {
  const card = await datedLocalCard("local title");
  await importRaw([importItem(card, { title: "title from an undated snapshot" })]);
  const after = (await listAll()).find((i) => i.id === card.id)!;
  expect(after.title).toBe("title from an undated snapshot");
  expect(after.content_updated_at).toBeNull();
});

test("import: changed content carries the date of the snapshot that supplied it", async () => {
  const card = await datedLocalCard("local title to replace");
  await importRaw([importItem(card, { title: "title from a dated snapshot", content_updated_at: HISTORICAL })]);
  expect(await storedDate(card.id)).toBe(HISTORICAL);
});

test("import: identical final content keeps the local date whatever date the file carries", async () => {
  const card = await datedLocalCard("unchanged by the import");
  await importRaw([importItem(card, { title: card.title, content_updated_at: OTHER_DATE })]);
  expect(await storedDate(card.id)).toBe(LOCAL_DATE);
  await importRaw([importItem(card, { title: card.title })]);
  expect(await storedDate(card.id), "an undated identical snapshot erases nothing").toBe(LOCAL_DATE);
});

test("import: a duplicate id inside one file is judged against the first occurrence's result", async () => {
  const id = crypto.randomUUID();
  await importRaw([
    { id, kind: "feature", title: "first occurrence", content_updated_at: HISTORICAL },
    { id, kind: "feature", title: "first occurrence", content_updated_at: OTHER_DATE },
  ]);
  expect(await storedDate(id), "the second, identical occurrence keeps the first one's date").toBe(HISTORICAL);

  await importRaw([
    { id, kind: "feature", title: "first occurrence", content_updated_at: HISTORICAL },
    { id, kind: "feature", title: "second, different occurrence", content_updated_at: OTHER_DATE },
  ]);
  expect(await storedDate(id)).toBe(OTHER_DATE);
});

test("import: a terminal item never holds a rank, whether the file carries one or the stored row did", async () => {
  async function rankedCard(title: string): Promise<RoadmapItem> {
    const res = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
      project_key: PK,
      by: "rank-author",
      title,
      queue: 3,
    });
    expect(res.status).toBe(200);
    expect(res.body.item.queue, "non-vacuity: the stored row starts ranked").toBe(3);
    return res.body.item;
  }
  const kept = await rankedCard("ranked, re-imported as planned");
  const closed = await rankedCard("ranked, re-imported as done");
  const born = crypto.randomUUID();

  await importRaw([
    importItem(kept, { title: kept.title }),
    importItem(closed, { title: closed.title, status: "done" }),
    { id: born, kind: "feature", title: "born done with a rank", status: "done", queue: 5 },
  ]);
  const stored = new Map((await listAll()).map((i) => [i.id, i.queue]));
  expect(stored.get(kept.id), "negative control: a non-terminal re-import keeps the stored rank").toBe(3);
  expect(stored.get(closed.id), "a stored rank does not survive the move to done").toBeNull();
  expect(stored.get(born), "a rank carried by a done item is dropped").toBeNull();

  await importRaw([importItem(kept, { title: kept.title, status: "archived" })]);
  const db = openBrokerDb(broker.dbPath);
  const archived = db.query("SELECT status, queue FROM roadmap_items WHERE id = ?").get(kept.id);
  db.close();
  expect(archived, "a stored rank does not survive the move to archived").toEqual({ status: "archived", queue: null });
});

test("an import never takes a lot from the file: a stored card keeps its lot", async () => {
  const kept = crypto.randomUUID();
  await importRaw([{ id: kept, kind: "feature", title: "member of a named lot" }]);
  const db = openBrokerDb(broker.dbPath);
  db.run("UPDATE roadmap_items SET lot_id = 'lot-stored' WHERE id = ?", [kept]);

  const stored = [];
  for (const file of [{ lot_id: "lot-from-file", queue: 4 }, { queue: 5 }, { lot_id: "default", queue: 6 }]) {
    await importRaw([{ id: kept, kind: "feature", title: "member of a named lot", ...file }]);
    stored.push(db.query("SELECT lot_id, queue FROM roadmap_items WHERE id = ?").get(kept));
  }
  db.close();

  expect(stored).toEqual(Array(3).fill({ lot_id: "lot-stored", queue: null }));
});

test("a new card the file ranks in a named lot arrives unranked, never in the default queue", async () => {
  const [named, namedUnranked, plain, byDefault] = [1, 2, 3, 4].map(() => crypto.randomUUID()) as [
    string,
    string,
    string,
    string,
  ];

  await importRaw([
    { id: named, kind: "feature", title: "born ranked in a named lot", lot_id: "lot-from-file", queue: 2 },
    { id: namedUnranked, kind: "feature", title: "born unranked in a named lot", lot_id: "lot-from-file" },
    { id: plain, kind: "feature", title: "born ranked outside lots", queue: 3 },
    { id: byDefault, kind: "feature", title: "born ranked in the default lot", lot_id: "default", queue: 4 },
  ]);
  const db = openBrokerDb(broker.dbPath);
  const stored = [named, namedUnranked, plain, byDefault].map((id) =>
    db.query("SELECT lot_id, queue FROM roadmap_items WHERE id = ?").get(id)
  );
  db.close();

  expect(stored).toEqual([
    { lot_id: null, queue: null },
    { lot_id: null, queue: null },
    { lot_id: "default", queue: 3 },
    { lot_id: "default", queue: 4 },
  ]);
});

test.each([[42], [true], [{}], [[]]])("a new card with a malformed lot_id of %j arrives unranked", async (lotId) => {
  const id = crypto.randomUUID();

  await importRaw([{ id, kind: "feature", title: "malformed lot", lot_id: lotId, queue: 7 }]);
  const db = openBrokerDb(broker.dbPath);
  const stored = db.query("SELECT lot_id, queue FROM roadmap_items WHERE id = ?").get(id);
  db.close();

  expect(stored).toEqual({ lot_id: null, queue: null });
});

test("a new card whose file lot_id is null keeps its rank in the default lot", async () => {
  const id = crypto.randomUUID();

  await importRaw([{ id, kind: "feature", title: "null lot", lot_id: null, queue: 7 }]);
  const db = openBrokerDb(broker.dbPath);
  const stored = db.query("SELECT lot_id, queue FROM roadmap_items WHERE id = ?").get(id);
  db.close();

  expect(stored).toEqual({ lot_id: "default", queue: 7 });
});

test("a stored default-lot card keeps its place when the file ranks it in a named lot", async () => {
  const id = crypto.randomUUID();
  await importRaw([{ id, kind: "feature", title: "back in the default lot", queue: 1 }]);

  await importRaw([{ id, kind: "feature", title: "back in the default lot", lot_id: "lot-from-file", queue: 9 }]);
  const db = openBrokerDb(broker.dbPath);
  const stored = db.query("SELECT lot_id, queue FROM roadmap_items WHERE id = ?").get(id);
  db.close();

  expect(stored).toEqual({ lot_id: "default", queue: 1 });
});

test("an import skips a card of a lot under execution, force and a re-keying project included", async () => {
  const held = await createNamedLot(broker, PK, "held on import", [{ title: "held on import" }]);
  const prepared = await createNamedLot(broker, PK, "prepared on import", [{ title: "prepared on import" }]);
  seedLotExecution(broker, held, {
    run: { group: "import-holder-group", run: crypto.randomUUID() },
    controller: { instance_token: crypto.randomUUID(), peer_id: "import-holder" },
  });
  const [heldId, preparedId] = [held.ids[0]!, prepared.ids[0]!];
  const items = [heldId, preparedId].map((id) => ({ id, kind: "feature", title: "rewritten", status: "done" }));
  const stored = () => {
    const db = openBrokerDb(broker.dbPath, { readonly: true });
    try {
      return db.query("SELECT project_key, title, status FROM roadmap_items WHERE id = ?").get(heldId);
    } finally {
      db.close();
    }
  };

  const same = await post<ImportRes>(
    `${broker.url}/roadmap/import`,
    deckAuthored({ project_key: PK, force: true, items }, "/roadmap/import")
  );
  const rekeyed = await post<ImportRes>(`${broker.url}/roadmap/import`, {
    project_key: "github.com/vocsap/import-elsewhere",
    by: "unregistered-importer",
    force: true,
    items: [items[0]],
  });

  expect(same.body, JSON.stringify(same.body)).toEqual({ imported: 1, skipped: [heldId] });
  expect(rekeyed.body, JSON.stringify(rekeyed.body)).toEqual({ imported: 0, skipped: [heldId] });
  expect(stored()).toEqual({ project_key: PK, title: "held on import", status: "planned" });
});

type LotsRes = {
  imported: number;
  skipped: string[];
  lots_created: string[];
  cards_placed: string[];
  error?: string;
  code?: string;
};

let lotProjects = 0;
const freshProject = () => `github.com/vocsap/import-lots-${++lotProjects}`;

const importLots = (projectKey: string, body: Record<string, unknown>) =>
  post<LotsRes>(`${broker.url}/roadmap/import-lots`, {
    format: ROADMAP_FILE_FORMAT,
    project_key: projectKey,
    by: "restorer",
    ...body,
  });

const lotEntry = (fields: Partial<RoadmapLotFileEntry> = {}): RoadmapLotFileEntry => ({
  id: crypto.randomUUID(),
  name: "restored",
  created_by: "deck",
  created_at: "2026-01-01T00:00:00.000Z",
  closed_at: null,
  color: 2,
  members: [],
  ...fields,
});

const newCard = (title: string, fields: Record<string, unknown> = {}) => ({
  id: crypto.randomUUID() as string,
  kind: "feature",
  title,
  status: "planned",
  ...fields,
});

const member = (card: { id: string }, rank: number | null) => ({ card: card.id, rank });

function onDb<T>(work: (db: ReturnType<typeof openBrokerDb>) => T): T {
  const db = openBrokerDb(broker.dbPath);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

const written = () =>
  onDb((db) => {
    const tables = db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'roadmap%' ORDER BY name")
      .all() as { name: string }[];
    return Object.fromEntries(tables.map(({ name }) => [name, db.query(`SELECT * FROM "${name}"`).all()]));
  });

const placesOf = (projectKey: string) =>
  Object.fromEntries(
    onDb(
      (db) =>
        db.query("SELECT title, lot_id, queue FROM roadmap_items WHERE project_key = ?").all(projectKey) as {
          title: string;
          lot_id: string | null;
          queue: number | null;
        }[]
    ).map((c) => [c.title, [c.lot_id, c.queue]])
  );

const lotRows = (projectKey: string) =>
  onDb((db) => db.query("SELECT * FROM roadmap_lots WHERE project_key = ? ORDER BY created_at, id").all(projectKey) as RoadmapLot[]);

async function refusedWhole(projectKey: string, body: Record<string, unknown>, status: number, code: string, label = code) {
  const before = written();
  const res = await importLots(projectKey, body);
  expect([label, res.status, res.body.code], res.body.error).toEqual([label, status, code]);
  expect(written(), `${label}: a refused file wrote in a roadmap table`).toEqual(before);
  return res.body.error!;
}

test("import-lots creates a lot with its new cards in their waves, and leaves a default-queue card where it was", async () => {
  const pk = freshProject();
  const [a, b, c, plain] = [newCard("a"), newCard("b"), newCard("c"), newCard("plain", { queue: 4 })];
  const lot = lotEntry({ members: [member(a, 1), member(b, 1), member(c, 2)] });

  const res = await importLots(pk, { items: [a, b, c, plain], lots: [lot] });

  expect(res.status, res.body.error).toBe(200);
  expect(res.body).toEqual({ imported: 4, skipped: [], lots_created: [lot.id], cards_placed: [a.id, b.id, c.id] });
  expect(placesOf(pk)).toEqual({ a: [lot.id, 1], b: [lot.id, 1], c: [lot.id, 2], plain: ["default", 4] });
  const { members: _members, ...fields } = lot;
  expect(lotRows(pk)).toEqual([{ ...fields, project_key: pk }]);
});

test("a member names a card by id or unique prefix; an ambiguous or unknown one refuses the whole file", async () => {
  const pk = freshProject();
  const one = newCard("one", { id: "abcdef12-0000-4000-8000-000000000001" });
  const two = newCard("two", { id: "abcdef12-1111-4000-8000-000000000002" });
  const elsewhere = await createNamedLot(broker, freshProject(), "other project", [{ title: "foreign" }]);
  const file = (card: string) => ({ items: [one, two], lots: [lotEntry({ members: [{ card, rank: 1 }] })] });

  await refusedWhole(pk, file("abcdef12"), 400, "lot_invalid_request", "an ambiguous prefix");
  await refusedWhole(pk, file("abcdef1"), 404, "lot_unknown_card", "a prefix too short");
  await refusedWhole(pk, file("99999999"), 404, "lot_unknown_card", "no such card");
  await refusedWhole(pk, file(elsewhere.ids[0]!), 404, "lot_unknown_card", "a card of another project");

  const res = await importLots(pk, file("abcdef12-1"));
  expect(res.status, res.body.error).toBe(200);
  expect(res.body.cards_placed).toEqual([two.id]);
});

test("a card named twice, in one lot or in two, refuses the file", async () => {
  const pk = freshProject();
  const card = newCard("twice", { id: "0badcafe-0000-4000-8000-000000000001" });
  const byPrefix = { card: "0badcafe", rank: 2 };

  await refusedWhole(pk, { items: [card], lots: [lotEntry({ members: [member(card, 1), byPrefix] })] }, 400, "lot_invalid_request", "one lot");
  await refusedWhole(
    pk,
    { items: [card], lots: [lotEntry({ members: [member(card, 1)] }), lotEntry({ members: [byPrefix] })] },
    400,
    "lot_invalid_request",
    "two lots"
  );
});

test("a card of another named lot is refused, and the rest of the file with it", async () => {
  const pk = freshProject();
  const held = await createNamedLot(broker, pk, "holder", [{ title: "held elsewhere" }]);
  const fresh = newCard("fresh");

  const error = await refusedWhole(
    pk,
    { items: [fresh], lots: [lotEntry({ members: [member(fresh, 1), { card: held.ids[0]!, rank: 2 }] })] },
    409,
    "lot_mismatch"
  );

  expect(error).toContain(held.ids[0]!);
});

test("a fault in the last lot leaves no trace of the first, nor of any card", async () => {
  const pk = freshProject();
  const [good, directive] = [newCard("good"), newCard("order", { kind: "directive", directive: "clear" })];

  await refusedWhole(
    pk,
    { items: [good, directive], lots: [lotEntry({ members: [member(good, 1)] }), lotEntry({ members: [member(directive, 1)] })] },
    400,
    "lot_directive"
  );
  expect([placesOf(pk), lotRows(pk)]).toEqual([{}, []]);
});

test("a ranked card is open, active, and in an open lot", async () => {
  const pk = freshProject();
  const done = newCard("done", { status: "done" });
  const parked = newCard("parked", { inactive: true });
  const live = newCard("live");
  const closed = { closed_at: "2026-02-01T00:00:00.000Z", color: null };

  await refusedWhole(pk, { items: [done], lots: [lotEntry({ members: [member(done, 1)] })] }, 400, "lot_card_terminal");
  await refusedWhole(
    pk,
    deckAuthored({ project_key: pk, format: ROADMAP_FILE_FORMAT, items: [parked], lots: [lotEntry({ members: [member(parked, 1)] })] }),
    403,
    "lot_card_inactive"
  );
  await refusedWhole(pk, { items: [live], lots: [lotEntry({ ...closed, members: [member(live, null)] })] }, 409, "lot_closed", "a live member");
  await refusedWhole(pk, { items: [done], lots: [lotEntry({ ...closed, members: [member(done, 1)] })] }, 400, "lot_card_terminal", "a ranked member");

  const lot = lotEntry({ ...closed, members: [member(done, null)] });
  const res = await importLots(pk, { items: [done], lots: [lot] });
  expect(res.status, res.body.error).toBe(200);
  expect(placesOf(pk)).toEqual({ done: [lot.id, null] });
  expect(lotRows(pk).map((l) => [l.closed_at, l.color])).toEqual([[closed.closed_at, null]]);
});

test("a stored lot keeps its name and colour, takes ranks only while it has none, and takes the same file again", async () => {
  const pk = freshProject();
  const stored = await createNamedLot(broker, pk, "held name", [{ title: "member" }]);
  const [card] = stored.ids as [string];
  const before = lotRows(pk);
  const file = (rank: number, fields: Partial<RoadmapLotFileEntry> = {}) => ({
    lots: [lotEntry({ id: stored.lotId, name: "file name", color: 7, members: [{ card, rank }], ...fields })],
  });

  const first = await importLots(pk, file(2));
  expect(first.body, first.body.error).toEqual({ imported: 0, skipped: [], lots_created: [], cards_placed: [card] });
  expect(lotRows(pk)).toEqual(before);
  const after = written();

  const again = await importLots(pk, file(2));
  expect(again.body.cards_placed, again.body.error).toEqual([]);
  expect(written()).toEqual(after);

  await refusedWhole(pk, file(3), 409, "lot_queue_stale");
  const closedInFile = file(2, { closed_at: "2026-02-01T00:00:00.000Z", members: [] });
  await refusedWhole(pk, closedInFile, 409, "lot_closed", "closed in the file, open here");
  onDb((db) => db.run("UPDATE roadmap_lots SET closed_at = ? WHERE id = ?", ["2026-02-01T00:00:00.000Z", stored.lotId]));
  await refusedWhole(pk, file(2, { members: [] }), 409, "lot_closed", "open in the file, closed here");
});

test("an organisation file moves cards without touching what they say", async () => {
  const pk = freshProject();
  const created = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: pk,
    by: "author",
    title: "kept text",
    description: "kept description",
    queue: 3,
  });
  const lot = lotEntry({ members: [{ card: created.body.item.id.slice(0, 8), rank: 1 }] });

  const res = await importLots(pk, { lots: [lot] });

  expect(res.status, res.body.error).toBe(200);
  expect(onDb((db) => db.query("SELECT title, description, lot_id, queue, updated_by FROM roadmap_items WHERE project_key = ?").get(pk))).toEqual({
    title: "kept text",
    description: "kept description",
    lot_id: lot.id,
    queue: 1,
    updated_by: "restorer",
  });
});

test("a lot under execution takes no card and no rank, and takes an unchanged file", async () => {
  const pk = freshProject();
  const held = await createNamedLot(broker, pk, "running", [{ title: "running member" }]);
  const [card] = held.ids as [string];
  seedLotExecution(broker, held, {
    run: { group: "lots-holder-group", run: crypto.randomUUID() },
    controller: { instance_token: crypto.randomUUID(), peer_id: "lots-holder" },
  });
  const free = newCard("free");
  const file = (members: RoadmapLotFileEntry["members"]) => ({ items: [free], lots: [lotEntry({ id: held.lotId, members })] });

  // The seeded holder has no live run, so the broker records the execution as interrupted.
  await refusedWhole(pk, file([member(free, null)]), 409, "lot_execution_interrupted", "a card joining");
  await refusedWhole(pk, file([{ card, rank: 1 }]), 409, "lot_execution_interrupted", "a rank written");
  await refusedWhole(
    pk,
    { items: [{ id: card, kind: "feature", title: "rewritten" }], lots: [lotEntry({ id: held.lotId, members: [{ card, rank: null }] })] },
    409,
    "lot_execution_interrupted",
    "a skipped member"
  );

  const same = await importLots(pk, { lots: [lotEntry({ id: held.lotId, members: [{ card, rank: null }] })] });
  expect([same.status, same.body.cards_placed], same.body.error).toEqual([200, []]);
});

test("a card whose send is still open cannot leave the default queue for a lot", async () => {
  const pk = freshProject();
  const sent = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, { project_key: pk, by: "author", title: "sent", queue: 1 });
  const card = sent.body.item.id;
  onDb((db) =>
    db.run(
      `INSERT INTO roadmap_lot_dispatched
         (project_key, lot_id, epoch, card_id, operator_id, operation_id, mode, target_peer_id, sent_at)
       VALUES (?, 'default', 0, ?, 'op', 'operation-1', 'wave', 'peer', '2026-01-01T00:00:00.000Z')`,
      [pk, card]
    )
  );

  await refusedWhole(pk, { lots: [lotEntry({ members: [{ card, rank: 1 }] })] }, 409, "lot_open_send");
});

test("a locked member refuses the file unless forced, whether the file rewrites it or moves it", async () => {
  const pk = freshProject();
  const claimed = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, {
    project_key: pk,
    by: "holder-peer",
    title: "claimed",
    status: "in_progress",
  });
  const card = claimed.body.item.id;
  const lot = lotEntry({ members: [{ card, rank: 1 }] });
  const rewrite = { items: [{ id: card, kind: "feature", title: "rewritten" }], lots: [lot] };

  await refusedWhole(pk, rewrite, 409, "lot_card_locked", "rewritten");
  await refusedWhole(pk, { lots: [lot] }, 409, "lot_card_locked", "moved");

  const forced = await importLots(pk, { ...rewrite, force: true });
  expect(forced.status, forced.body.error).toBe(200);
  expect(placesOf(pk)).toEqual({ rewritten: [lot.id, 1] });
});

test("a lot without a colour gets a free one, and the file's own shape is validated before any write", async () => {
  const pk = freshProject();
  const lots = [lotEntry({ color: null }), lotEntry({ color: null, created_at: "2026-01-02T00:00:00.000Z" })];

  const res = await importLots(pk, { lots });
  expect(res.status, res.body.error).toBe(200);
  expect(lotRows(pk).map((l) => l.color)).toEqual([0, 1]);

  const card = newCard("never");
  await refusedWhole(pk, { items: [card], lots: [lotEntry({ color: 9 })] }, 400, "lot_invalid_request", "a colour");
  await refusedWhole(pk, { items: [card], lots: [lotEntry({ id: "not an id" })] }, 400, "lot_invalid_request", "an id");
  await refusedWhole(pk, { items: [card], format: "koryphaios-roadmap/3", lots: [] }, 400, "lot_invalid_request", "a format");
  await refusedWhole(pk, { items: [{ id: card.id }], lots: [] }, 400, "lot_invalid_request", "an item");
  await refusedWhole(pk, { items: {}, lots: [] }, 400, "lot_invalid_request", "items");
});

test("import turns no member of a named lot into a directive, on either route, and says why by code", async () => {
  const pk = freshProject();
  const held = await createNamedLot(broker, pk, "no directive", [{ title: "member" }]);
  const [card] = held.ids as [string];
  const items = [newCard("beside"), { id: card, kind: "directive", directive: "clear", title: "member" }];
  const before = written();

  const legacy = await post<LotsRes>(`${broker.url}/roadmap/import`, { project_key: pk, by: "restorer", items });
  expect([legacy.status, legacy.body.code], legacy.body.error).toEqual([400, "lot_directive"]);
  expect(written()).toEqual(before);
  await refusedWhole(pk, { items, lots: [] }, 400, "lot_directive");
});

test("a member of a named lot changes project only when the file brings its lot along", async () => {
  const from = freshProject();
  const to = freshProject();
  const held = await createNamedLot(broker, from, "renamed project", [{ title: "travels" }]);
  const [card] = held.ids as [string];
  onDb((db) => db.run("UPDATE roadmap_items SET queue = 1 WHERE id = ?", [card]));
  const exported = (await (await fetch(`${broker.url}/roadmap/export?project_key=${encodeURIComponent(from)}`)).json()) as {
    items: Record<string, unknown>[];
    lots: RoadmapLotFileEntry[];
  };
  const before = written();

  const legacy = await post<LotsRes>(`${broker.url}/roadmap/import`, { project_key: to, by: "restorer", items: exported.items });
  expect([legacy.status, legacy.body.code], legacy.body.error).toEqual([409, "lot_mismatch"]);
  await refusedWhole(to, { items: exported.items, lots: [] }, 409, "lot_mismatch", "without the lot");
  expect(written()).toEqual(before);

  const moved = await importLots(to, { items: exported.items, lots: exported.lots });
  expect(moved.status, moved.body.error).toBe(200);
  expect(placesOf(to)).toEqual({ travels: [held.lotId, 1] });
  expect(lotRows(to).map((l) => l.id)).toEqual([held.lotId]);
});

test("a stored member of a lot the file carries is one of its members there, or the file is refused", async () => {
  const from = freshProject();
  const to = freshProject();
  const held = await createNamedLot(broker, from, "closed in the file", [{ title: "still open" }]);
  const [card] = held.ids as [string];
  const items = [{ id: card, kind: "feature", title: "still open", status: "planned" }];
  const closed = lotEntry({ id: held.lotId, closed_at: "2026-02-01T00:00:00.000Z", color: null });

  const legacy = await post<LotsRes>(`${broker.url}/roadmap/import`, { project_key: to, by: "restorer", items });
  expect([legacy.status, legacy.body.code], legacy.body.error).toEqual([409, "lot_mismatch"]);
  await refusedWhole(to, { items, lots: [closed] }, 409, "lot_mismatch", "into another project");
  await refusedWhole(from, { items, lots: [lotEntry({ id: held.lotId })] }, 409, "lot_mismatch", "in its own project");

  const free = await post<UpsertRes>(`${broker.url}/roadmap/upsert`, { project_key: from, by: "author", title: "joins" });
  const joined = await importLots(from, {
    lots: [lotEntry({ id: held.lotId, members: [{ card: free.body.item.id, rank: null }] })],
  });
  expect(joined.body.cards_placed, joined.body.error).toEqual([free.body.item.id]);

  onDb((db) => db.run("UPDATE roadmap_items SET locked = 1, locked_by = 'holder' WHERE id = ?", [card]));
  const skipped = await importLots(from, { items, lots: [lotEntry({ id: held.lotId })] });
  expect([skipped.status, skipped.body.skipped], skipped.body.error).toEqual([200, [card]]);
});

test("two lots, one of them closed, come back from an export into an empty broker as they left", async () => {
  const pk = freshProject();
  const open = await createNamedLot(broker, pk, "open", [{ title: "w1" }, { title: "w2" }, { title: "w3" }]);
  const shut = await createNamedLot(broker, pk, "shut", [{ title: "s1", status: "done" }]);
  await post(`${broker.url}/roadmap/upsert`, deckAuthored({ project_key: pk, title: "loose", queue: 2 }, "/roadmap/upsert"));
  open.ids.forEach((id, i) => onDb((db) => db.run("UPDATE roadmap_items SET queue = ? WHERE id = ?", [[1, 1, 2][i]!, id])));
  onDb((db) => db.run("UPDATE roadmap_lots SET closed_at = ?, color = NULL WHERE id = ?", ["2026-02-01T00:00:00.000Z", shut.lotId]));
  // An old date, so that a restore stamping its own would differ whatever the clock reads.
  onDb((db) => db.run("UPDATE roadmap_items SET updated_at = '2026-01-15 10:00:00' WHERE project_key = ?", [pk]));
  type Dump = { format: string; exported_at: string; items: Record<string, unknown>[]; lots: RoadmapLotFileEntry[] };
  const exportOf = async (url: string) =>
    (await (await fetch(`${url}/roadmap/export?project_key=${encodeURIComponent(pk)}`)).json()) as Dump;
  /** Revisions and the tag derived from them belong to the broker that stores the card. */
  const carried = (dump: Dump) => {
    const { exported_at: _at, items, ...rest } = dump;
    return { ...rest, items: items.map(({ content_rev: _rev, dispatch_state_tag: _tag, ...item }) => item) };
  };
  const source = await exportOf(broker.url);
  expect(source.format).toBe(ROADMAP_FILE_FORMAT);
  expect(source.lots.map((l) => [l.name, l.closed_at === null, l.members.map((m) => m.rank)])).toEqual([
    ["open", true, [1, 1, 2]],
    ["shut", false, [null]],
  ]);

  const empty = await startBroker();
  try {
    const res = await post<LotsRes>(
      `${empty.url}/roadmap/import-lots`,
      deckAuthored({ format: source.format, project_key: pk, items: source.items, lots: source.lots })
    );
    expect(res.status, res.body.error).toBe(200);

    expect(carried(await exportOf(empty.url))).toEqual(carried(source));
  } finally {
    await stopBroker(empty);
  }
}, 30_000);

const LONG_CLOSED = "2020-01-02T00:00:00.000Z";

/** Drops every closed lot of the broker past its retention, as the periodic sweep does. */
const sweepLots = async () => void (await (await fetch(`${broker.url}/admin/purge-messages`)).json());

/** A closed lot of done cards, then purged: only its tombstone and its cards are left. */
async function purgedLot(titles: string[]) {
  const pk = freshProject();
  const lot = await createNamedLot(broker, pk, "purged", titles.map((title) => ({ title, status: "done" as const })));
  onDb((db) => db.run("UPDATE roadmap_lots SET closed_at = ?, color = NULL WHERE id = ?", [LONG_CLOSED, lot.lotId]));
  const dump = (await (await fetch(`${broker.url}/roadmap/export?project_key=${encodeURIComponent(pk)}`)).json()) as {
    items: Record<string, unknown>[];
    lots: RoadmapLotFileEntry[];
  };
  await sweepLots();
  expect(lotRows(pk)).toEqual([]);
  return { pk, dump, ...lot };
}

const shutAs = (projectKey: string) => lotRows(projectKey).map((lot) => [lot.id, lot.closed_at, lot.color]);

test("a file naming a lot purged here is refused whole, open or closed in the file, and the same id elsewhere is not", async () => {
  const { pk, dump, lotId } = await purgedLot(["shipped"]);

  const said = await refusedWhole(pk, { items: dump.items, lots: dump.lots }, 409, "lot_purged", "closed in the file");
  expect(said).toContain(lotId);
  const beside = { items: [newCard("beside")], lots: [lotEntry(), lotEntry({ id: lotId })] };
  await refusedWhole(pk, beside, 409, "lot_purged", "open in the file, behind a new lot");

  const elsewhere = await importLots(freshProject(), { lots: [lotEntry({ id: lotId })] });
  expect(elsewhere.status, elsewhere.body.error).toBe(200);
});

test("force brings a purged lot back closed, dated by the file or else by its closure, unranked, and the sweep keeps it", async () => {
  const { pk, lotId, ids } = await purgedLot(["one", "two"]);
  const [one, two] = ids as [string, string];
  const stillOpen = lotEntry({ id: lotId, color: 3, members: [{ card: one, rank: 1 }, { card: two, rank: 2 }] });

  const back = await importLots(pk, { lots: [stillOpen], force: true });

  expect(back.body, back.body.error).toEqual({ imported: 0, skipped: [], lots_created: [lotId], cards_placed: [one, two] });
  expect(placesOf(pk)).toEqual({ one: [lotId, null], two: [lotId, null] });
  await sweepLots();
  expect(shutAs(pk), "a lot brought back is kept from its return").toEqual([[lotId, LONG_CLOSED, null]]);
  const again = await importLots(pk, { lots: [lotEntry({ id: lotId, closed_at: LONG_CLOSED, color: null })] });
  expect([again.status, again.body.lots_created], again.body.error).toEqual([200, []]);

  const dated = await purgedLot(["three"]);
  const filed = "2021-05-05T00:00:00.000Z";
  await importLots(dated.pk, { lots: [lotEntry({ id: dated.lotId, closed_at: filed, color: null })], force: true });
  expect(shutAs(dated.pk)).toEqual([[dated.lotId, filed, null]]);
});

test("force brings no open card back into a purged lot", async () => {
  const { pk, lotId } = await purgedLot(["done"]);
  const card = newCard("still open");

  await refusedWhole(pk, { items: [card], lots: [lotEntry({ id: lotId, members: [member(card, 1)] })], force: true }, 409, "lot_closed");
});

async function cliImport(brokerUrl: string, dump: unknown) {
  const file = join(broker.tmpDir, `dump-${crypto.randomUUID()}.json`);
  await Bun.write(file, JSON.stringify(dump));
  const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "cli.ts"), "roadmap-import", file, "--by", "restorer"], {
    env: scrubEnv(broker.tmpDir, { CLAUDE_PEERS_BROKER_URL: brokerUrl }),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}

test("roadmap-import sends a file with lots to the lot route, and a broker without it is reported as untouched", async () => {
  const pk = freshProject();
  const card = newCard("through the cli");
  const lot = lotEntry({ members: [member(card, 1)] });
  const dump = { format: ROADMAP_FILE_FORMAT, project_key: pk, items: [card], lots: [lot] };

  const done = await cliImport(broker.url, dump);
  expect([done.code, done.err]).toEqual([0, ""]);
  expect(done.out).toContain("1 lot(s) created");
  expect(placesOf(pk)).toEqual({ "through the cli": [lot.id, 1] });

  const refused = await cliImport(broker.url, { ...dump, lots: [lotEntry({ members: [{ card: "99999999", rank: 1 }] })] });
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("lot_unknown_card");
  expect(refused.err).not.toContain("nothing was written");

  const paths: string[] = [];
  const older = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      paths.push(path);
      if (path === "/roadmap/import") return Response.json({ imported: 1, skipped: [] });
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  try {
    const url = `http://127.0.0.1:${older.port}`;
    const untouched = await cliImport(url, dump);
    expect(untouched.code).toBe(1);
    expect(untouched.err).toContain("this broker has no lot import, nothing was written");
    expect(paths).toEqual(["/roadmap/import-lots"]);

    const plain = await cliImport(url, { project_key: pk, items: [card], lots: [] });
    expect([plain.code, plain.err]).toEqual([0, ""]);
    expect(paths).toEqual(["/roadmap/import-lots", "/roadmap/import"]);
  } finally {
    older.stop(true);
  }
}, 30_000);
