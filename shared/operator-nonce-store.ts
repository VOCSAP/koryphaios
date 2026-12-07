import type { Database } from "bun:sqlite";
import { APPROVAL_AUTH_SKEW_SEC } from "./approval.ts";
import type { NonceVerdict } from "./approval-scope.ts";

/**
 * A proof is accepted from `ts - skew` to `ts + skew` and its nonce is recorded
 * when it arrives, so a nonce recorded at T can still be replayed until
 * T + 2 x skew.
 */
const NONCE_RETENTION_SEC = 2 * APPROVAL_AUTH_SKEW_SEC;
export const NONCE_PURGE_MIN_ROWS = 1_000;

export interface OperatorNonceStore {
  remember(nonce: string, nowSec: number): NonceVerdict;
  /** Deletes the rows past the retention; returns how many are left. */
  purge(nowSec: number): number;
}

/**
 * Nonces of operator proofs, kept in the broker's own database so a restart
 * does not reopen the validity window of a proof already spent. Nothing is
 * evicted by count: a nonce leaves only once its proof is past the skew window.
 */
export function createOperatorNonceStore(
  db: Database,
  onError: (error: unknown) => void,
  bootSec: number = Math.floor(Date.now() / 1000)
): OperatorNonceStore {
  db.run(`
    CREATE TABLE IF NOT EXISTS operator_proof_nonces (
      nonce TEXT PRIMARY KEY,
      seen_at INTEGER NOT NULL
    ) WITHOUT ROWID
  `);
  db.run("CREATE INDEX IF NOT EXISTS idx_operator_proof_nonces_seen ON operator_proof_nonces(seen_at)");

  let rows = 0;
  let purgeAt = NONCE_PURGE_MIN_ROWS;

  // A clock that steps back by more than the skew after a purge reopens a replay: the store assumes it does not.
  function purge(nowSec: number): number {
    db.query("DELETE FROM operator_proof_nonces WHERE seen_at < ?").run(nowSec - NONCE_RETENTION_SEC);
    rows = (db.query("SELECT COUNT(*) AS n FROM operator_proof_nonces").get() as { n: number }).n;
    purgeAt = Math.max(NONCE_PURGE_MIN_ROWS, 2 * rows);
    return rows;
  }

  try {
    purge(bootSec);
  } catch (error) {
    onError(error);
  }

  return {
    purge,
    remember(nonce, nowSec) {
      let fresh: boolean;
      try {
        fresh = db.query("INSERT OR IGNORE INTO operator_proof_nonces (nonce, seen_at) VALUES (?, ?)").run(nonce, nowSec).changes === 1;
      } catch (error) {
        onError(error);
        return "unavailable";
      }
      if (!fresh) return "replayed";
      rows += 1;
      if (rows >= purgeAt) {
        try {
          purge(nowSec);
        } catch (error) {
          onError(error);
          purgeAt = Math.max(NONCE_PURGE_MIN_ROWS, 2 * rows);
        }
      }
      return "fresh";
    },
  };
}
