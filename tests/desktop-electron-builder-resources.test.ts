import { test, expect, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AVATAR_TRAY_ICON_DIRNAME, avatarTrayIconFiles } from "../desktop/src/main/avatar-tray-icon.ts";
import { MODS_DIRNAME } from "../desktop/src/main/session-command.ts";
import { ENGINE_PATHS } from "../shared/mods-fingerprint.ts";

const DESKTOP_DIR = join(import.meta.dir, "..", "desktop");
const YML_PATH = join(DESKTOP_DIR, "electron-builder.yml");
const PACKAGE_PATH = join(DESKTOP_DIR, "package.json");
const DESK_BACKCHANNEL_HOOK_BUILD = "bun build hooks/desk-backchannel-hook.ts --target=node --outfile=deck-plugin/hooks/desk-backchannel-hook.mjs";
const PACKAGED_DESK_BACKCHANNEL_HOOK = "deck-plugin/hooks/desk-backchannel-hook.mjs";

// Targets whose content is a closed set the app loads by name: a partial copy
// is as broken as an empty one, so presence of "some file" is not enough.
const EXACT_FILES: Record<string, string[]> = {
  [AVATAR_TRAY_ICON_DIRNAME]: avatarTrayIconFiles()
};

interface ResourceCheck {
  missing: string[];
  empty: string[];
  absent: string[];
  unexpected: string[];
}

const CLEAN: ResourceCheck = { missing: [], empty: [], absent: [], unexpected: [] };

// Hand-rolled on purpose: no YAML parser is a declared dependency of desktop/.
function parseExtraResourcesTargets(yamlText: string): string[] {
  const lines = yamlText.split(/\r?\n/);
  const startIdx = lines.findIndex((l) => /^extraResources:\s*$/.test(l));
  if (startIdx === -1) return [];
  const targets: string[] = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\S/.test(line)) break;
    const m = line.match(/^\s*-?\s*to:\s*(.+?)\s*$/);
    if (m) targets.push(m[1].replace(/^["']|["']$/g, ""));
  }
  return targets;
}

function checkDir(dir: string, label: string, target: string, result: ResourceCheck): void {
  if (!existsSync(dir)) {
    result.missing.push(label);
    return;
  }
  const present = readdirSync(dir);
  if (present.length === 0) {
    result.empty.push(label);
    return;
  }
  const expected = EXACT_FILES[target];
  if (expected === undefined) return;
  for (const file of expected) if (!present.includes(file)) result.absent.push(`${label}/${file}`);
  for (const file of present) if (!expected.includes(file)) result.unexpected.push(`${label}/${file}`);
}

function checkPackagedResources(resourcesDir: string, targets: string[]): ResourceCheck {
  const result: ResourceCheck = { missing: [], empty: [], absent: [], unexpected: [] };
  for (const target of targets) checkDir(join(resourcesDir, target), target, target, result);
  if (targets.includes("deck-plugin") && !existsSync(join(resourcesDir, PACKAGED_DESK_BACKCHANNEL_HOOK))) {
    result.absent.push(PACKAGED_DESK_BACKCHANNEL_HOOK);
  }
  return result;
}

interface ExtraResourceEntry {
  from: string;
  to: string;
}

function parseExtraResourcesEntries(yamlText: string): ExtraResourceEntry[] {
  const lines = yamlText.split(/\r?\n/);
  const startIdx = lines.findIndex((l) => /^extraResources:\s*$/.test(l));
  if (startIdx === -1) return [];
  const entries: ExtraResourceEntry[] = [];
  let current: Partial<ExtraResourceEntry> = {};
  const flush = () => {
    if (current.from && current.to) entries.push({ from: current.from, to: current.to });
    current = {};
  };
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\S/.test(line)) break;
    // A list item may open with `to:` as legally as with `from:`.
    if (/^\s*-\s/.test(line)) flush();
    const fromM = line.match(/^\s*-?\s*from:\s*(.+?)\s*$/);
    if (fromM) current.from = fromM[1].replace(/^["']|["']$/g, "");
    const toM = line.match(/^\s*-?\s*to:\s*(.+?)\s*$/);
    if (toM) current.to = toM[1].replace(/^["']|["']$/g, "");
  }
  flush();
  return entries;
}

function winSection(yamlText: string): string {
  const lines = yamlText.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => /^win:\s*$/.test(line));
  if (startIdx === -1) return "";
  const body: string[] = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\S/.test(line)) break;
    body.push(line.replace(/^ {2}/, ""));
  }
  return body.join("\n");
}

function parseWinExtraResourcesEntries(yamlText: string): ExtraResourceEntry[] {
  return parseExtraResourcesEntries(winSection(yamlText));
}

// A job body: every line between `  <job>:` and the next job or top-level key.
function workflowJob(workflowText: string, job: string): string {
  const lines = workflowText.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => line === `  ${job}:`);
  if (startIdx === -1) return "";
  const body: string[] = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^ {0,2}\S/.test(line)) break;
    body.push(line);
  }
  return body.join("\n");
}

// Steps sit at six spaces of indent and their keys at eight; nested maps (`with:`) are skipped.
function workflowSteps(jobText: string): Record<string, string>[] {
  const steps: Record<string, string>[] = [];
  for (const line of jobText.split("\n")) {
    const item = line.match(/^ {6}- ([\w-]+):\s*(.*)$/);
    const field = line.match(/^ {8}([\w-]+):\s*(.*)$/);
    if (item) steps.push({ [item[1]!]: item[2]! });
    else if (field && steps.length > 0) steps[steps.length - 1]![field[1]!] = field[2]!;
  }
  return steps;
}

function checkSourceEntries(desktopDir: string, entries: ExtraResourceEntry[]): ResourceCheck {
  const result: ResourceCheck = { missing: [], empty: [], absent: [], unexpected: [] };
  for (const entry of entries) checkDir(join(desktopDir, entry.from), entry.from, entry.to, result);
  return result;
}

test("the lead handoff helper is built before the packaged plugin resource is copied", () => {
  const pkg = JSON.parse(readFileSync(PACKAGE_PATH, "utf-8")) as { scripts?: Record<string, string> };
  expect(pkg.scripts?.["build:cli"]).toContain("deck-lead-plugin/bin/kory-session-handoff.mjs");
  expect(pkg.scripts?.build).toContain("npm run build:cli");
  expect(pkg.scripts?.dev).toContain("npm run build:cli");
  expect(parseExtraResourcesEntries(readFileSync(YML_PATH, "utf-8"))).toContainEqual({
    from: "deck-lead-plugin",
    to: "deck-lead-plugin"
  });
  expect(readFileSync(join(DESKTOP_DIR, "deck-lead-plugin", "bin", "kory-session-handoff.sh"), "utf-8")).toContain("kory-session-handoff.mjs");
});

test("the desk backchannel hook is built before deck-plugin is packaged", () => {
  const pkg = JSON.parse(readFileSync(PACKAGE_PATH, "utf-8")) as { scripts?: Record<string, string> };
  expect(pkg.scripts?.["build:hook"]).toContain(DESK_BACKCHANNEL_HOOK_BUILD);
  expect(pkg.scripts?.build).toContain("npm run build:hook");
  for (const packageScript of ["package", "package:win", "package:mac", "package:linux"] as const) {
    const script = pkg.scripts?.[packageScript];
    expect(typeof script).toBe("string");
    const steps = script!.split("&&").map((step) => step.trim());
    const buildIndex = steps.indexOf("npm run build");
    const builderIndex = steps.findIndex((step) => step.startsWith("electron-builder"));
    expect(buildIndex).toBeGreaterThanOrEqual(0);
    expect(builderIndex).toBeGreaterThan(buildIndex);
  }
  for (const packageScript of ["package", "package:win"] as const) {
    const steps = pkg.scripts![packageScript]!.split("&&").map((step) => step.trim());
    expect(steps.indexOf("npm run build:launcher")).toBeGreaterThan(steps.indexOf("npm run build"));
    expect(steps.findIndex((step) => step.startsWith("electron-builder"))).toBeGreaterThan(steps.indexOf("npm run build:launcher"));
  }
});

test("electron-builder.yml declares at least the known extraResources entries", () => {
  const yaml = readFileSync(YML_PATH, "utf-8");
  const targets = parseExtraResourcesTargets(yaml);
  expect(targets).toEqual(
    expect.arrayContaining([
      "locales",
      "docs",
      "deck-plugin",
      "deck-lead-plugin",
      "sandbox",
      AVATAR_TRAY_ICON_DIRNAME,
      MODS_DIRNAME
    ])
  );
  expect(parseWinExtraResourcesEntries(yaml)).toContainEqual({ from: "tile-launcher-dist", to: "tile-launcher" });
});

test("the Windows tile-launcher resource admits only the launcher executable", () => {
  const winYaml = winSection(readFileSync(YML_PATH, "utf-8"));
  expect(parseExtraResourcesFilter(winYaml, "tile-launcher")).toEqual(["kory-tile-launcher.exe"]);
});

test("the Windows release builds and checks the tile launcher between the app build and packaging", () => {
  const release = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "desktop-release.yml"), "utf-8");
  expect(release).toMatch(/^ +os: \[[^\]]*\bwindows-latest\b/m);
  const steps = workflowSteps(workflowJob(release, "release"));
  const at = (name: string) => steps.findIndex((step) => step.name === name);
  const build = at("Build (electron-vite)");
  const launcher = at("Build tile launcher");
  const check = at("Check tile launcher is staged");
  const packaging = at("Package installers + zip");
  expect(build).toBeGreaterThanOrEqual(0);
  expect(launcher).toBeGreaterThan(build);
  expect(check).toBeGreaterThan(launcher);
  expect(packaging).toBe(check + 1);
  expect(steps[launcher]).toMatchObject({ if: "matrix.os == 'windows-latest'", "working-directory": "desktop", run: "npm run build:launcher" });
  expect(steps[check]).toMatchObject({ if: "matrix.os == 'windows-latest'", "working-directory": "desktop", shell: "bash" });
  expect(steps[check]!.run).toStartWith("test -f tile-launcher-dist/kory-tile-launcher.exe || {");
  expect(steps[check]!.run).toContain("exit 1");
  const scratchDir = mkdtempSync(join(tmpdir(), "kory-release-check-"));
  try {
    const runCheck = () =>
      Bun.spawnSync(["bash", "-c", steps[check]?.run ?? ""], { cwd: scratchDir, stdout: "pipe", stderr: "pipe" }).exitCode;
    expect(runCheck(), "the staging check passes without the launcher").not.toBe(0);
    mkdirSync(join(scratchDir, "tile-launcher-dist"));
    writeFileSync(join(scratchDir, "tile-launcher-dist", "kory-tile-launcher.exe"), "launcher");
    expect(runCheck(), "the staging check fails with the launcher staged").toBe(0);
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
});

test("CI runs the tile launcher crate tests on Windows against the locked dependencies", () => {
  const job = workflowJob(readFileSync(join(import.meta.dir, "..", ".github", "workflows", "desktop-build.yml"), "utf-8"), "tile-launcher");
  expect(job).toMatch(/^ {4}runs-on: windows-latest$/m);
  expect(job).toMatch(/^ {4}permissions:\n {6}contents: read$/m);
  expect(job).not.toMatch(/^ {4}if:/m);
  expect(workflowSteps(job)).toContainEqual(
    expect.objectContaining({ "working-directory": "desktop/tile-launcher", run: "cargo test --locked" })
  );
});

// The yml cannot import ENGINE_PATHS, so its exclusion patterns are checked
// against the constant here, in both directions.
function parseExtraResourcesFilter(yamlText: string, to: string): string[] {
  const lines = yamlText.split(/\r?\n/);
  const startIdx = lines.findIndex((l) => /^extraResources:\s*$/.test(l));
  if (startIdx === -1) return [];
  const patterns: string[] = [];
  let inEntry = false;
  let inFilter = false;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\S/.test(line)) break;
    const keyed = line.match(/^\s*-?\s*(from|to):\s*(.+?)\s*$/);
    if (/^\s*-\s+(from|to):/.test(line)) {
      inEntry = false;
      inFilter = false;
    }
    if (keyed?.[1] === "to" && keyed[2].replace(/^["']|["']$/g, "") === to) inEntry = true;
    if (/^\s*filter:\s*$/.test(line)) inFilter = true;
    const item = line.match(/^\s*-\s+(?!from:|to:)(.+?)\s*$/);
    if (inEntry && inFilter && item) patterns.push(item[1].replace(/^["']|["']$/g, ""));
  }
  return patterns;
}

function engineExclusionPatterns(): string[] {
  return ENGINE_PATHS.map((path) => (path.endsWith("/") ? `!*/${path}**` : `!*/${path}`));
}

test("the mods extraResources filter excludes exactly the engine paths and nothing else", () => {
  const yaml = readFileSync(YML_PATH, "utf-8");
  const underMods = (path: string) => path === MODS_DIRNAME || path.startsWith(`${MODS_DIRNAME}/`);
  const modsEntries = parseExtraResourcesEntries(yaml).filter((e) => underMods(e.from) || underMods(e.to));
  expect(modsEntries).toEqual([{ from: MODS_DIRNAME, to: MODS_DIRNAME }]);
  const patterns = parseExtraResourcesFilter(yaml, MODS_DIRNAME);
  expect(patterns.filter((p) => !p.startsWith("!"))).toEqual(["**/*"]);
  expect(patterns.filter((p) => p.startsWith("!")).sort()).toEqual(engineExclusionPatterns().sort());
});

test("parseExtraResourcesFilter reads only the filter of the entry it is asked for", () => {
  const yaml = [
    "extraResources:",
    "  - from: a",
    "    to: a",
    "    filter:",
    '      - "!*/a.txt"',
    "  - from: b",
    "    to: b",
    "    filter:",
    '      - "**/*"',
    '      - "!*/b.txt"',
    "files:",
    "  - out/**/*"
  ].join("\n");
  expect(parseExtraResourcesFilter(yaml, "a")).toEqual(["!*/a.txt"]);
  expect(parseExtraResourcesFilter(yaml, "b")).toEqual(["**/*", "!*/b.txt"]);
  expect(parseExtraResourcesFilter(yaml, "c")).toEqual([]);
});

const PACKAGED_RESOURCES_DIR = join(DESKTOP_DIR, "dist", "win-unpacked", "resources");
const HAS_PACKAGED_TREE = existsSync(PACKAGED_RESOURCES_DIR);

// CI does not package: without a local tree this reports SKIP, never a vacuous pass.
test.skipIf(!HAS_PACKAGED_TREE)(
  "every extraResources target is complete under a packaged win-unpacked/resources (needs desktop/dist/win-unpacked/resources)",
  () => {
    const targets = parseExtraResourcesTargets(readFileSync(YML_PATH, "utf-8"));
    expect(targets.length).toBeGreaterThan(0);
    expect(checkPackagedResources(PACKAGED_RESOURCES_DIR, targets)).toEqual(CLEAN);
  }
);

test("every extraResources source directory is present and complete", () => {
  const entries = parseExtraResourcesEntries(readFileSync(YML_PATH, "utf-8"));
  expect(entries.length, "the parser read no extraResources entry from the yml").toBeGreaterThan(0);
  expect(checkSourceEntries(DESKTOP_DIR, entries)).toEqual(CLEAN);
});

let tmpDir: string | null = null;
afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = null;
});

function scratch(prefix: string): string {
  tmpDir = mkdtempSync(join(tmpdir(), prefix));
  return tmpDir;
}

test("a packaged tree holding only app.asar reports every target missing", () => {
  const resourcesDir = join(scratch("kory-eb-resources-"), "resources");
  mkdirSync(resourcesDir, { recursive: true });
  writeFileSync(join(resourcesDir, "app.asar"), "stub");

  const result = checkPackagedResources(resourcesDir, ["locales", "docs", "deck-plugin", "sandbox"]);
  expect(result.missing.sort()).toEqual(["deck-plugin", "docs", "locales", "sandbox"]);
  expect(result.empty).toEqual([]);
});

test("a packaged target dir that exists but is empty is reported empty", () => {
  const resourcesDir = join(scratch("kory-eb-resources-"), "resources");
  mkdirSync(join(resourcesDir, "locales"), { recursive: true });
  mkdirSync(join(resourcesDir, "docs"), { recursive: true });
  writeFileSync(join(resourcesDir, "docs", "index.md"), "stub");

  const result = checkPackagedResources(resourcesDir, ["locales", "docs"]);
  expect(result.missing).toEqual([]);
  expect(result.empty).toEqual(["locales"]);
});

test("a packaged deck-plugin without the desk backchannel hook is reported absent", () => {
  const resourcesDir = join(scratch("kory-eb-resources-"), "resources");
  mkdirSync(join(resourcesDir, "deck-plugin", "hooks"), { recursive: true });
  writeFileSync(join(resourcesDir, "deck-plugin", "hooks", "approval-hook.mjs"), "stub");

  const result = checkPackagedResources(resourcesDir, ["deck-plugin"]);
  expect(result.missing).toEqual([]);
  expect(result.empty).toEqual([]);
  expect(result.absent).toEqual([PACKAGED_DESK_BACKCHANNEL_HOOK]);
});

test("a source entry whose from: points nowhere is reported missing", () => {
  const dir = scratch("kory-eb-source-");
  mkdirSync(join(dir, "locales"), { recursive: true });
  writeFileSync(join(dir, "locales", "fr.json"), "{}");

  const result = checkSourceEntries(dir, [
    { from: "locales", to: "locales" },
    { from: "resources/sandbox", to: "sandbox" }
  ]);
  expect(result.missing).toEqual(["resources/sandbox"]);
  expect(result.empty).toEqual([]);
});

test("a source entry whose from: dir is empty is reported empty", () => {
  const dir = scratch("kory-eb-source-");
  mkdirSync(join(dir, "deck-plugin"), { recursive: true });

  const result = checkSourceEntries(dir, [{ from: "deck-plugin", to: "deck-plugin" }]);
  expect(result.missing).toEqual([]);
  expect(result.empty).toEqual(["deck-plugin"]);
});

test("an avatar-tray dir short of one icon, or carrying a stale one, is reported file by file", () => {
  const expected = avatarTrayIconFiles();
  expect(expected.length).toBeGreaterThan(1);
  const [dropped, ...kept] = expected;
  const dir = scratch("kory-eb-avatar-");
  const from = join("resources", AVATAR_TRAY_ICON_DIRNAME);
  mkdirSync(join(dir, from), { recursive: true });
  for (const file of [...kept, "avatar.png"]) writeFileSync(join(dir, from, file), "png");

  const source = checkSourceEntries(dir, [{ from, to: AVATAR_TRAY_ICON_DIRNAME }]);
  expect(source.absent).toEqual([`${from}/${dropped}`]);
  expect(source.unexpected).toEqual([`${from}/avatar.png`]);

  const packaged = checkPackagedResources(join(dir, "resources"), [AVATAR_TRAY_ICON_DIRNAME]);
  expect(packaged.absent).toEqual([`${AVATAR_TRAY_ICON_DIRNAME}/${dropped}`]);
  expect(packaged.unexpected).toEqual([`${AVATAR_TRAY_ICON_DIRNAME}/avatar.png`]);
});

test("parseExtraResourcesEntries keeps both entries when one opens with to: and the next with from:", () => {
  const yaml = [
    "extraResources:",
    "  - to: locales",
    "    from: locales",
    "  - from: docs",
    "    to: docs",
    "files:",
    "  - out/**/*"
  ].join("\n");
  expect(parseExtraResourcesEntries(yaml)).toEqual([
    { from: "locales", to: "locales" },
    { from: "docs", to: "docs" }
  ]);
});

test("parseExtraResourcesEntries returns an empty list for a yml with no extraResources block", () => {
  expect(parseExtraResourcesEntries("appId: com.example.app\nfiles:\n  - out/**/*\n")).toEqual([]);
});
