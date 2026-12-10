import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  isInsideDir,
  isLauncherProgram,
  planTileLaunch,
  resolveWindowsLaunchTarget,
  tileLauncherPathFor,
  windowsCommandLine,
  type LaunchRefusal,
  type LaunchTargetDeps
} from "../desktop/src/main/windows-launch-target.ts";

// The npm cmd-shim pair installed for clodex-claude, copied byte for byte (the .ps1 in LF, the .cmd in CRLF).
const CLODEX_PS1 = [
  "#!/usr/bin/env pwsh",
  "$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent",
  "",
  '$exe=""',
  'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {',
  "  # Fix case when both the Windows and Linux builds of Node",
  "  # are installed in the same directory",
  '  $exe=".exe"',
  "}",
  "$ret=0",
  'if (Test-Path "$basedir/node$exe") {',
  "  # Support pipeline input",
  "  if ($MyInvocation.ExpectingInput) {",
  '    $input | & "$basedir/node$exe"  "$basedir/node_modules/@bman654/clodex/dist/claude-wrapper.js" $args',
  "  } else {",
  '    & "$basedir/node$exe"  "$basedir/node_modules/@bman654/clodex/dist/claude-wrapper.js" $args',
  "  }",
  "  $ret=$LASTEXITCODE",
  "} else {",
  "  # Support pipeline input",
  "  if ($MyInvocation.ExpectingInput) {",
  '    $input | & "node$exe"  "$basedir/node_modules/@bman654/clodex/dist/claude-wrapper.js" $args',
  "  } else {",
  '    & "node$exe"  "$basedir/node_modules/@bman654/clodex/dist/claude-wrapper.js" $args',
  "  }",
  "  $ret=$LASTEXITCODE",
  "}",
  "exit $ret",
  ""
].join("\n");

const CLODEX_CMD = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@bman654\\clodex\\dist\\claude-wrapper.js" %*',
  ""
].join("\r\n");

const PATHEXT = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC;.CPL";
const NODE_DIR = "C:\\Tools\\nodejs";
const WRAPPER = `${NODE_DIR}\\node_modules\\@bman654\\clodex\\dist\\claude-wrapper.js`;

function disk(files: Record<string, string>, path: string[], pathext = PATHEXT): LaunchTargetDeps {
  const byKey = new Map(Object.entries(files).map(([name, text]) => [name.toLowerCase(), text]));
  return {
    path: path.join(";"),
    pathext,
    existsSync: (p) => byKey.has(p.toLowerCase()),
    readText: (p) => {
      const text = byKey.get(p.toLowerCase());
      if (text === undefined) throw new Error(`fixture has no file ${p}`);
      return text;
    }
  };
}

test("an existing absolute .exe is taken as is", () => {
  const deps = disk({ "C:\\Tools\\claude.exe": "" }, []);
  expect(resolveWindowsLaunchTarget("C:\\Tools\\claude.exe", deps)).toEqual({ ok: true, file: "C:\\Tools\\claude.exe", prefixArgs: [] });
  expect(resolveWindowsLaunchTarget("C:\\Tools\\missing.exe", deps)).toEqual({ ok: false, reason: "not-found", path: "C:\\Tools\\missing.exe" });
});

test("PATH directories are walked in order and the first one holding the name wins", () => {
  const deps = disk({ "C:\\First\\claude.exe": "", "C:\\Second\\claude.exe": "" }, ["C:\\First", "C:\\Second"]);
  expect(resolveWindowsLaunchTarget("claude", deps)).toEqual({ ok: true, file: "C:\\First\\claude.exe", prefixArgs: [] });
});

test("an earlier directory's non-exe winner is refused, never skipped for a later .exe", () => {
  const deps = disk({ "C:\\First\\claude.bat": "@echo hi", "C:\\Second\\claude.exe": "" }, ["C:\\First", "C:\\Second"]);
  expect(resolveWindowsLaunchTarget("claude", deps)).toEqual({ ok: false, reason: "unsupported-type", path: "C:\\First\\claude.bat" });
});

test("inside one directory .ps1 comes first, then PATHEXT order, then the bare name", () => {
  const all = { [`${NODE_DIR}\\clodex-claude.ps1`]: CLODEX_PS1, [`${NODE_DIR}\\clodex-claude.cmd`]: CLODEX_CMD, [`${NODE_DIR}\\clodex-claude`]: "#!/bin/sh", [`${NODE_DIR}\\node.exe`]: "" };
  expect(resolveWindowsLaunchTarget("clodex-claude", disk(all, [NODE_DIR]))).toEqual({ ok: true, file: `${NODE_DIR}\\node.exe`, prefixArgs: [WRAPPER] });

  const ps1BeforeExe = disk({ [`${NODE_DIR}\\tool.ps1`]: CLODEX_PS1, [`${NODE_DIR}\\tool.exe`]: "", [`${NODE_DIR}\\node.exe`]: "" }, [NODE_DIR]);
  expect(resolveWindowsLaunchTarget("tool", ps1BeforeExe)).toEqual({ ok: true, file: `${NODE_DIR}\\node.exe`, prefixArgs: [WRAPPER] });

  const comBeforeExe = disk({ "C:\\Tools\\tool.com": "", "C:\\Tools\\tool.exe": "" }, ["C:\\Tools"]);
  expect(resolveWindowsLaunchTarget("tool", comBeforeExe)).toEqual({ ok: false, reason: "unsupported-type", path: "C:\\Tools\\tool.com" });

  const exeBeforeBare = disk({ "C:\\Tools\\tool": "", "C:\\Tools\\tool.exe": "" }, ["C:\\Tools"]);
  expect(resolveWindowsLaunchTarget("tool", exeBeforeBare)).toEqual({ ok: true, file: "C:\\Tools\\tool.exe", prefixArgs: [] });

  const bareOnly = disk({ "C:\\Tools\\tool": "" }, ["C:\\Tools"]);
  expect(resolveWindowsLaunchTarget("tool", bareOnly)).toEqual({ ok: false, reason: "unsupported-type", path: "C:\\Tools\\tool" });
});

test("the clodex-claude .ps1 and .cmd shims resolve to their sibling node.exe and the wrapper script", () => {
  for (const [shim, text] of [["clodex-claude.ps1", CLODEX_PS1], ["clodex-claude.cmd", CLODEX_CMD]] as const) {
    const deps = disk({ [`${NODE_DIR}\\${shim}`]: text, [`${NODE_DIR}\\node.exe`]: "" }, [NODE_DIR]);
    expect(resolveWindowsLaunchTarget("clodex-claude", deps), shim).toEqual({ ok: true, file: `${NODE_DIR}\\node.exe`, prefixArgs: [WRAPPER] });
    expect(resolveWindowsLaunchTarget(`${NODE_DIR}\\${shim}`, deps), `absolute ${shim}`).toEqual({ ok: true, file: `${NODE_DIR}\\node.exe`, prefixArgs: [WRAPPER] });
  }
});

test("the shim's sibling node.exe wins over a node.exe earlier on PATH", () => {
  const deps = disk(
    { "C:\\Other\\node.exe": "", [`${NODE_DIR}\\clodex-claude.ps1`]: CLODEX_PS1, [`${NODE_DIR}\\node.exe`]: "" },
    ["C:\\Other", NODE_DIR]
  );
  expect(resolveWindowsLaunchTarget("clodex-claude", deps)).toEqual({ ok: true, file: `${NODE_DIR}\\node.exe`, prefixArgs: [WRAPPER] });
});

test("a shim without a sibling node.exe takes node.exe from PATH, and is refused when PATH has none", () => {
  const withNode = disk({ "C:\\Shims\\clodex-claude.cmd": CLODEX_CMD, "C:\\Node\\node.exe": "" }, ["C:\\Shims", "C:\\Node"]);
  expect(resolveWindowsLaunchTarget("clodex-claude", withNode)).toEqual({
    ok: true,
    file: "C:\\Node\\node.exe",
    prefixArgs: ["C:\\Shims\\node_modules\\@bman654\\clodex\\dist\\claude-wrapper.js"]
  });

  const withoutNode = disk({ "C:\\Shims\\clodex-claude.cmd": CLODEX_CMD }, ["C:\\Shims"]);
  expect(resolveWindowsLaunchTarget("clodex-claude", withoutNode)).toEqual({ ok: false, reason: "node-not-found", path: "C:\\Shims\\clodex-claude.cmd" });
});

test("a .cmd, .bat or .ps1 that is not an npm cmd-shim is refused", () => {
  const cases: Array<[string, string, LaunchRefusal]> = [
    ["tool.cmd", "@echo off\r\nC:\\Tools\\real.exe %*\r\n", "unknown-shim"],
    ["tool.ps1", "& C:\\Tools\\real.exe $args\n", "unknown-shim"],
    ["tool.bat", "@echo off\r\n", "unsupported-type"],
    ["tool.cmd", CLODEX_CMD.replace("claude-wrapper.js", "%X%.js"), "unknown-shim"],
    ["tool.ps1", CLODEX_PS1.replaceAll("claude-wrapper.js", "$x.js"), "unknown-shim"]
  ];
  for (const [file, text, reason] of cases) {
    const deps = disk({ [`C:\\Tools\\${file}`]: text, "C:\\Tools\\node.exe": "" }, ["C:\\Tools"]);
    expect(resolveWindowsLaunchTarget("tool", deps), file).toEqual({ ok: false, reason, path: `C:\\Tools\\${file}` });
  }
});

const PS1_SCRIPT = "node_modules/@bman654/clodex/dist/claude-wrapper.js";
const CMD_SCRIPT = "node_modules\\@bman654\\clodex\\dist\\claude-wrapper.js";

test("a shim whose script leaves the shim directory is refused", () => {
  const cases: Array<[string, string]> = [
    ["clodex-claude.ps1", CLODEX_PS1.replaceAll(PS1_SCRIPT, "../outside/payload.js")],
    ["clodex-claude.cmd", CLODEX_CMD.replace(CMD_SCRIPT, "..\\outside\\payload.js")],
    ["clodex-claude.ps1", CLODEX_PS1.replaceAll(PS1_SCRIPT, "node_modules/../../outside/payload.js")],
    ["clodex-claude.ps1", CLODEX_PS1.replaceAll(PS1_SCRIPT, "C:/outside/payload.js")],
    ["clodex-claude.ps1", CLODEX_PS1.replaceAll(PS1_SCRIPT, "/server/share/payload.js")],
    ["clodex-claude.cmd", CLODEX_CMD.replace(CMD_SCRIPT, "\\server\\share\\payload.js")],
    ["clodex-claude.cmd", CLODEX_CMD.replace(CMD_SCRIPT, "sub\\..\\claude-wrapper.js")]
  ];
  for (const [shim, text] of cases) {
    const deps = disk({ [`${NODE_DIR}\\${shim}`]: text, [`${NODE_DIR}\\node.exe`]: "" }, [NODE_DIR]);
    expect(resolveWindowsLaunchTarget("clodex-claude", deps), text.split(/\r?\n/).find((l) => l.includes("payload") || l.includes("sub\\"))).toEqual({
      ok: false,
      reason: "shim-script-outside",
      path: `${NODE_DIR}\\${shim}`
    });
  }
});

test("a path is inside a directory only past a separator, compared without case", () => {
  expect(isInsideDir(NODE_DIR, `${NODE_DIR}\\node_modules\\x.js`)).toBe(true);
  expect(isInsideDir(`${NODE_DIR}\\`, `${NODE_DIR}\\x.js`)).toBe(true);
  expect(isInsideDir(NODE_DIR, "c:\\TOOLS\\NODEJS\\x.js")).toBe(true);
  expect(isInsideDir(NODE_DIR, `${NODE_DIR}2\\x.js`), "a sibling sharing the name prefix").toBe(false);
  expect(isInsideDir(NODE_DIR, NODE_DIR), "the directory itself").toBe(false);
  expect(isInsideDir(NODE_DIR, `${NODE_DIR}\\..\\x.js`)).toBe(false);
});

test("a relative program path is refused, whatever PATH holds", () => {
  const deps = disk({ "C:\\Tools\\claude.exe": "", "C:\\Tools\\bin\\claude.exe": "" }, ["C:\\Tools"]);
  for (const name of [".\\claude", "./claude", "bin\\claude", "C:claude", "\\claude"]) {
    expect(resolveWindowsLaunchTarget(name, deps), name).toEqual({ ok: false, reason: "relative-path", path: name });
  }
});

test("a relative PATH entry before the program is refused, and empty or quoted entries are read like the shell", () => {
  expect(resolveWindowsLaunchTarget("claude", disk({ "C:\\Tools\\claude.exe": "" }, [".", "C:\\Tools"]))).toEqual({
    ok: false,
    reason: "relative-path-entry",
    path: "."
  });
  expect(resolveWindowsLaunchTarget("claude", disk({ "C:\\Tools\\claude.exe": "" }, ["", '"C:\\Tools"', ""]))).toEqual({
    ok: true,
    file: "C:\\Tools\\claude.exe",
    prefixArgs: []
  });
});

test("a name that already carries an extension matches that file only", () => {
  const deps = disk({ "C:\\Tools\\claude.exe": "", "C:\\Tools\\claude.exe.ps1": "" }, ["C:\\Tools"]);
  expect(resolveWindowsLaunchTarget("claude.exe", deps)).toEqual({ ok: true, file: "C:\\Tools\\claude.exe", prefixArgs: [] });
});

test("an empty or absent program is refused", () => {
  expect(resolveWindowsLaunchTarget("  ", disk({}, ["C:\\Tools"]))).toEqual({ ok: false, reason: "empty-name" });
  expect(resolveWindowsLaunchTarget("claude", disk({}, ["C:\\Tools"]))).toEqual({ ok: false, reason: "not-found" });
});

test("the command line quotes arguments exactly as the tile launcher does", () => {
  expect(windowsCommandLine([])).toBe("");
  expect(windowsCommandLine(["--a", "b c", ""])).toBe('--a "b c" ""');
  expect(windowsCommandLine(["a\\b", "a b\\", 'say "hi"\\', 'a\\"b'])).toBe('a\\b "a b\\\\" "say \\"hi\\"\\\\" "a\\\\\\"b"');
  expect(windowsCommandLine(["tab\there", "new\nline", "v\vtab", "trail\\\\", "accent é \u{1F600}"])).toBe(
    '"tab\there" "new\nline" "v\vtab" trail\\\\ "accent é \u{1F600}"'
  );
});

const ROUND_TRIP_ARGS = [
  "--session-id",
  "plain",
  "two words",
  "",
  'a "quoted" word',
  '"',
  "trailing backslash\\",
  "spaced trailing backslash \\",
  "two\\\\",
  'backslash then quote\\"',
  'mid\\"quote',
  "tab\there",
  "new\nline",
  "--settings",
  '{"statusLine":{"command":"C:\\\\x y\\\\s.cmd"}}',
  "accent é and \u{1F600}"
];

test.skipIf(process.platform !== "win32")("a Windows child reads the command line back as the exact arguments (Windows only)", () => {
  const dir = mkdtempSync(join(tmpdir(), "kory-cmdline-"));
  try {
    const script = join(dir, "argv.js");
    writeFileSync(script, "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
    const child = spawnSync(process.execPath, [windowsCommandLine([script, ...ROUND_TRIP_ARGS])], {
      argv0: `"${process.execPath}"`,
      windowsVerbatimArguments: true,
      encoding: "utf8"
    });
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual(ROUND_TRIP_ARGS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only claude and clodex-claude are launcher programs, whatever their case, folder or shim extension", () => {
  for (const program of ["claude", "CLAUDE.EXE", "  CLAUDE.EXE  ", "clodex-claude.cmd", "C:\\Tools\\clodex-claude.ps1", "C:/x/Claude.exe"]) {
    expect({ program, launcher: isLauncherProgram(program) }).toEqual({ program, launcher: true });
  }
  for (const program of ["npx", "wsl", "claude-code", "claude.bat", "claude.exe.bak", "myclaude", ""]) {
    expect({ program, launcher: isLauncherProgram(program) }).toEqual({ program, launcher: false });
  }
});

test("the command line refuses an argument holding a NUL character", () => {
  expect(() => windowsCommandLine(["--settings", `a${String.fromCharCode(0)}b`])).toThrow("NUL");
});

const ARGV_COMMAND = { kind: "argv" as const, program: "claude", args: ["--session-id", "s", "--settings", "f.json"] };
const ELIGIBLE = {
  platform: "win32" as NodeJS.Platform,
  sandboxed: false,
  wrapped: false,
  shellOwnsBase: false,
  command: ARGV_COMMAND as Parameters<typeof planTileLaunch>[0]["command"],
  deckPid: 4242,
  launcher: (): string | null => "C:\\Kory\\kory-tile-launcher.exe"
};

test("a Windows claude argv launch outside the sandbox and the operator's shell goes through the launcher", () => {
  expect(planTileLaunch(ELIGIBLE)).toEqual({
    launcher: "C:\\Kory\\kory-tile-launcher.exe",
    deckPid: 4242,
    program: "claude",
    args: ["--session-id", "s", "--settings", "f.json"]
  });
});

test("every other launch stays on the shell, and only an eligible one asks whether the launcher exists", () => {
  const cases: Array<[string, Partial<typeof ELIGIBLE>]> = [
    ["off Windows", { platform: "linux" }],
    ["sandboxed", { sandboxed: true }],
    ["wrapped by the sandbox", { wrapped: true }],
    ["read by the operator's shell", { shellOwnsBase: true }],
    ["a shell line", { command: { kind: "shell", line: "claude --x" } }],
    ["another program", { command: { ...ARGV_COMMAND, program: "npx" } }]
  ];
  for (const [name, change] of cases) {
    let asked = false;
    const plan = planTileLaunch({ ...ELIGIBLE, ...change, launcher: () => ((asked = true), "C:\\Kory\\kory-tile-launcher.exe") });
    expect({ name, plan, asked }).toEqual({ name, plan: null, asked: false });
  }
  expect(planTileLaunch({ ...ELIGIBLE, launcher: () => null }), "a missing launcher").toBeNull();
});

test("the tile launcher is read from the package resources when packaged and from the build output in development", () => {
  expect(tileLauncherPathFor(true, "C:\\Kory\\resources", "C:\\Kory\\resources\\app.asar")).toBe(
    "C:\\Kory\\resources\\tile-launcher\\kory-tile-launcher.exe"
  );
  expect(tileLauncherPathFor(false, "C:\\electron\\resources", "C:\\src\\desktop")).toBe(
    "C:\\src\\desktop\\tile-launcher-dist\\kory-tile-launcher.exe"
  );
});
