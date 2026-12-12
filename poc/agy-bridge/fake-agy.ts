#!/usr/bin/env bun
/**
 * Stand-in for `agy -p ... --output-format json` used by demo.ts: no Google
 * account needed. It reads the prompt file, answers with the same JSON envelope
 * shape as agy headless mode, and exercises the peers_send MCP tool when the
 * message says "relay to <peer>: <text>".
 */
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { readState } from "./state.ts";

const args = process.argv.slice(2);
const at = (flag: string) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const prompt = at("-p") ?? "";
const file = /Read the file (\S+) and/.exec(prompt)?.[1];
const body = file ? readFileSync(file, "utf8") : prompt;
const msg = /<peer-message>\n([\s\S]*?)\n<\/peer-message>/.exec(body)?.[1] ?? "";
const conversation = at("--conversation") ?? `fake-${process.pid}`;
const first = msg.split("\n")[0] ?? "";

let response = `agy (fake) handled: ${first}`;
if (/^ack\b/i.test(first)) response = "NO_REPLY";
const relay = /relay to (\S+): (.*)/.exec(first);
if (relay) {
  const state = readState(process.cwd());
  if (!state) throw new Error("no bridge state");
  const client = new Client({ name: "fake-agy", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${state.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${state.token}` } },
    })
  );
  await client.callTool({ name: "peers_send", arguments: { to_peer_id: relay[1], message: relay[2] } });
  await client.close();
  response = `relayed to ${relay[1]}`;
}

console.log(
  JSON.stringify({ conversation_id: conversation, status: "SUCCESS", response, usage: { turns: 1 }, argv_tty: process.stdout.isTTY === true })
);
