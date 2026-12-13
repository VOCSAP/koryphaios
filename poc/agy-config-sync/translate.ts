/**
 * Pure translation of a Claude Code project config (.claude/settings*.json and
 * .mcp.json) into its Antigravity (agy) equivalent. No I/O here: sync.ts reads
 * the files and writes the results, selftest.ts drives these functions.
 *
 * Every rule or entry that has no faithful agy equivalent is reported as a
 * Finding rather than dropped silently or approximated quietly.
 *
 * agy formats: https://antigravity.google/docs/permissions.md,
 * https://antigravity.google/docs/hooks.md, https://www.antigravity.google/docs/cli/mcp
 */
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export type Severity = "info" | "warn" | "skip";

export interface Finding {
  severity: Severity;
  area: "mcp" | "permissions" | "hooks" | "settings";
  source: string;
  message: string;
}

// ---------------------------------------------------------------- tool names

/**
 * Claude Code built-in tool -> agy built-in tool. agy names from the hooks page
 * (read_file, write_file, edit_file, search_web, run_command, invoke_subagent).
 * Tools absent here (Glob, Grep, LS, NotebookEdit, WebFetch, TodoWrite...) have
 * no documented agy counterpart.
 */
export const CLAUDE_TO_AGY_TOOL: Record<string, string> = {
  Bash: "run_command",
  Read: "read_file",
  Write: "write_file",
  Edit: "edit_file",
  MultiEdit: "edit_file",
  WebSearch: "search_web",
  Task: "invoke_subagent",
  Agent: "invoke_subagent",
};

/** agy tool -> the Claude tool a Claude hook expects to see. */
export const AGY_TO_CLAUDE_TOOL: Record<string, string> = {
  run_command: "Bash",
  read_file: "Read",
  write_file: "Write",
  edit_file: "Edit",
  search_web: "WebSearch",
  invoke_subagent: "Task",
};

// ----------------------------------------------------------------------- MCP

export interface ClaudeMcpServer {
  type?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface AgyMcpServer {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  serverUrl?: string;
  headers?: Record<string, string>;
}

const ENV_REF = /\$\{[A-Za-z_][A-Za-z0-9_]*(:-[^}]*)?\}/;

function hasEnvRef(s: ClaudeMcpServer): boolean {
  const parts = [s.command, s.url, ...(s.args ?? []), ...Object.values(s.env ?? {}), ...Object.values(s.headers ?? {})];
  return parts.some((p) => typeof p === "string" && ENV_REF.test(p));
}

export function translateMcp(
  servers: Record<string, ClaudeMcpServer>,
  disabled: Set<string>,
): { mcpServers: Record<string, AgyMcpServer>; findings: Finding[] } {
  const mcpServers: Record<string, AgyMcpServer> = {};
  const findings: Finding[] = [];
  for (const [name, s] of Object.entries(servers)) {
    const src = `.mcp.json mcpServers.${name}`;
    if (disabled.has(name)) {
      findings.push({ severity: "skip", area: "mcp", source: src, message: "listed in disabledMcpjsonServers, not exported" });
      continue;
    }
    const type = s.type ?? (s.url ? "http" : "stdio");
    if (type === "sse") {
      findings.push({ severity: "skip", area: "mcp", source: src, message: "SSE transport: agy supports stdio and Streamable HTTP only" });
      continue;
    }
    if (type === "http") {
      if (!s.url) {
        findings.push({ severity: "skip", area: "mcp", source: src, message: "http server without url" });
        continue;
      }
      mcpServers[name] = { serverUrl: s.url, ...(s.headers ? { headers: s.headers } : {}) };
    } else if (type === "stdio") {
      if (!s.command) {
        findings.push({ severity: "skip", area: "mcp", source: src, message: "stdio server without command" });
        continue;
      }
      mcpServers[name] = {
        command: s.command,
        ...(s.args?.length ? { args: s.args } : {}),
        ...(s.env && Object.keys(s.env).length ? { env: s.env } : {}),
      };
    } else {
      findings.push({ severity: "skip", area: "mcp", source: src, message: `unknown transport type "${type}"` });
      continue;
    }
    if (hasEnvRef(s)) {
      findings.push({
        severity: "warn",
        area: "mcp",
        source: src,
        message: "uses ${VAR} expansion; copied verbatim, agy support for it is not documented",
      });
    }
  }
  return { mcpServers, findings };
}

// --------------------------------------------------------------- permissions

export interface AgyPermissions {
  allow: string[];
  deny: string[];
  ask: string[];
}

type List = keyof AgyPermissions;

const GLOB_CHARS = /[*?[\]{}]/;

/**
 * Claude path specifier -> agy path target, or null when it cannot be expressed.
 * Claude: `//abs`, `~/x`, `/x` (relative to the project, as written in project
 * settings), `./x` or `x` (relative to cwd), gitignore globs. agy: absolute or
 * workspace-relative path, a directory meaning everything under it, or `*`; no
 * globs.
 */
export function translatePath(spec: string, projectRoot: string): string | null {
  let p = spec.trim();
  if (p === "" || p === "*" || p === "**" || p === "/**" || p === "./**") return "*";
  for (const suffix of ["/**/*", "/**", "/*"]) {
    if (p.endsWith(suffix)) {
      p = p.slice(0, -suffix.length);
      break;
    }
  }
  if (GLOB_CHARS.test(p)) return null;
  if (p.startsWith("//")) return p.slice(1);
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  if (p === "~") return homedir();
  if (p.startsWith("/")) return join(projectRoot, p.slice(1));
  if (p.startsWith("./")) p = p.slice(2);
  return isAbsolute(p) ? p : p || "*";
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Claude Bash specifier -> agy command target. */
export function translateCommand(spec: string): { target: string; note?: string } {
  const s = spec.trim();
  if (s === "" || s === "*") return { target: "command(*)" };
  // Legacy `prefix:*` and the newer `prefix *` both mean "starts with prefix".
  const legacy = s.match(/^(.*?):\*$/);
  if (legacy) return { target: `command(${legacy[1]!.trim()})` };
  const spaced = s.match(/^([^*]*\S) \*$/);
  if (spaced) return { target: `command(${spaced[1]})` };
  if (!s.includes("*")) {
    // Claude matches this exactly; agy's plain form is a prefix match, so an
    // anchored regex keeps the rule from widening.
    return { target: `command(regex:${escapeRegex(s)})` };
  }
  const re = s.split("*").map(escapeRegex).join(".*");
  return { target: `command(regex:${re})`, note: "wildcard rule turned into an agy regex" };
}

export function translateRule(rule: string, projectRoot: string): { target?: string; note?: string; skip?: string } {
  const m = rule.match(/^([A-Za-z_][A-Za-z0-9_-]*)(?:\((.*)\))?$/s);
  if (!m) return { skip: "unparsable rule" };
  const tool = m[1]!;
  const spec = m[2];

  if (tool.startsWith("mcp__")) {
    const parts = tool.slice(5).split("__");
    const server = parts[0];
    const t = parts.slice(1).join("__");
    if (!server) return { skip: "mcp rule without server" };
    return { target: `mcp(${server}/${!t || t === "*" ? "*" : t})` };
  }

  switch (tool) {
    case "Bash":
      return translateCommand(spec ?? "");
    case "Read": {
      const p = translatePath(spec ?? "*", projectRoot);
      return p ? { target: `read_file(${p})` } : { skip: "glob pattern: agy file rules take a path or a directory, not a glob" };
    }
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit": {
      const p = translatePath(spec ?? "*", projectRoot);
      return p ? { target: `write_file(${p})` } : { skip: "glob pattern: agy file rules take a path or a directory, not a glob" };
    }
    case "WebFetch": {
      if (spec === undefined || spec.trim() === "") return { target: "read_url(*)" };
      const d = spec.match(/^domain:(.+)$/);
      return d ? { target: `read_url(${d[1]!.trim()})` } : { skip: "WebFetch specifier is not domain:<host>" };
    }
    default:
      return { skip: `no agy permission action for the Claude tool "${tool}"` };
  }
}

export function translatePermissions(
  perms: Partial<Record<List, string[]>> & Record<string, unknown>,
  projectRoot: string,
  origin: string,
): { permissions: AgyPermissions; findings: Finding[] } {
  const permissions: AgyPermissions = { allow: [], deny: [], ask: [] };
  const findings: Finding[] = [];
  for (const list of ["allow", "deny", "ask"] as const) {
    for (const rule of (perms[list] as string[] | undefined) ?? []) {
      const src = `${origin} permissions.${list} "${rule}"`;
      const r = translateRule(rule, projectRoot);
      if (r.skip || !r.target) {
        // A dropped deny is a security hole, not a convenience gap: say so.
        const severity: Severity = list === "deny" ? "warn" : "skip";
        findings.push({ severity, area: "permissions", source: src, message: `${r.skip}${list === "deny" ? " (this deny is NOT enforced in agy)" : ""}` });
        continue;
      }
      if (!permissions[list].includes(r.target)) permissions[list].push(r.target);
      if (r.note) findings.push({ severity: "info", area: "permissions", source: src, message: `${r.note}: ${r.target}` });
    }
  }
  for (const key of ["defaultMode", "additionalDirectories", "disableBypassPermissionsMode"]) {
    if (key in perms) {
      findings.push({ severity: "skip", area: "permissions", source: `${origin} permissions.${key}`, message: "no documented agy setting" });
    }
  }
  return { permissions, findings };
}

// --------------------------------------------------------------------- hooks

export interface ClaudeHookHandler {
  type?: string;
  command?: string;
  timeout?: number;
}

export interface ClaudeHookGroup {
  matcher?: string;
  hooks?: ClaudeHookHandler[];
}

export interface AgyHookHandler {
  type: "command";
  command: string;
  timeout: number;
}

export type AgyHooksFile = Record<string, Record<string, unknown>>;

/** Claude event -> agy event the adapter runs it under. */
export const EVENT_MAP: Record<string, string> = {
  PreToolUse: "PreToolUse",
  PostToolUse: "PostToolUse",
  SessionStart: "SessionStart",
  Stop: "Stop",
  UserPromptSubmit: "PreInvocation",
};

const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse"]);

/**
 * Claude tool matcher -> agy tool matcher. Only plain names and alternations of
 * mappable names translate; anything else becomes "*" and the adapter applies
 * the original Claude regex itself, so the hook still fires on the same tools.
 */
export function translateMatcher(matcher: string | undefined): { agy: string; exact: boolean } {
  const m = (matcher ?? "").trim();
  if (m === "" || m === "*" || m === ".*") return { agy: "*", exact: true };
  const names = m.split("|").map((x) => x.trim());
  if (names.every((n) => /^[A-Za-z]+$/.test(n) && CLAUDE_TO_AGY_TOOL[n])) {
    const agy = [...new Set(names.map((n) => CLAUDE_TO_AGY_TOOL[n]!))].join("|");
    return { agy, exact: true };
  }
  return { agy: "*", exact: false };
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function adapterCommand(adapterPath: string, claudeEvent: string, matcher: string | undefined, command: string): string {
  const parts = ["bun", shellQuote(adapterPath), "--event", claudeEvent, "--cmd-b64", b64(command)];
  if (matcher !== undefined && matcher !== "") parts.push("--matcher-b64", b64(matcher));
  return parts.join(" ");
}

export function translateHooks(
  hooks: Record<string, ClaudeHookGroup[]>,
  adapterPath: string,
  origin: string,
): { hooks: AgyHooksFile; findings: Finding[] } {
  const out: AgyHooksFile = {};
  const findings: Finding[] = [];
  for (const [event, groups] of Object.entries(hooks)) {
    const agyEvent = EVENT_MAP[event];
    if (!agyEvent) {
      findings.push({ severity: "skip", area: "hooks", source: `${origin} hooks.${event}`, message: "no agy event equivalent" });
      continue;
    }
    groups.forEach((group, gi) => {
      (group.hooks ?? []).forEach((h, hi) => {
        const src = `${origin} hooks.${event}[${gi}].hooks[${hi}]`;
        if ((h.type ?? "command") !== "command" || !h.command) {
          findings.push({ severity: "skip", area: "hooks", source: src, message: `hook type "${h.type}" is not a command; agy runs commands only` });
          return;
        }
        const handler: AgyHookHandler = {
          type: "command",
          command: adapterCommand(adapterPath, event, TOOL_EVENTS.has(event) ? group.matcher : undefined, h.command),
          // Claude's default hook timeout is 60s, agy's is 30s: keep Claude's.
          timeout: h.timeout ?? 60,
        };
        const key = `claude-${event}-${gi}-${hi}`;
        if (TOOL_EVENTS.has(event)) {
          const { agy, exact } = translateMatcher(group.matcher);
          out[key] = { [agyEvent]: [{ matcher: agy, hooks: [handler] }] };
          if (!exact) {
            findings.push({
              severity: "info",
              area: "hooks",
              source: src,
              message: `matcher "${group.matcher}" has no direct agy form; agy fires on every tool and the adapter filters with the original regex`,
            });
          }
        } else {
          out[key] = { [agyEvent]: [handler] };
        }
        if (event === "PostToolUse") {
          findings.push({ severity: "warn", area: "hooks", source: src, message: "agy ignores PostToolUse output: a block or feedback from this hook does not reach the agent" });
        }
        if (event === "UserPromptSubmit") {
          findings.push({ severity: "warn", area: "hooks", source: src, message: "approximated as PreInvocation with invocationNum 0 (first model call of a turn); not verified against a real agy" });
        }
      });
    });
  }
  return { hooks: out, findings };
}
