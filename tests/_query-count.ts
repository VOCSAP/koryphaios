// Preloaded into a broker under test: a request carrying COUNT_QUERIES_HEADER is
// answered with the number of statements it asked the database for. The count
// follows the request's own async context, so a timer's reads are never in it.
import { AsyncLocalStorage } from "node:async_hooks";
import { Database } from "bun:sqlite";

export const COUNT_QUERIES_HEADER = "x-count-queries";
export const QUERY_COUNT_HEADER = "x-query-count";

type Handler = (this: unknown, req: Request, server: unknown) => Response | undefined | Promise<Response | undefined>;

// Importing the header names from a test file patches nothing there.
if (Bun.main.endsWith("broker.ts")) countBrokerQueries();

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
