#!/usr/bin/env bun
/**
 * Runs an unmodified Claude Code hook command from an agy hook.
 *
 *   bun hook-adapter.ts --event <ClaudeEvent> --cmd-b64 <base64 command> [--matcher-b64 <base64 regex>]
 *
 * sync.ts writes these lines into .agents/hooks.json. On each call the adapter:
 *   1. reads agy's camelCase payload from stdin,
 *   2. rebuilds the snake_case payload a Claude hook expects (tool names and
 *      argument names mapped back to Claude's),
 *   3. runs the Claude command with CLAUDE_PROJECT_DIR set,
 *   4. reads the result the Claude way (exit code 2, or the JSON on stdout) and
 *      answers agy in its own output format.
 *
 * agy's built-in tool argument names are not documented, so the argument
 * mapping below probes a list of likely keys and passes every agy argument
 * through as well.
 *
 * As in Claude Code, a failure of the hook itself (not an exit 2) does not block:
 * the adapter answers the event's neutral output and logs to stderr.
 */
import { AGY_TO_CLAUDE_TOOL } from "./translate.ts";

export interface AgyHookInput {
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  cwd?: string;
  hookEventName?: string;
  lastUserInput?: string;
  toolCall?: { id?: string; name?: string; args?: Record<string, unknown> };
  error?: string;
  invocationNum?: number;
  continuationActive?: boolean;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Runner = (command: string, stdin: string, env: Record<string, string>, cwd: string) => Promise<RunResult>;

/** Canonical Claude argument -> agy argument names to probe, in order. */
const ARG_CANDIDATES: Record<string, string[]> = {
  command: ["command", "CommandLine", "commandLine", "cmd", "code"],
  file_path: ["file_path", "path", "filePath", "AbsolutePath", "absolutePath", "TargetFile", "targetFile", "file"],
  content: ["content", "CodeContent", "codeContent", "text"],
  query: ["query", "Query"],
  prompt: ["prompt", "Prompt", "task"],
};

const CANONICAL_BY_TOOL: Record<string, string[]> = {
  Bash: ["command"],
  Read: ["file_path"],
  Write: ["file_path", "content"],
  Edit: ["file_path"],
  WebSearch: ["query"],
  Task: ["prompt"],
};

export interface MappedCall {
  toolName: string;
  toolInput: Record<string, unknown>;
  /** canonical Claude key -> agy key it was read from, to map overwrites back. */
  keyMap: Record<string, string>;
}

export function mapToolCall(call: NonNullable<AgyHookInput["toolCall"]>): MappedCall {
  const agyName = call.name ?? "";
  const args = call.args ?? {};
  const keyMap: Record<string, string> = {};

  if (agyName === "call_mcp_tool") {
    const server = [args.serverName, args.server_name, args.server].find((v) => typeof v === "string") as string | undefined;
    const tool = [args.toolName, args.tool_name, args.tool, args.name].find((v) => typeof v === "string") as string | undefined;
    const toolName = server && tool ? `mcp__${server}__${tool}` : agyName;
    return { toolName, toolInput: { ...args }, keyMap };
  }

  const toolName = AGY_TO_CLAUDE_TOOL[agyName] ?? agyName;
  const toolInput: Record<string, unknown> = { ...args };
  for (const canonical of CANONICAL_BY_TOOL[toolName] ?? []) {
    if (canonical in args) {
      keyMap[canonical] = canonical;
      continue;
    }
    let found = ARG_CANDIDATES[canonical]!.find((k) => typeof args[k] === "string");
    if (!found && canonical === "command") {
      const strings = Object.keys(args).filter((k) => typeof args[k] === "string");
      if (strings.length === 1) found = strings[0];
    }
    if (found) {
      toolInput[canonical] = args[found];
      keyMap[canonical] = found;
    }
  }
  return { toolName, toolInput, keyMap };
}

export function buildClaudeInput(event: string, input: AgyHookInput, mapped: MappedCall | null): Record<string, unknown> {
  const base: Record<string, unknown> = {
    session_id: input.conversationId ?? "",
    transcript_path: input.transcriptPath ?? "",
    cwd: input.cwd ?? input.workspacePaths?.[0] ?? process.cwd(),
    hook_event_name: event,
    permission_mode: "default",
  };
  switch (event) {
    case "PreToolUse":
      return { ...base, tool_name: mapped?.toolName, tool_input: mapped?.toolInput, tool_use_id: input.toolCall?.id };
    case "PostToolUse":
      // agy does not hand the tool's result to hooks, only an error string.
      return {
        ...base,
        tool_name: mapped?.toolName,
        tool_input: mapped?.toolInput,
        tool_use_id: input.toolCall?.id,
        tool_response: input.error ? { error: input.error } : {},
      };
    case "Stop":
      return { ...base, stop_hook_active: input.continuationActive === true };
    case "UserPromptSubmit":
      return { ...base, prompt: input.lastUserInput ?? "" };
    case "SessionStart":
      return { ...base, source: "startup" };
    default:
      return base;
  }
}

/** The agy output that changes nothing, per Claude event. */
export function neutralOutput(event: string): Record<string, unknown> {
  return event === "PreToolUse" ? { decision: "allow" } : {};
}

/**
 * Claude reads stdout as JSON only when it parses; otherwise it is plain text
 * (context for SessionStart and UserPromptSubmit). Returning null here is that
 * rule, not a swallowed error.
 */
function parseJson(stdout: string): Record<string, any> | null {
  const t = stdout.trim();
  if (!t.startsWith("{")) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

const inject = (text: string) => ({ injectSteps: [{ systemMessage: { systemMessage: text } }] });

export function toAgyOutput(event: string, r: RunResult, keyMap: Record<string, string>, log: (s: string) => void): Record<string, unknown> {
  const json = r.code === 0 ? parseJson(r.stdout) : null;
  const hso = json?.hookSpecificOutput ?? {};
  const stderr = r.stderr.trim();

  if (r.code !== 0 && r.code !== 2) {
    log(`claude hook exited ${r.code} (non-blocking): ${stderr}`);
    return neutralOutput(event);
  }

  switch (event) {
    case "PreToolUse": {
      if (r.code === 2) return { decision: "deny", reason: stderr || "blocked by hook" };
      if (json?.continue === false) return { decision: "deny", reason: json.stopReason ?? "stopped by hook" };
      const legacy = json?.decision === "approve" ? "allow" : json?.decision === "block" ? "deny" : undefined;
      const d: string | undefined = hso.permissionDecision ?? legacy;
      const reason: string | undefined = hso.permissionDecisionReason ?? json?.reason;
      const out: Record<string, unknown> = {
        // Claude's "allow" skips the permission prompt: agy's auto_approve does
        // that while still honouring explicit deny rules. No decision defers.
        decision: d === "allow" ? "auto_approve" : d === "deny" ? "deny" : d === "ask" ? "ask" : "allow",
      };
      if (reason) out.reason = reason;
      if (hso.updatedInput && typeof hso.updatedInput === "object") {
        const overwrite: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(hso.updatedInput as Record<string, unknown>)) overwrite[keyMap[k] ?? k] = v;
        out.overwrite = overwrite;
      }
      return out;
    }
    case "PostToolUse": {
      if (r.code === 2 || json?.decision === "block") log(`PostToolUse feedback dropped (agy ignores it): ${stderr || json?.reason}`);
      return {};
    }
    case "Stop": {
      if (json?.continue === false) return {};
      if (r.code === 2) return { decision: "continue", reason: stderr || "continue" };
      if (json?.decision === "block") return { decision: "continue", reason: json.reason ?? "continue" };
      return {};
    }
    case "UserPromptSubmit": {
      if (r.code === 2 || json?.decision === "block" || json?.continue === false) {
        const why = stderr || json?.reason || json?.stopReason || "prompt blocked by hook";
        return { terminationBehavior: "terminate", ...inject(why) };
      }
      const ctx: string | undefined = hso.additionalContext ?? (json ? undefined : r.stdout.trim() || undefined);
      return ctx ? inject(ctx) : {};
    }
    case "SessionStart": {
      if (r.code === 2) log(`SessionStart hook exited 2: ${stderr}`);
      const ctx: string | undefined = hso.additionalContext ?? (json ? undefined : r.stdout.trim() || undefined);
      return ctx ? inject(ctx) : {};
    }
    default:
      return neutralOutput(event);
  }
}

export async function adapt(
  event: string,
  command: string,
  matcher: string | undefined,
  input: AgyHookInput,
  run: Runner,
  log: (s: string) => void,
): Promise<Record<string, unknown>> {
  // UserPromptSubmit has no agy event: it rides on PreInvocation, which fires
  // before every model call, so only the first call of the turn counts.
  if (event === "UserPromptSubmit" && (input.invocationNum ?? 0) !== 0) return {};

  const mapped = input.toolCall ? mapToolCall(input.toolCall) : null;
  if (matcher && mapped) {
    let re: RegExp;
    try {
      re = new RegExp(`^(?:${matcher})$`);
    } catch {
      log(`invalid matcher regex ${JSON.stringify(matcher)}; hook skipped`);
      return neutralOutput(event);
    }
    if (!re.test(mapped.toolName)) return neutralOutput(event);
  }

  const workspace = input.workspacePaths?.[0] ?? input.cwd ?? process.cwd();
  const claudeInput = buildClaudeInput(event, input, mapped);
  const r = await run(command, JSON.stringify(claudeInput), { CLAUDE_PROJECT_DIR: workspace }, input.cwd ?? workspace);
  return toAgyOutput(event, r, mapped?.keyMap ?? {}, log);
}

export const shellRunner: Runner = async (command, stdin, env, cwd) => {
  const shell = process.platform === "win32" ? ["bash", "-c"] : ["sh", "-c"];
  const proc = Bun.spawn([...shell, command], {
    cwd,
    env: { ...process.env, ...env },
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
};

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

const fromB64 = (s: string | undefined) => (s === undefined ? undefined : Buffer.from(s, "base64").toString("utf8"));

async function main() {
  const argv = process.argv.slice(2);
  const event = flag(argv, "--event");
  const command = fromB64(flag(argv, "--cmd-b64"));
  const matcher = fromB64(flag(argv, "--matcher-b64"));
  const log = (s: string) => process.stderr.write(`[agy-hook-adapter] ${s}\n`);
  if (!event || !command) {
    log("usage: hook-adapter.ts --event <ClaudeEvent> --cmd-b64 <b64> [--matcher-b64 <b64>]");
    process.stdout.write("{}");
    return;
  }
  let input: AgyHookInput;
  try {
    input = JSON.parse((await Bun.stdin.text()) || "{}");
  } catch (e) {
    log(`unreadable agy payload: ${e}`);
    process.stdout.write(JSON.stringify(neutralOutput(event)));
    return;
  }
  try {
    process.stdout.write(JSON.stringify(await adapt(event, command, matcher, input, shellRunner, log)));
  } catch (e) {
    log(`adapter failure: ${e}`);
    process.stdout.write(JSON.stringify(neutralOutput(event)));
  }
}

if (import.meta.main) await main();
