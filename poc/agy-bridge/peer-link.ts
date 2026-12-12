import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { z } from "zod";

/** One message as the claude-peers server pushes it to Claude Code. */
export interface InboundMessage {
  from_peer_id: string;
  content: string;
  meta: Record<string, unknown>;
  received_at: string;
}

const ChannelNotification = z.object({
  method: z.literal("notifications/claude/channel"),
  params: z.object({ content: z.string(), meta: z.record(z.string(), z.unknown()).optional() }).passthrough(),
});

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface PeerLinkOptions {
  cwd: string;
  env?: Record<string, string>;
  /** Defaults to the repo's own server.ts, i.e. exactly what Claude Code spawns. */
  serverScript?: string;
  onMessage: (m: InboundMessage) => void;
  onStderr?: (line: string) => void;
}

/**
 * The agy side of the peer network: an MCP CLIENT of the unmodified claude-peers
 * server.ts. Registration, heartbeat, WebSocket delivery and group resolution are
 * the server's; this class only plays the role Claude Code plays: it receives
 * notifications/claude/channel and calls the peer tools.
 */
export class PeerLink {
  private client = new Client({ name: "kory-agy-bridge", version: "0.1.0" });
  private transport: StdioClientTransport;

  constructor(private readonly opts: PeerLinkOptions) {
    this.transport = new StdioClientTransport({
      command: "bun",
      args: [opts.serverScript ?? join(REPO_ROOT, "server.ts")],
      cwd: opts.cwd,
      env: opts.env ?? (process.env as Record<string, string>),
      stderr: "pipe",
    });
    this.client.setNotificationHandler(ChannelNotification, (n) => {
      const meta = (n.params.meta ?? {}) as Record<string, unknown>;
      opts.onMessage({
        from_peer_id: String(meta.from_peer_id ?? "unknown"),
        content: n.params.content,
        meta,
        received_at: new Date().toISOString(),
      });
    });
  }

  async start(): Promise<void> {
    await this.client.connect(this.transport);
    const err = this.transport.stderr;
    if (err && this.opts.onStderr) {
      let buf = "";
      err.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          this.opts.onStderr!(buf.slice(0, i));
          buf = buf.slice(i + 1);
        }
      });
    }
  }

  async call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    const res = await this.client.callTool({ name, arguments: args });
    const content = (res.content ?? []) as Array<{ type: string; text?: string }>;
    const text = content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
    return { text, isError: res.isError === true };
  }

  async whoami(): Promise<{ peer_id: string; group_name?: string; ws_connected?: boolean }> {
    const { text, isError } = await this.call("whoami", {});
    if (isError) throw new Error(`whoami failed: ${text}`);
    return JSON.parse(text);
  }

  send(toId: string, message: string) {
    return this.call("send_message", { to_peer_id: toId, message });
  }

  listPeers(scope: "machine" | "directory" | "repo" = "machine") {
    return this.call("list_peers", { scope });
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
