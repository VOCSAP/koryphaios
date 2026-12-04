import type { Database } from "bun:sqlite";
import { LOT_EFFECT_FACTS_MAX } from "./roadmap-lot-sync.ts";

/**
 * How many fact rows these lots of a project hold and what their stored text weighs in bytes, over one row past
 * the bound on facts at most: whoever may push facts decides how many are held. The bound is bound here, so that
 * the proof that no further row is visited covers the whole read.
 */
export function weighHeldLotFacts(
  db: Pick<Database, "query">,
  projectKey: string,
  lotIds: readonly string[]
): { facts: number; bytes: number } {
  return db
    .query(
      `SELECT COUNT(*) AS facts, COALESCE(SUM(bytes), 0) AS bytes FROM (
         SELECT octet_length(parents) + octet_length(payload) + COALESCE(octet_length(frontier), 0) AS bytes
           FROM roadmap_lot_facts
          WHERE project_key = ?1 AND lot_id IN (SELECT value FROM json_each(?2)) LIMIT ?3)`
    )
    .get(projectKey, JSON.stringify(lotIds), LOT_EFFECT_FACTS_MAX + 1) as { facts: number; bytes: number };
}
