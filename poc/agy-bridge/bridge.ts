#!/usr/bin/env bun
/**
 * kory-agy-bridge: puts one Antigravity (agy) agent on the claude-peers network,
 * next to the Claude Code sessions, under one peer identity.
 *
 *   broker <-> server.ts (unmodified) <-MCP stdio-> bridge <-> agy
 *
 * Delivery to agy, two drivers:
 *   headless  each peer message runs `agy -p` on one resumed conversation, and
 *             agy's final answer goes back to the sender.
 *   hooks     the operator runs agy interactively; agy hooks (hook.ts) pull the
 *             waiting messages and inject them into the session.
 * Both expose the peers_* tools to agy through a loopback Streamable HTTP MCP server.
 */
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { isDeckSender, isOperatorSender } from "../../shared/inbound-framing.ts";
import { AgyHeadless, type PtyMode } from "./agy-headless.ts";
import { headlessPrompt, NO_REPLY, ReplyBudget } from "./framing.ts";
import { Inbox } from "./inbox.ts";
import { startLocalApi } from "./local-api.ts";
import { PeerLink, REPO_ROOT, type InboundMessage } from "./peer-link.ts";
import { loadOrCreateToken, writeState } from "./state.ts";

const { values } = parseArgs({
  options: {
    cwd: { type: "string", default: process.cwd() },
    driver: { type: "string", default: "headless" },
    "agy-bin": { type: "string", default: process.env.KORY_AGY_BIN || "agy" },
    model: { type: "string" },
    pty: { type: "string", default: "auto" },
    "print-timeout": { type: "string", default: "10m" },
    "dangerously-skip-permissions": { type: "boolean", default: false },
    conversation: { type: "string" },
    port: { type: "string", default: "7911" },
    "max-replies": { type: "string", default: "6" },
    "reply-window-sec": { type: "string", default: "600" },
    verbose: { type: "boolean", default: false },
  },
});

const log = (line: string) => console.error(`[agy-bridge] ${line}`);
const fail = (line: string): never => {
  log(line);
  process.exit(2);
};

const cwd = resolve(values.cwd!);
const driver = values.driver;
if (driver !== "headless" && driver !== "hooks") fail(`--driver must be headless or hooks, got ${driver}`);
const pty = values.pty as PtyMode;
if (!["auto", "on", "off"].includes(pty)) fail(`--pty must be auto, on or off, got ${pty}`);
const port = Number(values.port);
const budget = new ReplyBudget(Number(values["max-replies"]), Number(values["reply-window-sec"]) * 1000);

const inbox = new Inbox();
let selfPeerId: string | null = null;
/** Peers agy wrote to itself during the turn in progress. */
let sentThisTurn = new Set<string>();

const link = new PeerLink({
  cwd,
  onMessage: (m) => {
    log(`message from ${m.from_peer_id} (${m.content.length} chars)`);
    inbox.push(m);
  },
  onStderr: (line) => {
    if (values.verbose) log(`server.ts: ${line}`);
  },
});

async function replyTo(m: InboundMessage, text: string): Promise<void> {
  if (isDeckSender(m.from_peer_id) || isOperatorSender(m.from_peer_id)) {
    log(`no auto-reply to ${m.from_peer_id}: reserved sender`);
    return;
  }
  if (!budget.take(m.from_peer_id)) {
    log(`no auto-reply to ${m.from_peer_id}: reply budget spent (ping-pong guard)`);
    return;
  }
  const r = await link.send(m.from_peer_id, text);
  log(r.isError ? `reply to ${m.from_peer_id} failed: ${r.text}` : `replied to ${m.from_peer_id}`);
}

async function headlessLoop(agy: AgyHeadless): Promise<never> {
  const hardTimeoutMs = 60 * 60 * 1000;
  for (;;) {
    await inbox.wait(60_000);
    const m = inbox.shift();
    if (!m) continue;
    sentThisTurn = new Set();
    log(`turn for ${m.from_peer_id}${agy.conversationId ? ` (conversation ${agy.conversationId})` : ""}`);
    let turn;
    try {
      turn = await agy.run(headlessPrompt(m, selfPeerId), hardTimeoutMs);
    } catch (e) {
      log(`agy did not start: ${e instanceof Error ? e.message : String(e)}`);
      await replyTo(m, `[agy-bridge] The Antigravity agent could not start; your message was not handled.`);
      continue;
    }
    if (turn.status !== "SUCCESS" || turn.exitCode !== 0) {
      log(`agy turn ended ${turn.status} (exit ${turn.exitCode})${turn.raw ? `: ${turn.raw.trim().slice(-400)}` : ""}`);
      await replyTo(m, `[agy-bridge] The Antigravity agent did not finish this message (status ${turn.status}).`);
      continue;
    }
    if (!turn.response || turn.response === NO_REPLY) {
      log(`agy chose not to reply to ${m.from_peer_id}`);
      continue;
    }
    if (sentThisTurn.has(m.from_peer_id)) {
      log(`agy already wrote to ${m.from_peer_id} with peers_send: no auto-reply`);
      continue;
    }
    await replyTo(m, turn.response);
  }
}

async function main() {
  await link.start();
  const me = await link.whoami();
  selfPeerId = me.peer_id;
  log(`registered as peer "${me.peer_id}" in group "${me.group_name ?? "?"}"`);

  const token = loadOrCreateToken(cwd);
  const server = startLocalApi({
    port,
    token,
    link,
    inbox,
    onAgySend: (to) => sentThisTurn.add(to),
    log,
  });
  const path = writeState({ port: server.port!, token, cwd, pid: process.pid, peer_id: selfPeerId });
  log(`local API on http://127.0.0.1:${server.port}, state in ${path}`);
  log(
    `agy MCP entry (workspace .agents/mcp_config.json or ~/.gemini/config/mcp_config.json):\n` +
      JSON.stringify(
        { mcpServers: { "kory-peers": { serverUrl: `http://127.0.0.1:${server.port}/mcp`, headers: { Authorization: `Bearer ${token}` } } } },
        null,
        2
      )
  );

  const shutdown = async () => {
    log("shutting down");
    server.stop(true);
    try {
      await link.close();
    } catch (e) {
      log(`closing server.ts failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  if (driver === "hooks") {
    log(
      `hooks driver: messages wait here until agy's hooks take them. Hook command: bun ${resolve(REPO_ROOT, "poc/agy-bridge/hook.ts")}`
    );
    return;
  }
  const agy = new AgyHeadless({
    bin: values["agy-bin"]!,
    cwd,
    model: values.model,
    printTimeout: values["print-timeout"]!,
    pty,
    skipPermissions: values["dangerously-skip-permissions"]!,
    conversationId: values.conversation,
  });
  await headlessLoop(agy);
}

main().catch((e) => fail(`fatal: ${e instanceof Error ? e.stack ?? e.message : String(e)}`));
