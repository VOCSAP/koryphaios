#!/usr/bin/env bun
/**
 * Converts a project's Claude Code config into Antigravity (agy) config.
 *
 *   bun poc/agy-config-sync/sync.ts [--project <dir>] [--write] [--no-local]
 *                                   [--adapter <path>] [--merge-permissions-into <file>]
 *
 * Reads   <project>/.claude/settings.json, <project>/.claude/settings.local.json,
 *         <project>/.mcp.json
 * Writes  (only with --write) into <project>/.agents/:
 *           mcp_config.json                  MCP servers (agy reads it)
 *           hooks.json                       Claude hooks, run through hook-adapter.ts (agy reads it)
 *           agy-permissions.generated.json   permissions block (agy does NOT read it)
 *
 * agy reads permissions only from its global ~/.gemini/antigravity-cli/settings.json
 * (https://antigravity.google/docs/permissions.md). This script never writes
 * there on its own: --merge-permissions-into <file> merges the block into the
 * file you name, after a timestamped backup.
 *
 * Without --write it prints what it would write and the report, and touches
 * nothing.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  type AgyHooksFile,
  type AgyPermissions,
  type ClaudeHookGroup,
  type ClaudeMcpServer,
  type Finding,
  translateHooks,
  translateMcp,
  translatePermissions,
} from "./translate.ts";

const HANDLED_SETTINGS = new Set([
  "$schema",
  "permissions",
  "hooks",
  "enabledMcpjsonServers",
  "disabledMcpjsonServers",
  "enableAllProjectMcpServers",
]);

export const HOOK_KEY_PREFIX = "claude-";

interface Options {
  project: string;
  write: boolean;
  local: boolean;
  adapter: string;
  mergeInto?: string;
}

export interface SyncResult {
  mcpConfig: { mcpServers: Record<string, unknown> };
  hooks: AgyHooksFile;
  permissions: AgyPermissions;
  findings: Finding[];
}

function readJson(path: string): any | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`cannot parse ${path}: ${(e as Error).message}`);
  }
}

/** Builds the agy config from the Claude files of `project`. No writes. */
export function buildAgyConfig(project: string, adapter: string, includeLocal = true): SyncResult {
  const findings: Finding[] = [];
  const sources: [string, any][] = [];
  for (const name of includeLocal ? ["settings.json", "settings.local.json"] : ["settings.json"]) {
    const s = readJson(join(project, ".claude", name));
    if (s) sources.push([`.claude/${name}`, s]);
  }

  const permissions: AgyPermissions = { allow: [], deny: [], ask: [] };
  const hooks: AgyHooksFile = {};
  const disabled = new Set<string>();

  for (const [origin, s] of sources) {
    if (s.permissions) {
      const r = translatePermissions(s.permissions, project, origin);
      for (const list of ["allow", "deny", "ask"] as const) {
        for (const t of r.permissions[list]) if (!permissions[list].includes(t)) permissions[list].push(t);
      }
      findings.push(...r.findings);
    }
    if (s.hooks) {
      const r = translateHooks(s.hooks as Record<string, ClaudeHookGroup[]>, adapter, origin);
      // Keys carry event and indexes only, so prefix the origin to keep the
      // hooks of both settings files.
      const tag = origin.includes("local") ? "local-" : "";
      for (const [k, v] of Object.entries(r.hooks)) hooks[k.replace(HOOK_KEY_PREFIX, `${HOOK_KEY_PREFIX}${tag}`)] = v;
      findings.push(...r.findings);
    }
    for (const n of s.disabledMcpjsonServers ?? []) disabled.add(n);
    for (const key of Object.keys(s)) {
      if (!HANDLED_SETTINGS.has(key)) {
        findings.push({ severity: "skip", area: "settings", source: `${origin} ${key}`, message: "not translated (no agy equivalent handled by this converter)" });
      }
    }
  }

  const mcp = readJson(join(project, ".mcp.json"));
  const m = translateMcp((mcp?.mcpServers ?? {}) as Record<string, ClaudeMcpServer>, disabled);
  findings.push(...m.findings);

  return { mcpConfig: { mcpServers: m.mcpServers }, hooks, permissions, findings };
}

/** Existing entries the user added by hand are kept; ours replace ours. */
export function mergeMcpConfig(existing: any, ours: { mcpServers: Record<string, unknown> }) {
  return { ...(existing ?? {}), mcpServers: { ...(existing?.mcpServers ?? {}), ...ours.mcpServers } };
}

export function mergeHooks(existing: AgyHooksFile | undefined, ours: AgyHooksFile): AgyHooksFile {
  const kept = Object.fromEntries(Object.entries(existing ?? {}).filter(([k]) => !k.startsWith(HOOK_KEY_PREFIX)));
  return { ...kept, ...ours };
}

export function mergePermissions(existing: any, ours: AgyPermissions) {
  const base = existing ?? {};
  const perms = { ...(base.permissions ?? {}) };
  for (const list of ["allow", "deny", "ask"] as const) {
    const cur: string[] = Array.isArray(perms[list]) ? perms[list] : [];
    perms[list] = [...cur, ...ours[list].filter((r) => !cur.includes(r))];
  }
  return { ...base, permissions: perms };
}

function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function report(findings: Finding[]): string {
  if (!findings.length) return "Report: everything translated.\n";
  const order = { warn: 0, skip: 1, info: 2 } as const;
  const lines = [...findings]
    .sort((a, b) => order[a.severity] - order[b.severity])
    .map((f) => `  [${f.severity}] ${f.area}: ${f.source}: ${f.message}`);
  return `Report (${findings.length}):\n${lines.join("\n")}\n`;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    project: process.cwd(),
    write: false,
    local: true,
    adapter: resolve(import.meta.dir, "hook-adapter.ts"),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--project") opts.project = resolve(next());
    else if (a === "--write") opts.write = true;
    else if (a === "--no-local") opts.local = false;
    else if (a === "--adapter") opts.adapter = resolve(next());
    else if (a === "--merge-permissions-into") opts.mergeInto = resolve(next());
    else throw new Error(`unknown argument ${a}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const res = buildAgyConfig(opts.project, opts.adapter, opts.local);
  const agents = join(opts.project, ".agents");
  const targets = {
    mcp: join(agents, "mcp_config.json"),
    hooks: join(agents, "hooks.json"),
    perms: join(agents, "agy-permissions.generated.json"),
  };

  const mcpOut = mergeMcpConfig(readJson(targets.mcp), res.mcpConfig);
  const hooksOut = mergeHooks(readJson(targets.hooks), res.hooks);
  const permsOut = { permissions: res.permissions };

  if (!opts.write) {
    process.stdout.write(`Dry run (nothing written). Pass --write to create these files.\n\n`);
    process.stdout.write(`--- ${targets.mcp}\n${JSON.stringify(mcpOut, null, 2)}\n\n`);
    process.stdout.write(`--- ${targets.hooks}\n${JSON.stringify(hooksOut, null, 2)}\n\n`);
    process.stdout.write(`--- ${targets.perms}\n${JSON.stringify(permsOut, null, 2)}\n\n`);
  } else {
    writeJson(targets.mcp, mcpOut);
    writeJson(targets.hooks, hooksOut);
    writeJson(targets.perms, permsOut);
    process.stdout.write(`Wrote ${targets.mcp}\nWrote ${targets.hooks}\nWrote ${targets.perms}\n\n`);
  }

  if (opts.mergeInto) {
    if (!opts.write) {
      process.stdout.write(`--merge-permissions-into ignored in a dry run.\n\n`);
    } else {
      const existing = readJson(opts.mergeInto);
      if (existsSync(opts.mergeInto)) {
        const backup = `${opts.mergeInto}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
        copyFileSync(opts.mergeInto, backup);
        process.stdout.write(`Backed up ${opts.mergeInto} to ${backup}\n`);
      }
      writeJson(opts.mergeInto, mergePermissions(existing, res.permissions));
      process.stdout.write(`Merged permissions into ${opts.mergeInto}\n\n`);
    }
  } else {
    process.stdout.write(
      `agy reads permissions only from ~/.gemini/antigravity-cli/settings.json.\n` +
        `Merge the block yourself, or rerun with --write --merge-permissions-into <that file>.\n\n`,
    );
  }

  process.stdout.write(report(res.findings));
}

if (import.meta.main) {
  try {
    await main();
  } catch (e) {
    process.stderr.write(`agy-config-sync: ${(e as Error).message}\n`);
    process.exit(1);
  }
}
