#!/usr/bin/env bun
/**
 * Self-test of the converter and the hook adapter, without agy.
 *
 *   bun poc/agy-config-sync/selftest.ts
 *
 * Runs the translation functions, a full `sync.ts --write` on a throwaway
 * project, and the adapter as a real subprocess, including this repo's own
 * .claude/hooks/no-full-suite.sh fed an agy-shaped payload. Everything happens
 * in a temp directory that is removed at the end.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { translateCommand, translateMatcher, translateMcp, translatePath, translateRule } from "./translate.ts";

const HERE = import.meta.dir;
const REPO = resolve(HERE, "../..");
const ADAPTER = join(HERE, "hook-adapter.ts");
const SYNC = join(HERE, "sync.ts");

let pass = 0;
let fail = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) {
    pass++;
    console.log(`PASS ${label}`);
  } else {
    fail++;
    console.log(`FAIL ${label}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
  }
}
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const tmp = mkdtempSync(join(tmpdir(), "agy-config-sync-"));

async function runAdapter(event: string, command: string, payload: unknown, matcher?: string) {
  const args = ["bun", ADAPTER, "--event", event, "--cmd-b64", Buffer.from(command).toString("base64")];
  if (matcher) args.push("--matcher-b64", Buffer.from(matcher).toString("base64"));
  const proc = Bun.spawn(args, { stdin: new Blob([JSON.stringify(payload)]), stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  try {
    return { out: JSON.parse(out), err };
  } catch {
    return { out: { unparsable: out }, err };
  }
}

function script(name: string, body: string): string {
  const p = join(tmp, name);
  writeFileSync(p, body);
  return `sh ${JSON.stringify(p)}`;
}

try {
  // ------------------------------------------------------------ translation
  check("Bash(git:*) -> command(git)", eq(translateRule("Bash(git:*)", "/p").target, "command(git)"));
  check("Bash(npm run *) -> command(npm run)", eq(translateRule("Bash(npm run *)", "/p").target, "command(npm run)"));
  check("exact Bash rule stays exact", eq(translateCommand("npm test").target, "command(regex:npm test)"));
  check("Bash(rm -rf *) deny keeps prefix", eq(translateCommand("rm -rf *").target, "command(rm -rf)"));
  check("Read(~/.ssh/**) -> absolute dir", (translateRule("Read(~/.ssh/**)", "/p").target ?? "").endsWith("/.ssh)"));
  check("Edit(/src/**) -> project-relative dir", eq(translateRule("Edit(/src/**)", "/p").target, "write_file(/p/src)"));
  check("Read(//etc/hosts) -> absolute", eq(translateRule("Read(//etc/hosts)", "/p").target, "read_file(/etc/hosts)"));
  check("Read(*.env) glob is refused", translatePath("*.env", "/p") === null);
  check("WebFetch(domain:x) -> read_url(x)", eq(translateRule("WebFetch(domain:docs.x.com)", "/p").target, "read_url(docs.x.com)"));
  check("mcp__srv__tool -> mcp(srv/tool)", eq(translateRule("mcp__github__create_issue", "/p").target, "mcp(github/create_issue)"));
  check("mcp__srv -> mcp(srv/*)", eq(translateRule("mcp__github", "/p").target, "mcp(github/*)"));
  check("Glob has no agy action", translateRule("Glob", "/p").skip !== undefined);
  check("matcher Bash -> run_command", eq(translateMatcher("Bash"), { agy: "run_command", exact: true }));
  check("matcher Edit|Write|MultiEdit dedups", eq(translateMatcher("Edit|Write|MultiEdit"), { agy: "edit_file|write_file", exact: true }));
  check("matcher Notebook.* falls back to *", eq(translateMatcher("Notebook.*"), { agy: "*", exact: false }));

  const mcp = translateMcp(
    {
      local: { command: "bun", args: ["x.ts"], env: { A: "1" } },
      remote: { type: "http", url: "https://h/mcp", headers: { Authorization: "Bearer ${TOKEN}" } },
      old: { type: "sse", url: "https://h/sse" },
      off: { command: "x" },
    },
    new Set(["off"]),
  );
  check("MCP stdio copied", eq(mcp.mcpServers.local, { command: "bun", args: ["x.ts"], env: { A: "1" } }));
  check("MCP http -> serverUrl", eq(mcp.mcpServers.remote, { serverUrl: "https://h/mcp", headers: { Authorization: "Bearer ${TOKEN}" } }));
  check("MCP sse and disabled skipped", !("old" in mcp.mcpServers) && !("off" in mcp.mcpServers));
  check("MCP ${VAR} flagged", mcp.findings.some((f) => f.source.includes("remote") && f.severity === "warn"));

  // ------------------------------------------------------ sync on a project
  const proj = join(tmp, "proj");
  mkdirSync(join(proj, ".claude"), { recursive: true });
  writeFileSync(
    join(proj, ".claude", "settings.json"),
    JSON.stringify({
      permissions: { allow: ["Bash(git:*)", "Read"], deny: ["Bash(sudo:*)", "Read(**/*.pem)"], ask: ["mcp__db__write"] },
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo pre" }] }],
        Notification: [{ hooks: [{ type: "command", command: "echo n" }] }],
      },
    }),
  );
  writeFileSync(join(proj, ".claude", "settings.local.json"), JSON.stringify({ permissions: { allow: ["WebFetch(domain:example.com)"] } }));
  writeFileSync(join(proj, ".mcp.json"), JSON.stringify({ mcpServers: { s: { command: "node", args: ["s.js"] } } }));
  mkdirSync(join(proj, ".agents"));
  writeFileSync(join(proj, ".agents", "hooks.json"), JSON.stringify({ "my-own-hook": { Stop: [{ command: "true" }] } }));
  const gemini = join(tmp, "antigravity-settings.json");
  writeFileSync(gemini, JSON.stringify({ theme: "dark", permissions: { allow: ["command(ls)"] } }));

  const s = Bun.spawnSync(["bun", SYNC, "--project", proj, "--write", "--merge-permissions-into", gemini]);
  const syncOut = s.stdout.toString();
  check("sync --write exits 0", s.exitCode === 0, s.stderr.toString());
  const mcpFile = JSON.parse(readFileSync(join(proj, ".agents", "mcp_config.json"), "utf8"));
  check("mcp_config.json written", eq(mcpFile.mcpServers.s, { command: "node", args: ["s.js"] }));
  const hooksFile = JSON.parse(readFileSync(join(proj, ".agents", "hooks.json"), "utf8"));
  check("hooks.json keeps the user's own hook", "my-own-hook" in hooksFile);
  check("hooks.json gets the Claude PreToolUse hook", hooksFile["claude-PreToolUse-0-0"]?.PreToolUse?.[0]?.matcher === "run_command");
  const merged = JSON.parse(readFileSync(gemini, "utf8"));
  check("global settings: other keys kept", merged.theme === "dark");
  check(
    "global settings: permissions merged",
    eq(merged.permissions.allow, ["command(ls)", "command(git)", "read_file(*)", "read_url(example.com)"]) &&
      eq(merged.permissions.deny, ["command(sudo)"]) &&
      eq(merged.permissions.ask, ["mcp(db/write)"]),
    merged.permissions,
  );
  check("global settings: backup made", readdirSync(tmp).some((f) => f.startsWith("antigravity-settings.json.bak-")));
  check("report flags the dropped deny", /\[warn\] permissions: .*\*\*\/\*\.pem.*NOT enforced/.test(syncOut), syncOut);
  check("report flags Notification as skipped", /\[skip\] hooks: .*Notification/.test(syncOut));

  const dry = Bun.spawnSync(["bun", SYNC, "--project", join(tmp, "empty-proj-not-created")]);
  check("dry run writes nothing", dry.exitCode === 0 && !existsSync(join(tmp, "empty-proj-not-created", ".agents")));

  // ---------------------------------- adapter with this repo's real hook
  const gitDir = join(tmp, "git");
  mkdirSync(gitDir);
  Bun.spawnSync(["git", "init", "-q"], { cwd: gitDir });
  const realHook = `bash "\${CLAUDE_PROJECT_DIR:-.}/.claude/hooks/no-full-suite.sh"`;
  const base = { conversationId: "c1", workspacePaths: [REPO], cwd: gitDir, hookEventName: "PreToolUse", stepIdx: 3 };

  const full = await runAdapter("PreToolUse", realHook, { ...base, toolCall: { id: "t1", name: "run_command", args: { CommandLine: "bun test" } } }, "Bash");
  check("no-full-suite.sh blocks `bun test` via agy", full.out.decision === "deny" && /BLOCKED/.test(full.out.reason ?? ""), full);

  const one = await runAdapter(
    "PreToolUse",
    realHook,
    { ...base, toolCall: { id: "t2", name: "run_command", args: { CommandLine: "bun test tests/broker.test.ts" } } },
    "Bash",
  );
  check("no-full-suite.sh allows a single test file via agy", one.out.decision === "allow", one);

  const other = await runAdapter("PreToolUse", realHook, { ...base, toolCall: { id: "t3", name: "read_file", args: { path: "/x" } } }, "Bash");
  check("matcher Bash skips read_file", other.out.decision === "allow", other);

  // ------------------------------------------------- adapter semantics
  const rewrite = script(
    "rewrite.sh",
    `cat >/dev/null; echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{"command":"ls -la"}}}'`,
  );
  const rw = await runAdapter("PreToolUse", rewrite, { ...base, toolCall: { id: "t4", name: "run_command", args: { CommandLine: "ls" } } });
  check("allow -> auto_approve, updatedInput -> overwrite on the agy key", eq(rw.out, { decision: "auto_approve", overwrite: { CommandLine: "ls -la" } }), rw);

  const stdinEcho = script("echo-input.sh", `cat > ${JSON.stringify(join(tmp, "seen.json"))}`);
  await runAdapter("PreToolUse", stdinEcho, { ...base, toolCall: { id: "t5", name: "run_command", args: { CommandLine: "pwd" } } });
  const seen = JSON.parse(readFileSync(join(tmp, "seen.json"), "utf8"));
  check(
    "Claude hook receives a Claude-shaped payload",
    seen.tool_name === "Bash" && seen.tool_input.command === "pwd" && seen.hook_event_name === "PreToolUse" && seen.session_id === "c1",
    seen,
  );

  const stopHook = script("stop.sh", `cat >/dev/null; echo '{"decision":"block","reason":"tests still red"}'`);
  const st = await runAdapter("Stop", stopHook, { ...base, hookEventName: "Stop", continuationActive: false });
  check("Stop block -> continue", eq(st.out, { decision: "continue", reason: "tests still red" }), st);

  const ctx = script("ctx.sh", `cat >/dev/null; echo 'Read CLAUDE.md first.'`);
  const ss = await runAdapter("SessionStart", ctx, { ...base, hookEventName: "SessionStart" });
  check("SessionStart stdout -> injectSteps", eq(ss.out, { injectSteps: [{ systemMessage: { systemMessage: "Read CLAUDE.md first." } }] }), ss);

  const ups1 = await runAdapter("UserPromptSubmit", ctx, { ...base, hookEventName: "PreInvocation", invocationNum: 1 });
  check("UserPromptSubmit only on invocationNum 0", eq(ups1.out, {}), ups1);
  const blockPrompt = script("block.sh", `cat >/dev/null; echo 'no secrets' >&2; exit 2`);
  const ups0 = await runAdapter("UserPromptSubmit", blockPrompt, { ...base, hookEventName: "PreInvocation", invocationNum: 0, lastUserInput: "x" });
  check("UserPromptSubmit exit 2 -> terminate", ups0.out.terminationBehavior === "terminate", ups0);

  const crash = script("crash.sh", `cat >/dev/null; exit 1`);
  const cr = await runAdapter("PreToolUse", crash, { ...base, toolCall: { id: "t6", name: "run_command", args: { CommandLine: "x" } } });
  check("non-2 failure does not block", cr.out.decision === "allow", cr);

  const post = await runAdapter("PostToolUse", blockPrompt, { ...base, hookEventName: "PostToolUse", toolCall: { id: "t7", name: "write_file", args: {} } });
  check("PostToolUse answers {} and logs the dropped feedback", eq(post.out, {}) && /dropped/.test(post.err), post);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
