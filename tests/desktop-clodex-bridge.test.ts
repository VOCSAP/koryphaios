// clodex bridge probe (desktop/src/main/clodex-bridge) — model-list parsing
// against the --model allow-list, patch-freshness comparison, and the four
// probe steps with fully injected IO. No test here spawns a process; only the
// default deps' file read touches the disk.

import { test, expect } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CLODEX_MODEL_ID_RE,
  MAX_CLODEX_MODELS,
  clodexHome,
  clodexManifestPath,
  createClodexStaleCheck,
  createLivenessProbe,
  defaultClodexDeps,
  parseClodexModels,
  patchStateFor,
  probeClodex,
  readPatchedClaude,
  type ClodexDeps
} from "../desktop/src/main/clodex-bridge.ts";
import { sanitizeFlagValue } from "../desktop/src/main/session-command.ts";
import { modelValue } from "../desktop/src/shared/models.ts";

const HOME = "/tmp/clodex-home";
const MANIFEST = join(HOME, "patch-state.json");

interface Recorder {
  runs: string[];
  errors: { scope: string; message: string }[];
}

interface DepsOpts {
  installed?: boolean;
  probeThrows?: boolean;
  /** Keyed by `${cmd} ${args.join(' ')}`; absent => exit 127, empty stdout. */
  results?: Record<string, { code: number; stdout: string }>;
  runThrows?: string[];
  manifest?: string | null;
  readThrows?: boolean;
}

function makeDeps(opts: DepsOpts): { deps: ClodexDeps; rec: Recorder } {
  const rec: Recorder = { runs: [], errors: [] };
  const deps: ClodexDeps = {
    probeBin: async () => {
      if (opts.probeThrows) throw new Error("shell exploded");
      return opts.installed ?? true;
    },
    run: async (cmd, args) => {
      const line = [cmd, ...args].join(" ");
      rec.runs.push(line);
      if (opts.runThrows?.includes(line)) throw new Error(`spawn failed: ${line}`);
      return opts.results?.[line] ?? { code: 127, stdout: "" };
    },
    readFile: () => {
      if (opts.readThrows) throw new Error("EACCES");
      return opts.manifest ?? null;
    },
    env: { CLODEX_HOME: HOME } as NodeJS.ProcessEnv,
    onError: (scope, message) => rec.errors.push({ scope, message })
  };
  return { deps, rec };
}

const MODELS_CMD = "clodex models --json";
const CHECK_CMD = "clodex-claude --check";
const VERSION_CMD = "claude --version";

const ONE_MODEL = JSON.stringify([
  { id: "clodex:openai-oauth:gpt-5.6-sol", alias: "sol", displayName: "GPT-5.6 Sol" }
]);

test("parseClodexModels: alias prefixes the label, displayName/modelId/id fall back in order", () => {
  const raw = JSON.stringify([
    { id: "clodex:openai-oauth:gpt-5.6-sol", alias: "sol", displayName: "GPT-5.6 Sol" },
    { id: "clodex:openai-oauth:gpt-5.1", displayName: "GPT-5.1" },
    { id: "clodex:openai-oauth:bare" },
    { id: "clodex:openai-oauth:aliased", alias: "mini", modelId: "gpt-5-mini" }
  ]);
  expect(parseClodexModels(raw)).toEqual([
    { id: "clodex:openai-oauth:gpt-5.6-sol", label: "sol · GPT-5.6 Sol", alias: "sol" },
    { id: "clodex:openai-oauth:gpt-5.1", label: "GPT-5.1" },
    { id: "clodex:openai-oauth:bare", label: "clodex:openai-oauth:bare" },
    { id: "clodex:openai-oauth:aliased", label: "mini · gpt-5-mini", alias: "mini" }
  ]);
});

test("an alias --model would reject is not offered as the value, the id stays", () => {
  const raw = JSON.stringify([{ id: "clodex:ok:one", alias: "semi;rm -rf /" }]);
  expect(parseClodexModels(raw).map(modelValue)).toEqual(["clodex:ok:one"]);
});

test("an alias two models share stays with the first one, so both remain selectable", () => {
  const raw = JSON.stringify([
    { id: "clodex:ok:one", alias: "sol" },
    { id: "clodex:ok:two", alias: "sol" }
  ]);
  expect(parseClodexModels(raw).map(modelValue)).toEqual(["sol", "clodex:ok:two"]);
});

test("a value opening on punctuation is read as an option by the CLI, so it is neither an id nor an alias", () => {
  const raw = JSON.stringify([
    { id: "--dangerously-skip-permissions" },
    { id: "clodex:ok:one", alias: "-p" },
    { id: "clodex:ok:two", alias: "/model" }
  ]);
  expect(parseClodexModels(raw).map(modelValue)).toEqual(["clodex:ok:one", "clodex:ok:two"]);
});

test("parseClodexModels drops every id --model would reject, plus duplicates and non-objects", () => {
  const raw = JSON.stringify([
    { id: "clodex:ok:one" },
    { id: "clodex:ok:one", displayName: "duplicate" },
    { id: "has space" },
    { id: "quote\"break" },
    { id: "semi;rm -rf /" },
    { id: "$(whoami)" },
    { id: "" },
    { id: 42 },
    { alias: "no id at all" },
    { id: "x".repeat(129) },
    null,
    "junk"
  ]);
  expect(parseClodexModels(raw).map((m) => m.id)).toEqual(["clodex:ok:one"]);
});

test("parseClodexModels caps the section at MAX_CLODEX_MODELS entries", () => {
  const raw = JSON.stringify(
    Array.from({ length: MAX_CLODEX_MODELS + 12 }, (_, i) => ({ id: `clodex:p:m${i}` }))
  );
  const parsed = parseClodexModels(raw);
  expect(parsed.length).toBe(MAX_CLODEX_MODELS);
  expect(parsed[MAX_CLODEX_MODELS - 1].id).toBe(`clodex:p:m${MAX_CLODEX_MODELS - 1}`);
});

test("parseClodexModels throws on a non-JSON payload and on a JSON non-array", () => {
  expect(() => parseClodexModels("clodex: command not found")).toThrow();
  expect(() => parseClodexModels(JSON.stringify({ models: [] }))).toThrow(/array/);
});

test("CLODEX_MODEL_ID_RE agrees with sanitizeFlagValue on values opening on a letter or digit", () => {
  const samples = [
    "clodex:openai-oauth:gpt-5.6-sol",
    "sonnet[1m]",
    "gpt-5.1",
    "a@b/c",
    "has space",
    "quote\"break",
    "semi;rm -rf /",
    "$(whoami)",
    "",
    "x".repeat(128),
    "x".repeat(129)
  ];
  for (const s of samples) {
    expect(CLODEX_MODEL_ID_RE.test(s)).toBe(sanitizeFlagValue(s) !== "");
  }
});

test("patchStateFor: no manifest is 'none', matching versions 'fresh', differing 'stale'", () => {
  expect(patchStateFor(null, "2.0.14 (Claude Code)")).toBe("none");
  expect(patchStateFor(JSON.stringify({ claudeVersion: "2.0.14" }), "2.0.14 (Claude Code)")).toBe(
    "fresh"
  );
  expect(patchStateFor(JSON.stringify({ claudeVersion: "2.0.13" }), "2.0.14 (Claude Code)")).toBe(
    "stale"
  );
});

test("patchStateFor: anything unreadable on either side is 'unknown', never 'fresh'", () => {
  expect(patchStateFor("{ truncated", "2.0.14")).toBe("unknown");
  expect(patchStateFor(JSON.stringify({ other: 1 }), "2.0.14")).toBe("unknown");
  expect(patchStateFor(JSON.stringify({ claudeVersion: 214 }), "2.0.14")).toBe("unknown");
  expect(patchStateFor(JSON.stringify({ claudeVersion: "dev" }), "2.0.14")).toBe("unknown");
  expect(patchStateFor(JSON.stringify({ claudeVersion: "2.0.14" }), null)).toBe("unknown");
  expect(patchStateFor(JSON.stringify({ claudeVersion: "2.0.14" }), "unknown build")).toBe(
    "unknown"
  );
  expect(patchStateFor(JSON.stringify([1, 2]), "2.0.14")).toBe("unknown");
});

test("clodexHome: CLODEX_HOME wins when non-blank, else ~/.clodex", () => {
  expect(clodexHome({ CLODEX_HOME: "/opt/clodex" } as NodeJS.ProcessEnv)).toBe("/opt/clodex");
  expect(clodexHome({ CLODEX_HOME: "   " } as NodeJS.ProcessEnv)).toBe(join(homedir(), ".clodex"));
  expect(clodexHome({} as NodeJS.ProcessEnv)).toBe(join(homedir(), ".clodex"));
  expect(clodexManifestPath({ CLODEX_HOME: "/opt/clodex" } as NodeJS.ProcessEnv)).toBe(
    join("/opt/clodex", "patch-state.json")
  );
});

const STARTED = Date.parse("2026-12-17T07:48:58.334Z");
const RUNTIME = join(HOME, "server-runtime.json");
const CONFIG = join(HOME, "config.json");

const server = (pid: number, startedAt: number, mode = "proxy") => ({
  mode,
  port: 17645,
  pid,
  startedAt: new Date(startedAt).toISOString()
});

function staleWorld() {
  const files = new Map<string, string>();
  const world = {
    mtime: STARTED - 1000 as number | null,
    dead: new Set<number>(),
    errors: [] as string[],
    onRead: (_path: string): void => {},
    servers: (...records: unknown[]) => files.set(RUNTIME, JSON.stringify(records)),
    config: (body: Record<string, unknown>) => files.set(CONFIG, JSON.stringify(body)),
    files,
    check: createClodexStaleCheck({
      readFile: (path): string | null => {
        const body = files.get(path) ?? null;
        world.onRead(path);
        return body;
      },
      mtimeMs: (path): number | null => (path === CONFIG ? world.mtime : null),
      isPidAlive: (pid) => !world.dead.has(pid),
      env: { CLODEX_HOME: HOME } as NodeJS.ProcessEnv,
      onError: (_scope, message) => world.errors.push(message)
    })
  };
  world.servers(server(11, STARTED));
  world.config({ modelAliases: [{ name: "sol", modelId: "gpt-6" }], favoriteModels: [], lastModel: "a" });
  return world;
}

test("clodex stale check: a config written after the proxy started, never seen before, is stale", () => {
  const world = staleWorld();
  expect(world.check()).toBeNull();
  const fresh = staleWorld();
  fresh.mtime = STARTED + 1000;
  expect(fresh.check()).toBe(`11:${STARTED}`);
  const sameInstant = staleWorld();
  sameInstant.mtime = STARTED;
  expect(sameInstant.check(), "written at the start instant, not after it").toBeNull();
});

test("clodex stale check: a write landing while the config is read is seen by that same check", () => {
  const world = staleWorld();
  world.onRead = (path) => {
    if (path !== CONFIG) return;
    world.onRead = () => {};
    world.mtime = STARTED + 1000;
    world.config({ modelAliases: [{ name: "sol", modelId: "gpt-7" }], favoriteModels: [] });
  };
  expect(world.check()).toBe(`11:${STARTED}`);
});

test("clodex stale check: a later rewrite is stale only when a routed field differs from the one this proxy was seen with", () => {
  const world = staleWorld();
  expect(world.check()).toBeNull();
  world.mtime = STARTED + 1000;
  world.config({ modelAliases: [{ name: "sol", modelId: "gpt-6" }], favoriteModels: [], lastModel: "b" });
  expect(world.check(), "lastModel routes nothing").toBeNull();

  for (const [field, value] of [
    ["favoriteModels", [{ modelId: "gpt-7" }]],
    ["modelAliases", [{ name: "sol", modelId: "gpt-7" }]],
    ["modelContextModes", { "openai-oauth:gpt-6": "max" }]
  ] as const) {
    world.config({ modelAliases: [{ name: "sol", modelId: "gpt-6" }], favoriteModels: [], [field]: value });
    expect(world.check(), field).toBe(`11:${STARTED}`);
  }
});

test("clodex stale check: the reference of one proxy does not cover the next one", () => {
  const world = staleWorld();
  expect(world.check()).toBeNull();
  world.servers(server(12, STARTED + 2000));
  world.mtime = STARTED + 3000;
  expect(world.check()).toBe(`12:${STARTED + 2000}`);
});

test("clodex stale check: the server clodex-claude picks decides, live proxy first then newest", () => {
  const world = staleWorld();
  world.mtime = STARTED + 1500;
  world.servers(
    server(21, STARTED + 9000, "endpoint"),
    server(22, STARTED),
    server(23, STARTED + 1000),
    server(24, STARTED + 2000)
  );
  world.dead.add(24);
  expect(world.check()).toBe(`23:${STARTED + 1000}`);
  world.dead.add(23).add(22);
  expect(world.check(), "an endpoint server alone, started after the change").toBeNull();
  world.dead.add(21);
  expect(world.check(), "no live server").toBeNull();
});

test("clodex stale check: nothing to compare is silent, an unreadable file is traced and never thrown", () => {
  const world = staleWorld();
  world.mtime = null;
  expect(world.check()).toBeNull();
  world.files.clear();
  expect(world.check()).toBeNull();
  expect(world.errors).toEqual([]);

  world.files.set(RUNTIME, "{ truncated");
  expect(world.check()).toBeNull();
  expect(world.errors).toEqual(["the clodex server list could not be read"]);
});

test("clodex stale check: a failure that persists is traced once, and again after a success", () => {
  const world = staleWorld();
  const twice = () => [world.check(), world.check()];

  world.files.set(RUNTIME, "{ truncated");
  expect(twice()).toEqual([null, null]);
  expect(world.errors).toEqual(["the clodex server list could not be read"]);
  world.servers(server(11, STARTED));
  world.check();
  world.files.set(RUNTIME, "{ truncated");
  twice();
  expect(world.errors).toHaveLength(2);

  world.servers(server(11, STARTED));
  world.files.set(CONFIG, "{ truncated");
  twice();
  expect(world.errors.slice(2)).toEqual(["the clodex config could not be checked"]);
  world.config({});
  world.check();
  world.files.set(CONFIG, "{ truncated");
  twice();
  expect(world.errors.slice(3)).toEqual(["the clodex config could not be checked"]);
});

test("clodex liveness: dead and foreign-owned pids are answers, an inconclusive probe is traced once per episode", () => {
  const codes = new Map<number, string>();
  const errors: string[] = [];
  const alive = createLivenessProbe(
    (pid) => {
      const code = codes.get(pid);
      if (code) throw Object.assign(new Error(code), { code });
    },
    (_scope, message) => errors.push(message)
  );
  expect(alive(1)).toBe(true);
  codes.set(1, "ESRCH");
  expect(alive(1)).toBe(false);
  codes.set(1, "EPERM");
  expect(alive(1)).toBe(true);
  expect(errors).toEqual([]);

  codes.set(1, "EINVAL");
  expect([alive(1), alive(2), alive(1)], "undecided counts as alive").toEqual([true, true, true]);
  expect(errors, "another pid answering does not re-arm this one").toHaveLength(1);
  codes.delete(1);
  alive(1);
  codes.set(1, "EINVAL");
  alive(1);
  expect(errors).toHaveLength(2);
  codes.set(1, "ESRCH");
  alive(1);
  codes.set(1, "EINVAL");
  alive(1);
  expect(errors, "a pid seen gone starts a new episode").toHaveLength(3);
});

test("probeClodex: an absent wrapper short-circuits — nothing else is spawned", async () => {
  const { deps, rec } = makeDeps({ installed: false });
  const result = await probeClodex(deps);
  expect(result.state).toEqual({ installed: false, serverUp: false, patch: "unknown" });
  expect(result.models).toEqual([]);
  expect(rec.runs).toEqual([]);
  expect(rec.errors).toEqual([]);
});

test("probeClodex: a PATH probe that throws is traced and reported as not installed", async () => {
  const { deps, rec } = makeDeps({ probeThrows: true });
  const result = await probeClodex(deps);
  expect(result.state.installed).toBe(false);
  expect(rec.errors.map((e) => e.scope)).toEqual(["clodex"]);
  expect(rec.errors[0].message).toContain("clodex-claude");
});

test("probeClodex: proxy down still lists models and patch state, section merely unavailable", async () => {
  const { deps, rec } = makeDeps({
    results: {
      [CHECK_CMD]: { code: 1, stdout: "" },
      [MODELS_CMD]: { code: 0, stdout: ONE_MODEL },
      [VERSION_CMD]: { code: 0, stdout: "2.0.14 (Claude Code)" }
    },
    manifest: JSON.stringify({ claudeVersion: "2.0.14" })
  });
  const result = await probeClodex(deps);
  expect(result.state).toEqual({ installed: true, serverUp: false, patch: "fresh" });
  expect(result.models.map((m) => m.id)).toEqual(["clodex:openai-oauth:gpt-5.6-sol"]);
  expect(rec.errors).toEqual([]);
});

test("probeClodex: an unusable model payload is traced and yields [], not a silent empty list", async () => {
  const { deps, rec } = makeDeps({
    results: {
      [CHECK_CMD]: { code: 0, stdout: "" },
      [MODELS_CMD]: { code: 0, stdout: "not json at all" },
      [VERSION_CMD]: { code: 0, stdout: "2.0.14" }
    },
    manifest: JSON.stringify({ claudeVersion: "2.0.14" })
  });
  const result = await probeClodex(deps);
  expect(result.models).toEqual([]);
  expect(result.state).toEqual({ installed: true, serverUp: true, patch: "fresh" });
  expect(rec.errors.length).toBe(1);
  expect(rec.errors[0].scope).toBe("clodex");
  expect(rec.errors[0].message).toContain("models --json");
});

test("probeClodex: a non-zero `clodex models --json` exit is traced with its code", async () => {
  const { deps, rec } = makeDeps({
    results: {
      [CHECK_CMD]: { code: 0, stdout: "" },
      [MODELS_CMD]: { code: 3, stdout: "" }
    }
  });
  const result = await probeClodex(deps);
  expect(result.models).toEqual([]);
  expect(rec.errors.some((e) => e.message.includes("code 3"))).toBe(true);
});

test("probeClodex: a model listing that cannot be spawned is traced, other steps survive", async () => {
  const { deps, rec } = makeDeps({
    results: { [CHECK_CMD]: { code: 0, stdout: "" }, [VERSION_CMD]: { code: 0, stdout: "2.1.338 (Claude Code)" } },
    runThrows: [MODELS_CMD],
    manifest: null
  });
  const result = await probeClodex(deps);
  expect(result.state).toEqual({ installed: true, serverUp: true, patch: "none" });
  expect(result.models).toEqual([]);
  expect(rec.errors.length).toBe(1);
});

const noManifest = (version: string) =>
  makeDeps({
    results: {
      [CHECK_CMD]: { code: 0, stdout: "" },
      [MODELS_CMD]: { code: 0, stdout: ONE_MODEL },
      [VERSION_CMD]: { code: 0, stdout: `${version} (Claude Code)` }
    },
    manifest: null
  });

test("probeClodex: no manifest is 'not-needed' from the release clodex cannot patch", async () => {
  for (const version of ["2.1.339", "2.1.1000", "2.2.0", "3.0.0"]) {
    const { deps, rec } = noManifest(version);
    expect((await probeClodex(deps)).state.patch, version).toBe("not-needed");
    expect(rec.errors).toEqual([]);
  }
});

test("probeClodex: no manifest is 'none' on a release clodex can still patch", async () => {
  for (const version of ["2.1.338", "2.1.99", "2.0.400"]) {
    const { deps, rec } = noManifest(version);
    expect((await probeClodex(deps)).state.patch, version).toBe("none");
    expect(rec.errors).toEqual([]);
  }
});

test("patchStateFor: an outdated manifest is 'not-needed' once the installed claude cannot be patched", () => {
  const manifest = JSON.stringify({ claudeVersion: "2.1.266" });
  expect(patchStateFor(manifest, "2.1.351 (Claude Code)")).toBe("not-needed");
  expect(patchStateFor("{ truncated", "2.1.351")).toBe("not-needed");
  expect(patchStateFor(manifest, "2.1.338")).toBe("stale");
});

test("probeClodex: an unreadable manifest does not matter on a release clodex cannot patch", async () => {
  const { deps, rec } = makeDeps({
    results: {
      [CHECK_CMD]: { code: 0, stdout: "" },
      [MODELS_CMD]: { code: 0, stdout: ONE_MODEL },
      [VERSION_CMD]: { code: 0, stdout: "2.1.339 (Claude Code)" }
    },
    readThrows: true
  });
  expect((await probeClodex(deps)).state.patch).toBe("not-needed");
  expect(rec.errors).toEqual([]);
});

test("probeClodex: an unreadable manifest is traced and leaves the patch state 'unknown'", async () => {
  const { deps, rec } = makeDeps({
    results: {
      [CHECK_CMD]: { code: 0, stdout: "" },
      [MODELS_CMD]: { code: 0, stdout: ONE_MODEL },
      [VERSION_CMD]: { code: 0, stdout: "2.1.338 (Claude Code)" }
    },
    readThrows: true
  });
  const result = await probeClodex(deps);
  expect(result.state.patch).toBe("unknown");
  expect(rec.errors.length).toBe(1);
  expect(rec.errors[0].message).toContain(MANIFEST);
});

test("probeClodex: a stale patch is traced nowhere but reported, an undecidable one is traced", async () => {
  const stale = makeDeps({
    results: {
      [CHECK_CMD]: { code: 0, stdout: "" },
      [MODELS_CMD]: { code: 0, stdout: ONE_MODEL },
      [VERSION_CMD]: { code: 0, stdout: "2.0.15 (Claude Code)" }
    },
    manifest: JSON.stringify({ claudeVersion: "2.0.14" })
  });
  expect((await probeClodex(stale.deps)).state.patch).toBe("stale");
  expect(stale.rec.errors).toEqual([]);

  const undecidable = makeDeps({
    results: {
      [CHECK_CMD]: { code: 0, stdout: "" },
      [MODELS_CMD]: { code: 0, stdout: ONE_MODEL },
      [VERSION_CMD]: { code: 1, stdout: "" }
    },
    manifest: JSON.stringify({ claudeVersion: "2.0.14" })
  });
  expect((await probeClodex(undecidable.deps)).state.patch).toBe("unknown");
  expect(undecidable.rec.errors.length).toBe(2); // non-zero exit + undecidable comparison
});

test("readPatchedClaude reads binaryPath from the manifest under the clodex home", () => {
  const read: string[] = [];
  const patched = readPatchedClaude({
    readFile: (path) => {
      read.push(path);
      return JSON.stringify({ binaryPath: "C:\\Users\\a b\\.local\\bin\\claude.EXE", claudeVersion: "2.1.266" });
    },
    env: { CLODEX_HOME: HOME } as NodeJS.ProcessEnv
  });
  expect(patched).toEqual({ ok: true, path: "C:\\Users\\a b\\.local\\bin\\claude.EXE" });
  expect(read).toEqual([MANIFEST]);
});

test("readPatchedClaude accepts a UNC binaryPath", () => {
  const { deps } = makeDeps({ manifest: JSON.stringify({ binaryPath: "\\\\host\\share\\claude.exe" }) });
  expect(readPatchedClaude(deps)).toEqual({ ok: true, path: "\\\\host\\share\\claude.exe" });
});

test.each([
  ["a .cmd shim", "C:\\Users\\a\\AppData\\Roaming\\npm\\claude.cmd"],
  ["a relative path", "bin\\claude.exe"],
  ["a root-relative path", "\\bin\\claude.exe"],
  ["a drive-relative path", "C:claude.exe"],
  ["a POSIX path", "/usr/local/bin/claude.exe"],
  ["a non-string", 42],
  ["a missing field", undefined]
] as const)("readPatchedClaude refuses %s as binaryPath", (_what, binaryPath) => {
  const { deps } = makeDeps({ manifest: JSON.stringify({ binaryPath }) });
  expect(readPatchedClaude(deps)).toMatchObject({ ok: false, reason: "invalid" });
});

test("readPatchedClaude tells an absent, an unreadable and a non-JSON manifest apart", () => {
  expect(readPatchedClaude(makeDeps({ manifest: null }).deps)).toEqual({ ok: false, reason: "absent" });
  expect(readPatchedClaude(makeDeps({ readThrows: true }).deps)).toMatchObject({ ok: false, reason: "unreadable" });
  expect(readPatchedClaude(makeDeps({ manifest: "{not json" }).deps)).toMatchObject({ ok: false, reason: "invalid" });
  expect(readPatchedClaude(makeDeps({ manifest: "null" }).deps)).toMatchObject({ ok: false, reason: "invalid" });
});

test("defaultClodexDeps: readFile returns content, and null ONLY for a missing file", () => {
  const deps = defaultClodexDeps("");
  const real = join(import.meta.dir, "..", "package.json");
  expect(deps.readFile(real)).toContain('"name"');
  expect(deps.readFile(join(import.meta.dir, "..", "no-such-manifest.json"))).toBeNull();
  // An always-null readFile would pin every patch state to 'none' silently.
  expect(patchStateFor(deps.readFile(real), "1.2.3")).toBe("unknown");
});
