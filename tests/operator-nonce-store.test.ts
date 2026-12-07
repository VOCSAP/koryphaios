import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { APPROVAL_AUTH_SKEW_SEC } from "../shared/approval.ts";
import { createOperatorNonceStore, NONCE_PURGE_MIN_ROWS } from "../shared/operator-nonce-store.ts";

// A proof is valid from ts - skew to ts + skew, so a nonce recorded on arrival can be replayed for twice the skew.
const NONCE_RETENTION_SEC = 2 * APPROVAL_AUTH_SKEW_SEC;

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "operator-nonce-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const NOW = 1_800_000_000;

/** A file database opened the way the broker opens its own. */
function openFile(name: string): { db: Database; path: string } {
  const path = join(dir, `${name}-${randomUUID()}.db`);
  const db = new Database(path);
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA busy_timeout = 3000");
  return { db, path };
}

function rowCount(db: Database): number {
  return (db.query("SELECT COUNT(*) AS n FROM operator_proof_nonces").get() as { n: number }).n;
}

/** The queries whose SQL starts with `prefix` are counted, and optionally made to throw. */
function watched(db: Database, prefix: string, throws = false): { db: Database; seen: () => number } {
  let seen = 0;
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === "query") {
        return (sql: string) => {
          if (sql.startsWith(prefix)) {
            seen += 1;
            if (throws) throw new Error("disk I/O error");
          }
          return target.query(sql);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: proxy, seen: () => seen };
}

describe("operator nonce store", () => {
  test("a nonce stays spent across a restart on the same file, and a nonce never seen is fresh", () => {
    const first = openFile("restart");
    const kept = randomUUID();
    const store = createOperatorNonceStore(first.db, () => {}, NOW);
    expect(store.remember(kept, NOW)).toBe("fresh");
    expect(store.remember(kept, NOW)).toBe("replayed");
    first.db.close();

    const reopened = new Database(first.path);
    const restarted = createOperatorNonceStore(reopened, () => {}, NOW + 5);
    try {
      expect(restarted.remember(kept, NOW + 5), "the spent nonce is refused after the restart").toBe("replayed");
      expect(restarted.remember(randomUUID(), NOW + 5), "a new nonce is accepted after the restart").toBe("fresh");
    } finally {
      reopened.close();
    }
  });

  test("a nonce inside the retention survives the purge at creation, one past it is purged and may be used again", () => {
    const { db, path } = openFile("retention");
    const inside = randomUUID();
    const past = randomUUID();
    createOperatorNonceStore(db, () => {}, NOW);
    db.run("INSERT INTO operator_proof_nonces (nonce, seen_at) VALUES (?, ?), (?, ?)", [
      inside,
      NOW - NONCE_RETENTION_SEC,
      past,
      NOW - NONCE_RETENTION_SEC - 1,
    ]);
    db.close();

    const reopened = new Database(path);
    const store = createOperatorNonceStore(reopened, () => {}, NOW);
    try {
      expect(rowCount(reopened), "only the row past the retention is gone").toBe(1);
      expect(store.remember(inside, NOW), "a nonce exactly at the retention is still spent").toBe("replayed");
      expect(store.remember(past, NOW), "a purged nonce is no longer held").toBe("fresh");
    } finally {
      reopened.close();
    }
  });

  test("a burst of live nonces past the old cache cap evicts none, and purges a handful of times, not once per nonce", () => {
    const { db } = openFile("burst");
    const purges = watched(db, "DELETE");
    const store = createOperatorNonceStore(purges.db, () => {}, NOW);
    const ids = Array.from({ length: 12_000 }, () => randomUUID());
    try {
      db.run("BEGIN");
      for (const id of ids) expect(store.remember(id, NOW)).toBe("fresh");
      db.run("COMMIT");

      expect(rowCount(db), "every live nonce is held").toBe(ids.length);
      expect(store.remember(ids[0]!, NOW + 1), "the oldest of the burst is still refused").toBe("replayed");
      expect(store.remember(ids[5_000]!, NOW + 1), "a middle one is still refused").toBe("replayed");
      expect(purges.seen(), "the purge follows the row count, not each insert").toBeLessThan(10);
    } finally {
      db.close();
    }
  });

  test("past the row threshold the purge drops the rows past the retention and keeps the live ones", () => {
    const { db } = openFile("threshold");
    const store = createOperatorNonceStore(db, () => {}, NOW);
    const later = NOW + NONCE_RETENTION_SEC + 10;
    const aged = Array.from({ length: NONCE_PURGE_MIN_ROWS }, () => randomUUID());
    const live = Array.from({ length: NONCE_PURGE_MIN_ROWS }, () => randomUUID());
    try {
      db.run("BEGIN");
      for (const id of aged) store.remember(id, NOW);
      expect(rowCount(db), "the first purge finds nothing past the retention").toBe(aged.length);
      for (const id of live) store.remember(id, later);
      db.run("COMMIT");

      expect(rowCount(db), "the aged rows went when the count doubled").toBe(live.length);
      expect(store.remember(live[0]!, later), "a live nonce is still spent").toBe("replayed");
      expect(store.remember(aged[0]!, later), "an aged nonce is released").toBe("fresh");
    } finally {
      db.close();
    }
  });

  test("a write that fails is traced and refused as unavailable, never accepted", () => {
    const { db } = openFile("write-failure");
    const errors: unknown[] = [];
    const store = createOperatorNonceStore(db, (error) => errors.push(error), NOW);
    db.close();

    expect(store.remember(randomUUID(), NOW)).toBe("unavailable");
    expect(errors, "the failure reaches the trace").toHaveLength(1);
  });

  test("a purge that fails is traced and does not turn the recorded nonce into a refusal", () => {
    const { db } = openFile("purge-failure");
    const errors: unknown[] = [];
    const failing = watched(db, "DELETE", true);
    const store = createOperatorNonceStore(failing.db, (error) => errors.push(error), NOW);
    expect(errors, "the failed purge at creation is traced").toHaveLength(1);
    try {
      db.run("BEGIN");
      for (let i = 0; i < NONCE_PURGE_MIN_ROWS - 1; i++) store.remember(randomUUID(), NOW);
      const last = randomUUID();
      expect(store.remember(last, NOW), "the nonce that triggers the failing purge is accepted").toBe("fresh");
      expect(errors, "the failed purge past the threshold is traced too").toHaveLength(2);
      expect(store.remember(last, NOW), "and it is held").toBe("replayed");
      for (let i = 0; i < 5; i++) store.remember(randomUUID(), NOW);
      db.run("COMMIT");
      expect(errors, "a purge that keeps failing is not retried on every insert").toHaveLength(2);
    } finally {
      db.close();
    }
  });
});
