#!/usr/bin/env bun
/**
 * End-to-end check of the bridge against a real, isolated broker, with
 * fake-agy.ts in place of agy. A "Claude Code" peer is a PeerLink: the same MCP
 * client role Claude Code plays towards server.ts.
 *
 *   bun poc/agy-bridge/demo.ts [--pty on|off]
 */
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PeerLink, REPO_ROOT, type InboundMessage } from "./peer-link.ts";
import { readState } from "./state.ts";

const { values } = parseArgs({ options: { pty: { type: "string", default: "off" } } });
const here = join(REPO_ROOT, "poc", "agy-bridge");
const root = mkdtempSync(join(tmpdir(), "kory-agy-demo-"));
const workspace = join(root, "workspace");
mkdirSync(workspace);
Bun.spawnSync(["git", "init", "-q"], { cwd: workspace });
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  XDG_CONFIG_HOME: join(root, "xdg"),
  APPDATA: join(root, "appdata"),
  CLAUDE_PEERS_LOG_DIR: join(root, "logs"),
  CLAUDE_PEERS_PORT: String(20000 + Math.floor(Math.random() * 20000)),
  KORY_AGY_BRIDGE_STATE_DIR: join(root, "state"),
};
Object.assign(process.env, env);
const bridgePort = String(40000 + Math.floor(Math.random() * 20000));

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures++;
};

const received: InboundMessage[] = [];
let waiter: ((m: InboundMessage) => void) | null = null;
const cc = new PeerLink({
  cwd: workspace,
  env,
  onMessage: (m) => {
    received.push(m);
    waiter?.(m);
  },
});
const nextMessage = (ms: number) =>
  new Promise<InboundMessage | null>((resolve) => {
    const t = setTimeout(() => resolve(null), ms);
    waiter = (m) => {
      clearTimeout(t);
      waiter = null;
      resolve(m);
    };
  });

function startBridge(driver: string) {
  return Bun.spawn(
    ["bun", join(here, "bridge.ts"), "--cwd", workspace, "--driver", driver, "--agy-bin", join(here, "fake-agy.ts"), "--pty", values.pty!, "--port", bridgePort],
    { env, stdout: "inherit", stderr: "inherit" }
  );
}

async function waitForBridge(pid: number) {
  for (let i = 0; i < 100; i++) {
    const s = readState(workspace);
    if (s && s.pid === pid && s.peer_id) {
      const ok = await fetch(`http://127.0.0.1:${s.port}/health`).then((r) => r.ok, () => false);
      if (ok) return s;
    }
    await Bun.sleep(100);
  }
  throw new Error("bridge did not come up");
}

// The demo owns its broker, so server.ts finds it alive and spawns none.
const broker = Bun.spawn(["bun", join(REPO_ROOT, "broker.ts")], { env, stdout: "ignore", stderr: "ignore" });
for (let i = 0; i < 100; i++) {
  const up = await fetch(`http://127.0.0.1:${env.CLAUDE_PEERS_PORT}/health`).then((r) => r.ok, () => false);
  if (up) break;
  await Bun.sleep(100);
}
let bridge = startBridge("headless");
try {
  await cc.start();
  const me = await cc.whoami();
  const state = await waitForBridge(bridge.pid);
  console.log(`cc peer = ${me.peer_id}, agy peer = ${state.peer_id}`);

  const peers = await cc.listPeers("machine");
  check(peers.text.includes(state.peer_id!), "the Claude Code peer sees the agy bridge in list_peers");

  await cc.send(state.peer_id!, "What is 2+2?");
  const reply = await nextMessage(20_000);
  check(reply?.from_peer_id === state.peer_id && /handled: What is 2\+2\?/.test(reply.content), "agy's answer is pushed back to the Claude Code peer as a channel message");

  await cc.send(state.peer_id!, "ack, thanks");
  check((await nextMessage(4_000)) === null, "an acknowledgement gets NO_REPLY, so no ping-pong");

  await cc.send(state.peer_id!, `relay to ${me.peer_id}: hello through peers_send`);
  const relayed = await nextMessage(20_000);
  check(relayed?.content.startsWith("hello through peers_send") === true, "agy reaches a peer itself through the peers_send MCP tool");
  check((await nextMessage(3_000)) === null, "no duplicate auto-reply after agy wrote with peers_send");

  const mcp = new Client({ name: "demo", version: "0" });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${state.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${state.token}` } },
    })
  );
  const tools = (await mcp.listTools()).tools.map((t) => t.name).sort();
  check(tools.join(",") === "peers_inbox,peers_list,peers_send,peers_whoami", "the MCP surface for agy lists the four peers_* tools");
  await mcp.close();
  const unauth = await fetch(`http://127.0.0.1:${state.port}/hook/drain`, { method: "POST" });
  check(unauth.status === 401, "the local API refuses a call without the bearer token");

  bridge.kill("SIGTERM");
  await bridge.exited;

  bridge = startBridge("hooks");
  const hstate = await waitForBridge(bridge.pid);
  await cc.send(hstate.peer_id!, "please review src/app.ts");
  await Bun.sleep(1_000);
  const runHook = (event: string) => {
    const p = Bun.spawnSync(["bun", join(here, "hook.ts")], {
      env,
      stdin: Buffer.from(JSON.stringify({ hookEventName: event, cwd: workspace, workspacePaths: [workspace] })),
    });
    return JSON.parse(p.stdout.toString() || "{}");
  };
  const pre = runHook("PreInvocation");
  const injected = pre.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
  check(injected.includes("please review src/app.ts") && injected.includes(`from="${me.peer_id}"`), "the PreInvocation hook injects the waiting message with its sender");
  check(JSON.stringify(runHook("PostInvocation")) === "{}", "a drained message is not injected twice");
  await cc.send(hstate.peer_id!, "one more thing");
  await Bun.sleep(1_000);
  const stop = runHook("Stop");
  check(stop.decision === "continue" && String(stop.reason).includes("one more thing"), "the Stop hook keeps agy running while a message waits");
} finally {
  bridge.kill("SIGTERM");
  await bridge.exited;
  await cc.close();
  broker.kill("SIGTERM");
  await broker.exited;
  rmSync(root, { recursive: true, force: true });
  console.log(failures === 0 ? "\nall checks passed" : `\n${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}
