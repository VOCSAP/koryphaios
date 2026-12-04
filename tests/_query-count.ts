// Preloaded into a broker under test: a request carrying COUNT_QUERIES_HEADER is
// answered with the number of statements it asked the database for. The count
// follows the request's own async context, so a timer's reads are never in it.
import { AsyncLocalStorage } from "node:async_hooks";
import { Database } from "bun:sqlite";
import { appendFileSync } from "node:fs";

export const COUNT_QUERIES_HEADER = "x-count-queries";
export const QUERY_COUNT_HEADER = "x-query-count";
/**
 * Names the file a broker appends one JSON line to for each `all()` it runs on
 * the upstream card places, the lot facts or the lot controllers, a timer's reads included.
 */
export const ROW_LOG_ENV = "TEST_LOT_ROW_LOG";
const ROW_LOGGED = /\b(roadmap_lot_upstream_places|roadmap_lot_facts)\b|\bcontroller_peer_id FROM\b/;
/**
 * Names the file a broker appends one JSON line of query plan to, for each relayed creator lookup and each
 * reading of the pulled conflict heads.
 */
export const PLAN_LOG_ENV = "TEST_LOT_PLAN_LOG";
const PLAN_LOGGED = /\brelayed_created_by = json_extract\(|\bSELECT conflict_id, revision FROM roadmap_lot_upstream_conflicts\b/;

type Handler = (this: unknown, req: Request, server: unknown) => Response | undefined | Promise<Response | undefined>;

// Importing the header names from a test file patches nothing there.
if (Bun.main.endsWith("broker.ts")) {
  countBrokerQueries();
  const rowLog = process.env[ROW_LOG_ENV];
  if (rowLog) logLotRowsRead(rowLog);
  const planLog = process.env[PLAN_LOG_ENV];
  if (planLog) logQueryPlans(planLog);
}

function logQueryPlans(path: string): void {
  const query = Database.prototype.query;
  Database.prototype.query = function (this: Database, ...args: Parameters<typeof query>) {
    const sql = String(args[0]);
    if (PLAN_LOGGED.test(sql)) {
      const explain = this.prepare(`EXPLAIN QUERY PLAN ${sql}`);
      const plan = explain.all() as { detail: string }[];
      // Left to the statement cache, it keeps a read open and the broker's next write is refused as locked.
      explain.finalize();
      appendFileSync(path, `${JSON.stringify(plan.map((row) => row.detail))}\n`);
    }
    return query.apply(this, args);
  } as typeof query;
}

function logLotRowsRead(path: string): void {
  const query = Database.prototype.query;
  const wrapped = new WeakSet<object>();
  Database.prototype.query = function (this: Database, ...args: Parameters<typeof query>) {
    const statement = query.apply(this, args);
    const sql = String(args[0]);
    // `query` hands the same statement back for the same text.
    if (ROW_LOGGED.test(sql) && !wrapped.has(statement)) {
      wrapped.add(statement);
      const all = statement.all.bind(statement);
      statement.all = ((...params: Parameters<typeof all>) => {
        const rows = all(...params);
        appendFileSync(path, `${JSON.stringify({ sql, rows: rows.length })}\n`);
        return rows;
      }) as typeof statement.all;
    }
    return statement;
  } as typeof query;
}

function countBrokerQueries(): void {
  const counting = new AsyncLocalStorage<{ queries: number }>();
  const query = Database.prototype.query;
  Database.prototype.query = function (this: Database, ...args: Parameters<typeof query>) {
    const seen = counting.getStore();
    if (seen) seen.queries += 1;
    return query.apply(this, args);
  } as typeof query;
  const serve = Bun.serve as unknown as (options: { fetch: Handler }) => unknown;
  (Bun as unknown as { serve: typeof serve }).serve = (options) => {
    const handle = options.fetch;
    return serve({
      ...options,
      fetch(req, server) {
        if (!req.headers.has(COUNT_QUERIES_HEADER)) return handle.call(this, req, server);
        const seen = { queries: 0 };
        return counting.run(seen, async () => {
          const response = await handle.call(this, req, server);
          response?.headers.set(QUERY_COUNT_HEADER, String(seen.queries));
          return response;
        });
      },
    });
  };
}
