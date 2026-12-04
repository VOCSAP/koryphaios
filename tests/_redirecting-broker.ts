/**
 * Two real servers, because a fake fetch cannot follow anything: `url` answers
 * with a redirect to the same path on a second server. `received` records what
 * `url` was asked, `reached` what got to the second one. `served` paths are
 * answered in place instead.
 */
export function redirectingBroker(served: Record<string, unknown> = {}) {
  const received: string[] = [];
  const reached: string[] = [];
  const target = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      reached.push(`${request.method} ${new URL(request.url).pathname}`);
      return Response.json({});
    },
  });
  const front = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      received.push(`${request.method} ${path}`);
      if (path in served) return Response.json(served[path]);
      return new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${target.port}${path}` } });
    },
  });
  return {
    url: `http://127.0.0.1:${front.port}`,
    received,
    reached,
    stop(): void {
      front.stop(true);
      target.stop(true);
    },
  };
}
