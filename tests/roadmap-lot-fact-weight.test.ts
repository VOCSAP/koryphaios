import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { weighHeldLotFacts } from "../shared/roadmap-lot-fact-weight.ts";
import { LOT_EFFECT_FACTS_MAX } from "../shared/roadmap-lot-sync.ts";

/**
 * A fact table whose row two past the bound raises as it is produced, so that a read reaching it fails whichever
 * columns it evaluates.
 */
function trappedFacts(): Database {
  const last = LOT_EFFECT_FACTS_MAX + 1;
  const db = new Database(":memory:");
  db.run(`CREATE VIEW roadmap_lot_facts AS
    WITH RECURSIVE n(i) AS (
      SELECT 1 UNION ALL SELECT CASE WHEN i = ${last} THEN json('{' || i) ELSE i + 1 END FROM n WHERE i <= ${last})
    SELECT 'project' AS project_key, 'lot' AS lot_id, '[]' AS parents, NULL AS frontier, 'é' AS payload FROM n`);
  return db;
}

test("the held facts of some lots are counted and weighed without reaching any row past one over the bound", () => {
  const db = trappedFacts();

  expect(() => db.query("SELECT COUNT(*) FROM roadmap_lot_facts").get()).toThrow("malformed JSON");

  expect(weighHeldLotFacts(db, "project", ["lot"])).toEqual({
    facts: LOT_EFFECT_FACTS_MAX + 1,
    bytes: (LOT_EFFECT_FACTS_MAX + 1) * 4,
  });
});
