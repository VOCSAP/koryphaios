#!/usr/bin/env bun
/**
 * agy hook command for the bridge's `hooks` driver. Wire it on PreInvocation,
 * PostInvocation and Stop in .agents/hooks.json (see README.md).
 *
 *  PreInvocation / PostInvocation  inject the waiting peer messages (injectSteps).
 *  Stop                            if messages wait, or arrive within
 *                                  KORY_AGY_STOP_WAIT_SEC, keep agy running with
 *                                  them as the reason (decision "continue").
 *
 * Any failure prints {} so the hook never blocks agy.
 */
import { hookInjection } from "./framing.ts";
import type { InboundMessage } from "./peer-link.ts";
import { readState } from "./state.ts";

interface HookInput {
  hookEventName?: string;
  cwd?: string;
  workspacePaths?: string[];
  continuationActive?: boolean;
}

const out = (v: unknown) => {
  process.stdout.write(JSON.stringify(v));
  process.exit(0);
};

async function main() {
  const input = JSON.parse((await Bun.stdin.text()) || "{}") as HookInput;
  const cwd = input.workspacePaths?.[0] ?? input.cwd ?? process.cwd();
  const state = readState(cwd);
  if (!state) out({});
  const event = input.hookEventName;
  const isStop = event === "Stop";
  const waitSec = isStop ? Number(process.env.KORY_AGY_STOP_WAIT_SEC ?? "0") : 0;
  const res = await fetch(`http://127.0.0.1:${state!.port}/hook/${waitSec > 0 ? "wait" : "drain"}`, {
    method: "POST",
    headers: { authorization: `Bearer ${state!.token}`, "content-type": "application/json" },
    body: JSON.stringify({ timeout_sec: waitSec }),
    signal: AbortSignal.timeout((waitSec + 5) * 1000),
  });
  if (!res.ok) throw new Error(`bridge answered ${res.status}`);
  const { messages } = (await res.json()) as { messages: InboundMessage[] };
  if (messages.length === 0) out({});
  const text = hookInjection(messages);
  if (isStop) out({ decision: "continue", reason: text });
  out({ injectSteps: [{ systemMessage: { systemMessage: text } }] });
}

main().catch((e) => {
  process.stderr.write(`[agy-bridge hook] ${e instanceof Error ? e.message : String(e)}\n`);
  out({});
});
