import type { Database } from "bun:sqlite";
import { LOT_EFFECT_FACTS_MAX } from "./roadmap-lot-sync.ts";

/**
 * The fact rows a reading of some lots takes, up to its condition on their project: all those held, or those
 * written here and not yet acknowledged as shared. The latter go by an index that visits no pulled fact, whose
 * number another broker chooses.
 */
export function lotFactRows(unshared: boolean): string {
  return unshared
    ? "roadmap_lot_facts INDEXED BY idx_roadmap_lot_facts_unshared WHERE written_here = 1 AND shared = 0 AND"
    : "roadmap_lot_facts WHERE";
}

/**
 * How many fact rows these lots of a project hold and what their stored text weighs in bytes, over one row past
 * the bound on facts at most: whoever may push facts decides how many are held. The bound is bound here, so that
 * the proof that no further row is visited covers the whole read.
 */
export function weighHeldLotFacts(
  db: Pick<Database, "query">,
  projectKey: string,
  lotIds: readonly string[],
  unshared = false
): { facts: number; bytes: number } {
  return db
    .query(
      `SELECT COUNT(*) AS facts, COALESCE(SUM(bytes), 0) AS bytes FROM (
         SELECT octet_length(parents) + octet_length(payload) + COALESCE(octet_length(frontier), 0) AS bytes
           FROM ${lotFactRows(unshared)} project_key = ?1 AND lot_id IN (SELECT value FROM json_each(?2)) LIMIT ?3)`
    )
    .get(projectKey, JSON.stringify(lotIds), LOT_EFFECT_FACTS_MAX + 1) as { facts: number; bytes: number };
}
