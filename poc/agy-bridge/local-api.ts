import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { timingSafeEqual } from "node:crypto";
import type { Inbox } from "./inbox.ts";
import type { PeerLink } from "./peer-link.ts";

export interface LocalApiOptions {
  port: number;
  token: string;
  link: PeerLink;
  inbox: Inbox;
  /** Called after agy sent a message itself, so an auto-reply is not sent twice. */
  onAgySend?: (toPeerId: string) => void;
  log: (line: string) => void;
}

const TOOLS = [
  {
    name: "peers_whoami",
    description: "Your own peer_id and group on the claude-peers network.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "peers_list",
    description: "List the other agents (Claude Code sessions, other bridges) you can message.",
    inputSchema: {
      type: "object",
      properties: { scope: { type: "string", enum: ["machine", "directory", "repo"], description: "Default machine." } },
    },
  },
  {
    name: "peers_send",
    description: "Send a message to another agent by peer_id (from peers_list or from a peer message). It is pushed to a Claude Code session at once.",
    inputSchema: {
      type: "object",
      properties: {
        to_peer_id: { type: "string" },
        message: { type: "string" },
      },
      required: ["to_peer_id", "message"],
    },
  },
  {
    name: "peers_inbox",
    description: "Take the peer messages received and not yet handed to you.",
    inputSchema: { type: "object", properties: {} },
  },
];

function authorized(req: Request, token: string): boolean {
  const got = req.headers.get("authorization") ?? "";
  const want = `Bearer ${token}`;
  return got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

/**
 * Loopback HTTP surface of the bridge: a Streamable HTTP MCP server for agy
 * (agy accepts `serverUrl` with headers) and two endpoints for the agy hooks.
 */
export function startLocalApi(opts: LocalApiOptions) {
  const mcpServer = () => {
    const server = new Server({ name: "kory-peers", version: "0.1.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], isError });
      switch (req.params.name) {
        case "peers_whoami":
          return text(JSON.stringify(await opts.link.whoami(), null, 2));
        case "peers_list": {
          const scope = args.scope === "directory" || args.scope === "repo" ? args.scope : "machine";
          const r = await opts.link.listPeers(scope);
          return text(r.text, r.isError);
        }
        case "peers_send": {
          const to = String(args.to_peer_id ?? "");
          const r = await opts.link.send(to, String(args.message ?? ""));
          if (!r.isError) opts.onAgySend?.(to);
          return text(r.text, r.isError);
        }
        case "peers_inbox":
          return text(JSON.stringify(opts.inbox.drain(), null, 2));
        default:
          return text(`Unknown tool ${req.params.name}`, true);
      }
    });
    return server;
  };

  return Bun.serve({
    hostname: "127.0.0.1",
    port: opts.port,
    // A hook's long poll outlives Bun's 10 s default.
    idleTimeout: 120,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/health") return Response.json({ ok: true });
      if (!authorized(req, opts.token)) return new Response("unauthorized", { status: 401 });
      if (url.pathname === "/mcp") {
        // Stateless: one server and transport per request.
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        await mcpServer().connect(transport);
        return transport.handleRequest(req);
      }
      if (req.method === "POST" && url.pathname === "/hook/drain") {
        return Response.json({ messages: opts.inbox.drain() });
      }
      if (req.method === "POST" && url.pathname === "/hook/wait") {
        const body = (await req.json().catch(() => ({}))) as { timeout_sec?: number };
        const sec = Math.min(Math.max(Number(body.timeout_sec) || 0, 0), 100);
        return Response.json({ messages: await opts.inbox.waitAndDrain(sec * 1000) });
      }
      return new Response("not found", { status: 404 });
    },
  });
}
