import { test, expect, mock, afterEach, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractParenBody } from "./_braced-body.ts";
import { reachedWithin } from "./_bounded-await";
import type { TurnSignalEvent } from "../desktop/src/main/turn-signal-server.ts";
import { START_TIMEOUT_MS } from "../desktop/src/main/session-turn-runner.ts";
import { NATIVE_COMMANDS } from "../desktop/src/main/session-skill-sequence.ts";
import { writeSessionSkills } from "../desktop/src/main/session-skills.ts";
import { ATTENTION_CONFIRMATION_DELAY_MS } from "../desktop/src/main/attention.ts";
import { fromWorkspaceSessions, toWorkspaceSessions } from "../desktop/src/main/workspace-session-map.ts";
import { runAsRemoteCall } from "../desktop/src/main/remote-call.ts";
import { encodeProjectDir } from "../desktop/src/main/session-transcript.ts";

const SHARED = join(import.meta.dir, "..", "desktop", "src", "shared");
for (const name of ["session-status", "palette", "role", "reorder", "workflow", "announce", "types"]) {
  const real = join(SHARED, `${name}.ts`);
  if (existsSync(real)) mock.module(`@shared/${name}`, () => require(real));
}

interface FakeProc {
  pid: number;
  file: string;
  args: string[];
  env: Record<string, string | undefined>;
  cols: number;
  rows: number;
  exit(code: number): void;
  /** Deliver PTY output as node-pty's onData would. */
  output(data: string): void;
  kills: number;
}
const spawned: FakeProc[] = [];
let nextPid = 40000;
/** While set, kill() records the call and leaves the exit to the test. */
let holdKills = false;
/** While set, the next spawn throws it. */
let spawnFailure: Error | null = null;

mock.module("node-pty", () => ({
  spawn(file: string, args: string[], opts: { env: Record<string, string | undefined>; cols: number; rows: number }) {
    if (spawnFailure) throw spawnFailure;
    let onExit: ((e: { exitCode: number }) => void) | null = null;
    let onData: ((d: string) => void) | null = null;
    const proc: FakeProc & Record<string, unknown> = {
      pid: nextPid++,
      kills: 0,
      file,
      args,
      env: opts.env,
      cols: opts.cols,
      rows: opts.rows,
      exit: (code: number) => onExit?.({ exitCode: code }),
      output: (d: string) => onData?.(d),
      onData: (cb: (d: string) => void) => {
        onData = cb;
        return { dispose() {} };
      },
      onExit: (cb: (e: { exitCode: number }) => void) => {
        onExit = cb;
        return { dispose() {} };
      },
      write() {},
      resize() {},
      kill: () => {
        proc.kills++;
        if (!holdKills) onExit?.({ exitCode: 0 });
      },
    };
    spawned.push(proc);
    return proc;
  },
}));
mock.module(join(import.meta.dir, "..", "desktop", "src", "main", "store.ts"), () => ({
  saveSessions: () => {},
  loadConfig: () => ({}),
  saveConfig: () => {},
  DEFAULT_CONFIG: {},
}));

const { SessionService } = await import("../desktop/src/main/session-service.ts");
const { PtyReplayRing } = await import("../desktop/src/main/pty-replay-ring.ts");
const { encodeProjectDir } = await import("../desktop/src/main/session-transcript.ts");
const { STATUS_FILE_VERSION } = await import("../desktop/src/shared/session-status.ts");
const { STATUS_SILENCE_MS, STALE_STATUS_FILE_MS } = await import("../desktop/src/main/session-status-file.ts");
const { onDeckError } = await import("../desktop/src/main/log.ts");
const { buildLaunchScript, sandboxifyEnv } = await import("../desktop/src/main/sandbox-command.ts");
const { readFileIfExists } = await import("../desktop/src/main/clodex-bridge.ts");
const { detectClis, getCatalogs, resetDetectCache } = await import("../desktop/src/main/model-registry.ts");

const SETTINGS = '{"statusLine":{"type":"command","command":"bun statusline"}}';
const TILE_SETTINGS = '{"tui":"default","env":{"CLAUDE_CODE_NO_FLICKER":"0","CLAUDE_CODE_NATIVE_CURSOR":"1"},"statusLine":{"type":"command","command":"bun statusline"}}';
const BASE_SETTINGS = '{"tui":"default","env":{"CLAUDE_CODE_NO_FLICKER":"0","CLAUDE_CODE_NATIVE_CURSOR":"1"}}';

const tmpDirs: string[] = [];
const services: InstanceType<typeof SessionService>[] = [];
afterEach(() => {
  for (const s of services.splice(0)) s.stop();
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  spawned.length = 0;
  holdKills = false;
  spawnFailure = null;
});

function setup(
  opts: {
    sandboxPeersDir?: string;
    liveStatusLine?: boolean;
    hostTelemetry?: boolean;
    pluginDirs?: (hasDeckLeadTools: boolean, sandboxed: boolean) => readonly string[];
    mintTeamLeadBridge?: () => { mcpConfig: string; callerId: string } | null;
    runAnchorId?: string;
    platform?: NodeJS.Platform;
    shell?: string;
    interactiveShell?: boolean;
    scopeEnv?: Record<string, string>;
    /** Keeps the service's own check, which reads `$CLODEX_HOME`. */
    realClodexStale?: boolean;
  } = {}
) {
  const home = mkdtempSync(join(tmpdir(), "kory-status-wiring-"));
  tmpDirs.push(home);
  const cwd = join(home, "proj");
  mkdirSync(cwd, { recursive: true });
  const config = {
    projectDir: cwd,
    shell: opts.shell ?? "/bin/sh",
    interactiveShell: opts.interactiveShell ?? false,
    ...(opts.liveStatusLine === undefined ? {} : { liveStatusLine: opts.liveStatusLine }),
  } as never;
  const svc = new SessionService(
    () => config,
    () => opts.scopeEnv ?? {},
    "claude",
    opts.pluginDirs ?? (() => []),
    home,
    opts.mintTeamLeadBridge,
    undefined,
    undefined,
    opts.platform,
    opts.runAnchorId
  );
  services.push(svc);
  if (!opts.realClodexStale) svc.setClodexStaleCheck(() => null);
  svc.setStatusLineSettingsProvider(() => SETTINGS);
  svc.setTileSettingsFileProvider((settings) => {
    const file = join(home, `tile-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(file, settings, "utf-8");
    return file;
  });
  svc.setHostTelemetryProvider(() => opts.hostTelemetry === true);
  if (opts.sandboxPeersDir) svc.setSandboxProvider(() => null, undefined, () => opts.sandboxPeersDir!);
  const broadcasts: Array<Array<{ id: string; liveStatus: { model: string } | null }>> = [];
  svc.on("changed", (list) => broadcasts.push(list));
  return { svc, home, cwd, broadcasts, peersDir: join(home, ".claude", "peers") };
}

function lastLine(): string {
  const p = spawned.at(-1);
  if (!p) throw new Error("nothing spawned");
  return p.args.join(" ");
}

function hostSettings(line = lastLine()): string {
  const match = /--settings '([^']+\.json)'/.exec(line);
  if (!match) throw new Error(`host settings file not found in ${line}`);
  return readFileSync(match[1]!, "utf-8");
}

function writeStatus(peersDir: string, id: string, model: string, at: number, tokens?: number): void {
  mkdirSync(peersDir, { recursive: true });
  writeFileSync(
    join(peersDir, `desk-status-${id}.json`),
    JSON.stringify({ v: STATUS_FILE_VERSION, model_id: `id-${model}`, model, pct: 10, size: 200000, tokens, at }),
  );
}

function poll(svc: unknown): void {
  (svc as { pollPeerIds(): void }).pollPeerIds();
}

test("a stopped service leaves no PTY kill awaiting its acknowledgement", () => {
  const { svc } = setup();
  const { id } = svc.create({});
  const { pty } = svc as unknown as { pty: { isAlive(id: string): boolean; retired: Map<unknown, unknown> } };
  expect(pty.isAlive(id)).toBe(true);

  svc.stop();

  expect(pty.retired.size, "an unacknowledged kill reports into a later test file").toBe(0);
});

test("a host Claude Code tile gets one settings file and marks the fallback writer", () => {
  const { svc } = setup();
  svc.create({});
  expect(lastLine(), "host settings are never inline JSON").not.toContain(TILE_SETTINGS);
  expect(lastLine(), "host tile receives a settings path").toMatch(/--settings '[^']+\.json'/);
  expect(spawned.at(-1)!.env.KORY_STATUS_FALLBACK).toBe("1");
});

test("each restart of a host tile mints and hashes a fresh telemetry capability", async () => {
  const { svc } = setup();
  const launchHashes: string[] = [];
  svc.setPeerTelemetryPublisher({
    start: (_tileId: string, launchHash: string) => launchHashes.push(launchHash),
    stop: () => Promise.resolve(),
    publish: () => {}
  } as never);

  svc.create({});
  const first = spawned.at(-1)!.env.CLAUDE_PEERS_TELEMETRY_CAPABILITY;
  expect(first).toMatch(/^[0-9a-f]{64}$/);
  expect(launchHashes).toEqual([createHash("sha256").update(first).digest("hex")]);

  spawned.at(-1)!.exit(1);
  await svc.restart(svc.list()[0]!.id);
  const second = spawned.at(-1)!.env.CLAUDE_PEERS_TELEMETRY_CAPABILITY;
  expect(second).toMatch(/^[0-9a-f]{64}$/);
  expect(second).not.toBe(first);
  expect(launchHashes).toEqual([
    createHash("sha256").update(first).digest("hex"),
    createHash("sha256").update(second).digest("hex")
  ]);
});

test("a sandboxed tile gets no telemetry capability: not in the env, not in the launch script, and no publisher start", () => {
  const sbx = mkdtempSync(join(tmpdir(), "kory-sbx-peers-"));
  tmpDirs.push(sbx);
  const { svc } = setup({ sandboxPeersDir: sbx });
  const started: string[] = [];
  svc.setPeerTelemetryPublisher({
    start: (tileId: string) => started.push(tileId),
    stop: () => Promise.resolve(),
    publish: () => {}
  } as never);
  const wrapperEnvKeys: string[][] = [];
  const scripts: string[] = [];
  svc.setSandboxProvider(() => ({
    engine: "docker",
    containerId: "sandbox",
    wrap: (_tileId: string, _sessionId: string, command: string, _cwd: string, env: Record<string, string>) => {
      wrapperEnvKeys.push(Object.keys(env));
      scripts.push(buildLaunchScript({ command, cwd: "/work", env: sandboxifyEnv(env, () => null) }, "/run/pid"));
      return command;
    },
    cleanup: () => Promise.resolve()
  }) as never);

  svc.create({});

  expect(wrapperEnvKeys, "the sandbox wrapper is reached").toHaveLength(1);
  expect(wrapperEnvKeys[0], "the env handed to the sandbox wrapper carries no capability").not.toContain("CLAUDE_PEERS_TELEMETRY_CAPABILITY");
  expect(scripts[0], "the launch script written for the container carries no capability").not.toContain("CLAUDE_PEERS_TELEMETRY_CAPABILITY");
  expect(spawned.at(-1)!.env.CLAUDE_PEERS_TELEMETRY_CAPABILITY || "", "the spawned process env carries no capability").toBe("");
  expect(started, "the publisher never starts for a sandboxed tile").toEqual([]);
});

test("a tile the sandbox wrapper actually wraps never starts the publisher, even if the sandbox directory read says host", () => {
  const { svc } = setup();
  const started: string[] = [];
  svc.setPeerTelemetryPublisher({
    start: (tileId: string) => started.push(tileId),
    stop: () => Promise.resolve(),
    publish: () => {}
  } as never);
  let wrapped = 0;
  svc.setSandboxProvider(() => ({
    engine: "docker",
    containerId: "sandbox",
    wrap: (_tileId: string, _sessionId: string, command: string) => {
      wrapped += 1;
      return command;
    },
    cleanup: () => Promise.resolve()
  }) as never);

  svc.create({});

  expect(wrapped, "the sandbox wrapper is reached").toBe(1);
  expect(started).toEqual([]);
});

test("a host tile keeps its telemetry capability and starts the publisher with its hash", () => {
  const { svc } = setup();
  const started: Array<[string, string]> = [];
  svc.setPeerTelemetryPublisher({
    start: (tileId: string, launchHash: string) => started.push([tileId, launchHash]),
    stop: () => Promise.resolve(),
    publish: () => {}
  } as never);

  const tile = svc.create({});

  const capability = spawned.at(-1)!.env.CLAUDE_PEERS_TELEMETRY_CAPABILITY!;
  expect(capability).toMatch(/^[0-9a-f]{64}$/);
  expect(started).toEqual([[tile.id, createHash("sha256").update(capability).digest("hex")]]);
});

test("each tile ending path stops telemetry for its own launch", async () => {
  const stops: string[] = [];
  const publisher = {
    start: () => {},
    publish: () => {},
    stop: (id: string) => {
      stops.push(id);
      return Promise.resolve();
    }
  };
  const exercise = async (end: (svc: InstanceType<typeof SessionService>, id: string) => Promise<void> | void) => {
    const { svc } = setup();
    svc.setPeerTelemetryPublisher(publisher as never);
    const tile = svc.create({});
    await end(svc, tile.id);
    expect(stops.splice(0), "the ending path stops telemetry for the launch it ends").toEqual([tile.id]);
  };

  await exercise(async (_svc, _id) => { spawned.at(-1)!.exit(1); await Promise.resolve(); });
  await exercise((svc, id) => svc.remove(id));
  await exercise((svc) => svc.closeAll());
  await exercise((svc, id) => svc.restart(id, undefined, { replaceLive: true }));
  await exercise((svc) => svc.restoreFrom([]));
  await exercise((svc) => svc.stop());
});

test("poll publishes the source observation instant before checking displayed status equality", () => {
  const { svc, peersDir } = setup();
  const sent: Array<{ observedAt: number }> = [];
  svc.setPeerTelemetryPublisher({
    start: () => {},
    stop: () => Promise.resolve(),
    publish: (_id: string, snapshot: { observedAt: number }) => sent.push(snapshot)
  } as never);
  const tile = svc.create({});
  const observedAt = Date.now() + 60_000;
  writeStatus(peersDir, tile.id, "Opus", observedAt);
  poll(svc);

  const laterObservedAt = observedAt + 1;
  writeStatus(peersDir, tile.id, "Opus", laterObservedAt);
  poll(svc);

  expect(
    sent.map((snapshot) => snapshot.observedAt),
    "broker telemetry publishes each source observation before sameLiveStatus returns"
  ).toEqual([observedAt, laterObservedAt]);
});

test.each([
  ["explicit nulls", { pct: null, size: null }],
  ["absent keys", {}],
] as const)("poll hands the publisher null, not 0, for an unknown context (%s)", (_label, context) => {
  const { svc, peersDir } = setup();
  const sent: Array<Record<string, unknown>> = [];
  svc.setPeerTelemetryPublisher({
    start: () => {},
    stop: () => Promise.resolve(),
    publish: (_id: string, snapshot: Record<string, unknown>) => sent.push(snapshot)
  } as never);
  const tile = svc.create({});
  const observedAt = Date.now() + 60_000;
  mkdirSync(peersDir, { recursive: true });
  writeFileSync(
    join(peersDir, `desk-status-${tile.id}.json`),
    JSON.stringify({ v: STATUS_FILE_VERSION, model_id: "id-Opus", model: "Opus", ...context, at: observedAt })
  );
  poll(svc);

  expect(sent, "the status file is published once, so the null assertions below are not vacuous").toHaveLength(1);
  expect(sent[0]!.modelId, "the identity of the status file reaches the publisher").toBe("id-Opus");
  expect(sent[0]!.contextPct, "an unknown percentage reaches the publisher as null, never 0").toBeNull();
  expect(sent[0]!.contextWindow, "an unknown window reaches the publisher as null, never 0").toBeNull();
});

test("index creates the telemetry publisher and binds it to SessionService", () => {
  const source = readFileSync(join(import.meta.dir, "..", "desktop", "src", "main", "index.ts"), "utf8");
  const constructAnchor = "new TileTelemetryPublisher(";
  const constructAt = source.indexOf(constructAnchor);
  expect(constructAt, "index.ts must create the tile telemetry publisher").toBeGreaterThanOrEqual(0);
  const openIdx = constructAt + constructAnchor.length - 1;
  const args = extractParenBody(source, openIdx, true);
  const afterConstruct = source.slice(openIdx + args.length + 2).trimStart();
  expect(
    afterConstruct.startsWith("service.setPeerTelemetryPublisher(tileTelemetryPublisher)"),
    "the created publisher must be bound to SessionService by the statement right after its construction"
  ).toBe(true);
});

test("a host tile without a settings file is not spawned", () => {
  const errors: string[] = [];
  onDeckError((_scope, text) => errors.push(text));
  try {
    const { svc } = setup();
    svc.setTileSettingsFileProvider(() => "");
    svc.create({});
    expect(spawned).toHaveLength(0);
    expect(errors).toEqual(["tile settings unavailable; tile not launched"]);
  } finally {
    onDeckError(() => {});
  }
});

test.each([
  ["quoted append-system-prompt", '--append-system-prompt "hello world"'],
  ["multiple spaces", "--model   opus"],
  ["quoted model value", '--model "x y"']
])("a Claude tile accepts %s", (_name, args) => {
  const { svc } = setup();
  svc.create({ args });
  expect(spawned).toHaveLength(1);
});

test("a non-Claude tile accepts quoted shell args", () => {
  const { svc } = setup();
  svc.create({ command: "bash", args: '-c "echo hello"' });
  expect(spawned).toHaveLength(1);
});

test("a non-Claude tile accepts a settings-looking arg", () => {
  const { svc } = setup();
  svc.create({ command: "bash", args: "--settings ignored" });
  expect(spawned).toHaveLength(1);
});

test.each([
  ["settings flag", "--settings attacker.json"],
  ["quotes inside settings flag", '--set""tings attacker.json'],
  ["quote concatenation spelling the settings flag", "--'set'tings attacker.json"],
  ["settings assignment", "--settings=attacker.json"],
  ["option separator spelled by concatenation", "--agent x '-'-"]
])("a Claude tile rejects %s in free args", (_name, args) => {
  const errors: string[] = [];
  onDeckError((_scope, text) => errors.push(text));
  try {
    const { svc } = setup();
    expect(() => svc.create({ args })).not.toThrow();
    expect(spawned).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^Claude launch contains a (settings flag that is managed by the Deck|bare option separator); tile not launched$/);
  } finally {
    onDeckError(() => {});
  }
});

test.each([
  ["a backslash inside the settings flag", "--set\\tings attacker.json"],
  ["a dollar substitution", "$(echo --settings) attacker.json"],
  ["a backtick substitution", "`echo --settings` attacker.json"],
  ["the quoted option separator probe", "$'--'"],
  ["a brace expansion probe", "{-,-}{-,-}"]
])("a Claude tile launches with %s in free args, as literal values", (_name, args) => {
  const { svc } = setup({ platform: "linux" });
  svc.create({ args });
  expect(spawned).toHaveLength(1);
});

test("a host Claude tile on win32 refuses a double quote in free args before any spawn, without throwing", () => {
  const errors: string[] = [];
  onDeckError((_scope, text) => errors.push(text));
  try {
    const { svc } = setup({ platform: "win32" });
    expect(() => svc.create({ args: "--append-system-prompt 'say \"hi\"'" })).not.toThrow();
    expect(spawned).toHaveLength(0);
    expect(errors).toEqual(["Claude launch contains a double quote, which PowerShell does not pass to the program intact; tile not launched"]);
  } finally {
    onDeckError(() => {});
  }
});

test("a host Claude tile on linux passes the same double quote through, single-quoted", () => {
  const { svc } = setup({ platform: "linux" });
  svc.create({ args: "--append-system-prompt 'say \"hi\"'" });
  expect(spawned).toHaveLength(1);
  expect(lastLine()).toContain("--append-system-prompt 'say \"hi\"'");
});

const TYPOGRAPHIC_APOSTROPHE = String.fromCharCode(0x2019);

test.each([
  ["linux", `'l${TYPOGRAPHIC_APOSTROPHE}item'`],
  ["darwin", `'l${TYPOGRAPHIC_APOSTROPHE}item'`],
  ["win32", `'l${TYPOGRAPHIC_APOSTROPHE}${TYPOGRAPHIC_APOSTROPHE}item'`]
] as const)("a fresh host tile on %s gets its free args rendered for that platform's shell, whatever runs the test", (platform, token) => {
  const { svc } = setup({ platform });
  svc.create({ args: `--append-system-prompt "l${TYPOGRAPHIC_APOSTROPHE}item"` });
  expect(spawned).toHaveLength(1);
  expect(lastLine()).toContain(`--append-system-prompt ${token}`);
});

test.each([
  ["linux", "it'\\''s.json'"],
  ["win32", "it''s.json'"]
] as const)("a resumed host tile on %s quotes its settings path for that platform's shell, whatever runs the test", async (platform, tail) => {
  const { svc, home } = setup({ platform });
  svc.setTileSettingsFileProvider((settings) => {
    const file = join(home, "it's.json");
    writeFileSync(file, settings, "utf-8");
    return file;
  });
  const tile = svc.create({});
  expect(lastLine(), "control: the first launch is fresh").not.toContain("--resume");
  const [runtime] = svc.list();
  const projects = join(home, ".claude", "projects", encodeProjectDir(runtime!.cwd));
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, `${runtime!.sessionId}.jsonl`), "{}\n", "utf-8");
  spawned.at(-1)!.exit(1);
  await svc.restart(tile.id);
  expect(lastLine(), "the path under test is the resume").toContain("--resume");
  expect(lastLine()).toContain(tail);
  expect(lastLine().trimEnd().endsWith(tail), "the Deck settings come last on a resume").toBe(true);
});

test("a sandboxed tile on a win32 host is composed for the container's bash, so a double quote is not refused", () => {
  const sbx = mkdtempSync(join(tmpdir(), "kory-sbx-peers-"));
  tmpDirs.push(sbx);
  const { svc } = setup({ sandboxPeersDir: sbx, platform: "win32" });
  const commands: string[] = [];
  svc.setSandboxProvider(() => ({
    engine: "docker",
    containerId: "sandbox",
    wrap: (_tileId: string, _sessionId: string, command: string) => {
      commands.push(command);
      return command;
    },
    cleanup: () => Promise.resolve()
  }) as never);
  svc.create({ args: "--append-system-prompt 'say \"hi\"'" });
  expect(commands).toHaveLength(1);
  expect(commands[0]).toContain("--append-system-prompt 'say \"hi\"'");
});

const BRACE_BASE = "claude {-,-}{-,-}";
const BASE_NOT_PLAIN_ERROR =
  "Claude launch contains a base command that is not plain words (variable, operator, brace, bracket or substitution) and no shell is set to read it; tile not launched";

test.each([
  ["linux", BRACE_BASE],
  ["win32", "claude ([string][char]45 + [char]45)"]
] as const)("a host Claude tile on %s whose base command is shell syntax is refused when no shell is set, without throwing", (platform, command) => {
  const errors: string[] = [];
  onDeckError((_scope, text) => errors.push(text));
  try {
    const { svc } = setup({ platform, shell: "" });
    expect(() => svc.create({ command })).not.toThrow();
    expect(spawned).toHaveLength(0);
    expect(errors).toEqual([BASE_NOT_PLAIN_ERROR]);
  } finally {
    onDeckError(() => {});
  }
});

test.each([
  ["an explicit shell", { shell: "/bin/sh" }],
  ["the interactive mode", { shell: "", interactiveShell: true }]
])("a host Claude tile keeps a shell-syntax base command under %s", (_name, shellOptions) => {
  const { svc } = setup({ platform: "linux", ...shellOptions });
  svc.create({ command: BRACE_BASE });
  expect(spawned).toHaveLength(1);
});

test("a resumed host Claude tile keeps a shell-syntax base command under an explicit shell", async () => {
  const { svc, home } = setup({ platform: "linux", shell: "/bin/sh" });
  const tile = svc.create({ command: BRACE_BASE });
  const [runtime] = svc.list();
  const projects = join(home, ".claude", "projects", encodeProjectDir(runtime!.cwd));
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, `${runtime!.sessionId}.jsonl`), "{}\n", "utf-8");
  spawned.at(-1)!.exit(1);
  await svc.restart(tile.id);
  expect(lastLine(), "the path under test is the resume").toContain("--resume");
  expect(lastLine()).toContain(BRACE_BASE);
});

test("a sandboxed tile never lets the container shell read a shell-syntax base command, even with a shell set", () => {
  const errors: string[] = [];
  onDeckError((_scope, text) => errors.push(text));
  try {
    const sbx = mkdtempSync(join(tmpdir(), "kory-sbx-peers-"));
    tmpDirs.push(sbx);
    const { svc } = setup({ sandboxPeersDir: sbx, platform: "linux", shell: "/bin/sh" });
    const commands: string[] = [];
    svc.setSandboxProvider(() => ({
      engine: "docker",
      containerId: "sandbox",
      wrap: (_tileId: string, _sessionId: string, command: string) => {
        commands.push(command);
        return command;
      },
      cleanup: () => Promise.resolve()
    }) as never);
    expect(() => svc.create({ command: BRACE_BASE })).not.toThrow();
    expect(commands).toHaveLength(0);
    expect(errors).toEqual([BASE_NOT_PLAIN_ERROR]);
    svc.create({ args: '--append-system-prompt "mention --plugin-dir"' });
    expect(commands, "a value that only mentions the flag launches").toHaveLength(1);
  } finally {
    onDeckError(() => {});
  }
});

test("a Claude tile rejects settings in its base command", () => {
  const errors: string[] = [];
  onDeckError((_scope, text) => errors.push(text));
  try {
    const { svc } = setup();
    svc.create({ command: "claude --settings attacker.json" });
    expect(spawned).toHaveLength(0);
    expect(errors).toEqual(["Claude launch contains a settings flag that is managed by the Deck; tile not launched"]);
  } finally {
    onDeckError(() => {});
  }
});

test("a compatible host keeps the fallback when no telemetry plugin is loaded", () => {
  const { svc } = setup({ hostTelemetry: true });
  svc.create({});

  expect(hostSettings()).toBe(TILE_SETTINGS);
  expect(spawned.at(-1)!.env.KORY_STATUS_FALLBACK).toBe("1");
});

test("returning undefined for the served telemetry statusLine keeps the tile settings", () => {
  const { svc, peersDir } = setup({ hostTelemetry: true, pluginDirs: () => ["/plugins/deck-plugin"] });
  const runtime = svc.create({});

  expect(hostSettings()).toBe(BASE_SETTINGS);
  expect(spawned.at(-1)!.env.KORY_STATUS_FALLBACK).not.toBe("1");
  writeStatus(peersDir, runtime.id, "Opus", Date.now() + 1);
  poll(svc);
  expect(svc.list().find((session) => session.id === runtime.id)!.liveStatus?.model).toBe("Opus");
});

test("a compatible host with only the role plugin keeps the fallback", () => {
  const { svc } = setup({ hostTelemetry: true, pluginDirs: () => ["", "/plugins/role"] });
  svc.create({});

  expect(hostSettings()).toBe(TILE_SETTINGS);
  expect(spawned.at(-1)!.env.KORY_STATUS_FALLBACK).toBe("1");
});

test("a plugin-only launch clears an inherited fallback marker", () => {
  const inherited = process.env.KORY_STATUS_FALLBACK;
  process.env.KORY_STATUS_FALLBACK = "1";
  try {
    const { svc } = setup({ hostTelemetry: true, pluginDirs: () => ["/plugins/deck-plugin"] });
    svc.create({});

    expect(hostSettings()).toBe(BASE_SETTINGS);
    expect(spawned.at(-1)!.env.KORY_STATUS_FALLBACK).toBeUndefined();
  } finally {
    if (inherited === undefined) delete process.env.KORY_STATUS_FALLBACK;
    else process.env.KORY_STATUS_FALLBACK = inherited;
  }
});

test("leaving the sandbox statusLine undefined still passes inline tile settings", () => {
  const sbx = mkdtempSync(join(tmpdir(), "kory-sbx-peers-"));
  tmpDirs.push(sbx);
  const { svc } = setup({ sandboxPeersDir: sbx });
  svc.create({});
  expect(lastLine(), "sandboxed tile settings are inline").toContain(`--settings '${BASE_SETTINGS}'`);
  svc.create({ supervisor: true } as never);
  expect(hostSettings(), "supervisor is never sandboxed: statusLine kept").toBe(TILE_SETTINGS);
});

test("a sandboxed tile never trusts the compatible host plugin", () => {
  const sbx = mkdtempSync(join(tmpdir(), "kory-sbx-peers-"));
  tmpDirs.push(sbx);
  const { svc } = setup({ sandboxPeersDir: sbx, hostTelemetry: true, pluginDirs: () => ["/plugins/deck-plugin"] });
  const runtime = svc.create({});

  writeStatus(sbx, runtime.id, "Forged", Date.now() + 1);
  poll(svc);
  expect(svc.list().find((session) => session.id === runtime.id)!.liveStatus).toBeNull();
});

test("the approval module is armed only where the host serves the Kory module", () => {
  const served = setup({ hostTelemetry: true, pluginDirs: () => ["/plugins/deck-plugin"] });
  served.svc.create({});
  expect(spawned.at(-1)!.env.KORY_APPROVAL_MODULE, "host claude tile with the plugin and a compatible CLI").toBe("1");

  const noPlugin = setup({ hostTelemetry: true });
  noPlugin.svc.create({});
  expect(spawned.at(-1)!.env.KORY_APPROVAL_MODULE, "no plugin loaded").toBe("");

  const oldCli = setup({ pluginDirs: () => ["/plugins/deck-plugin"] });
  oldCli.svc.create({});
  expect(spawned.at(-1)!.env.KORY_APPROVAL_MODULE, "CLI without the module host").toBe("");

  const sbx = mkdtempSync(join(tmpdir(), "kory-sbx-peers-"));
  tmpDirs.push(sbx);
  const sandboxed = setup({ sandboxPeersDir: sbx, hostTelemetry: true, pluginDirs: () => ["/plugins/deck-plugin"] });
  sandboxed.svc.create({});
  expect(spawned.at(-1)!.env.KORY_APPROVAL_MODULE, "sandboxed tile").toBe("");
});

const TURN_URL = "http://127.0.0.1:4242/signal";
const SERVED = { hostTelemetry: true, pluginDirs: () => ["/plugins/deck-plugin"] };

function withEnv(values: Record<string, string | undefined>, run: () => void): void {
  const inherited = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  try {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    run();
  } finally {
    for (const [name, value] of Object.entries(inherited)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("the turn signal URL reaches only the tiles the host serves the Kory module to", () => {
  const served = setup(SERVED);
  served.svc.setTurnSignalUrl(TURN_URL);
  served.svc.create({});
  expect(spawned.at(-1)!.env.KORY_TURN_SIGNAL_URL, "host claude tile with the plugin and a compatible CLI").toBe(TURN_URL);

  const noServer = setup(SERVED);
  noServer.svc.create({});
  expect(spawned.at(-1)!.env.KORY_TURN_SIGNAL_URL, "no server is up").toBe("");

  const noPlugin = setup({ hostTelemetry: true });
  noPlugin.svc.setTurnSignalUrl(TURN_URL);
  noPlugin.svc.create({});
  expect(spawned.at(-1)!.env.KORY_TURN_SIGNAL_URL, "no plugin loaded").toBe("");

  const oldCli = setup({ pluginDirs: () => ["/plugins/deck-plugin"] });
  oldCli.svc.setTurnSignalUrl(TURN_URL);
  oldCli.svc.create({});
  expect(spawned.at(-1)!.env.KORY_TURN_SIGNAL_URL, "CLI without the module host").toBe("");

  const sbx = mkdtempSync(join(tmpdir(), "kory-sbx-peers-"));
  tmpDirs.push(sbx);
  const sandboxed = setup({ ...SERVED, sandboxPeersDir: sbx });
  sandboxed.svc.setTurnSignalUrl(TURN_URL);
  sandboxed.svc.create({});
  expect(spawned.at(-1)!.env.KORY_TURN_SIGNAL_URL, "sandboxed tile").toBe("");
});

test("an inherited turn signal URL never reaches a tile the host does not serve", () => {
  withEnv({ KORY_TURN_SIGNAL_URL: TURN_URL }, () => {
    const { svc } = setup();
    svc.create({});
    expect(spawned.at(-1)!.env.KORY_TURN_SIGNAL_URL).toBe("");
  });
});

test("a served tile keeps the inherited NO_PROXY and gains the loopback hosts", () => {
  withEnv({ no_proxy: undefined, NO_PROXY: "corp.example" }, () => {
    const { svc } = setup(SERVED);
    svc.setTurnSignalUrl(TURN_URL);
    svc.create({});
    const env = spawned.at(-1)!.env;
    expect(env.NO_PROXY).toBe("corp.example,127.0.0.1,localhost");
    expect(env.no_proxy).toBe("corp.example,127.0.0.1,localhost");
  });
  withEnv({ no_proxy: "", NO_PROXY: "" }, () => {
    const { svc } = setup(SERVED);
    svc.setTurnSignalUrl(TURN_URL);
    svc.create({});
    expect(spawned.at(-1)!.env.NO_PROXY, "nothing inherited").toBe("127.0.0.1,localhost");
  });
});

test("a tile with no turn signal URL keeps its NO_PROXY as inherited", () => {
  withEnv({ no_proxy: undefined, NO_PROXY: "corp.example" }, () => {
    const { svc } = setup(SERVED);
    svc.create({});
    expect(spawned.at(-1)!.env.NO_PROXY).toBe("corp.example");
  });
});

test("the turn signal tiles name each live PTY by its shell pid and life, and lose a PTY that exited", () => {
  const { svc } = setup();
  const runtime = svc.create({});
  const [tile] = svc.turnSignalTiles();

  expect(svc.turnSignalTiles()).toHaveLength(1);
  expect(tile!.id).toBe(runtime.id);
  expect(tile!.ptyPid).toBe(spawned.at(-1)!.pid);
  expect(tile!.isCurrent()).toBe(true);
  expect(svc.turnSignalTiles()[0]!.generation, "the same PTY keeps the same life object").toBe(tile!.generation);

  spawned.at(-1)!.exit(0);
  expect(svc.turnSignalTiles()).toEqual([]);
  expect(tile!.isCurrent(), "a reference taken before the exit is no longer current").toBe(false);
});

const SKILL_STEP = { command: "kory-session-start", commandClass: "skill" } as const;
const NO_SOURCE = { status: "refused", reason: "no-source" } as const;
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const reasonOf = (result: unknown): string => String((result as { reason?: unknown }).reason);

function signalServer() {
  const subscribed: string[] = [];
  const unsubscribed: string[] = [];
  const listeners: Array<(event: TurnSignalEvent) => void> = [];
  return {
    subscribed,
    unsubscribed,
    listeners,
    subscribe: (tileId: string, listener: (event: TurnSignalEvent) => void) => {
      subscribed.push(tileId);
      listeners.push(listener);
      return () => void unsubscribed.push(tileId);
    },
  };
}

function servedTile() {
  const { svc } = setup(SERVED);
  svc.setTurnSignalUrl(TURN_URL);
  const server = signalServer();
  svc.setTurnSignalSubscribe(server.subscribe);
  const journal: string[] = [];
  const tile = svc.create({});
  const run = (id = tile.id) => svc.runSequence(id, { moment: "start", steps: [SKILL_STEP] }, (line) => journal.push(line));
  return { svc, server, journal, tile, run };
}

test("a sequence on a served tile takes its hold, subscribes to its signals and reaches the first injection", async () => {
  const { server, journal, tile, run } = servedTile();
  const result = await reachedWithin(run().result, "the sequence", 1500);
  expect(result).toMatchObject({ status: "interrupted", step: 0, typed: false });
  expect(reasonOf(result)).toMatch(/^injection-/);
  expect(server.subscribed).toEqual([tile.id]);
  expect(server.unsubscribed, "the feed keeps the one subscription while the tile lives").toEqual([]);
  expect(journal).toHaveLength(1);
});

test("a sequence is refused as no-source when no server is up, the tile is not served, or its PTY is gone", async () => {
  const noServer = setup(SERVED);
  noServer.svc.setTurnSignalUrl(TURN_URL);
  const a = noServer.svc.create({});
  expect(await noServer.svc.runSequence(a.id, { moment: "start", steps: [SKILL_STEP] }, () => {}).result, "no server subscription").toEqual(NO_SOURCE);

  const unserved = setup({ hostTelemetry: true });
  unserved.svc.setTurnSignalSubscribe(signalServer().subscribe);
  const b = unserved.svc.create({});
  expect(await unserved.svc.runSequence(b.id, { moment: "start", steps: [SKILL_STEP] }, () => {}).result, "no plugin loaded").toEqual(NO_SOURCE);

  const down = servedTile();
  down.svc.setTurnSignalSubscribe(null);
  expect(await down.run().result, "the server went away").toEqual(NO_SOURCE);

  const exited = servedTile();
  spawned.at(-1)!.exit(1);
  expect(await exited.run().result, "the PTY exited").toEqual(NO_SOURCE);
});

test("a tile restarted after its PTY exited has a signal source again", async () => {
  const { svc, tile, run } = servedTile();
  spawned.at(-1)!.exit(1);
  expect(await run().result, "exited").toEqual(NO_SOURCE);

  await svc.restart(tile.id);
  const result = await reachedWithin(run().result, "the restarted tile's sequence", 1500);
  expect(reasonOf(result)).toMatch(/^injection-/);
});

test("a second sequence on a tile that holds one is refused, tiles do not cross, and the claim is released at the end", async () => {
  const { svc, run } = servedTile();
  const other = svc.create({});
  const first = run();
  const second = run();
  const elsewhere = run(other.id);
  expect(await second.result).toEqual({ status: "refused", reason: "sequence-active" });
  for (const [name, handle] of [["first", first], ["other tile", elsewhere]] as const) {
    expect(reasonOf(await reachedWithin(handle.result, name, 1500)), name).toMatch(/^injection-/);
  }
  expect(reasonOf(await reachedWithin(run().result, "the released tile", 1500)), "free again").toMatch(/^injection-/);
});

test("cancelSequence and overrideQuiescence reach the running sequence and say whether one ran", async () => {
  const { svc, tile, run } = servedTile();
  expect(svc.cancelSequence(tile.id), "nothing runs yet").toBe(false);
  expect(svc.overrideQuiescence(tile.id), "nothing runs yet").toBe(false);

  const handle = run();
  expect(svc.overrideQuiescence(tile.id), "a sequence holds the tile").toBe(true);
  expect(svc.cancelSequence(tile.id)).toBe(true);
  expect(await reachedWithin(handle.result, "the cancelled sequence", 1500)).toEqual({
    status: "interrupted",
    step: 0,
    typed: false,
    reason: "operator-cancelled",
  });
  expect(svc.cancelSequence(tile.id), "it ended").toBe(false);
  expect(svc.overrideQuiescence(tile.id), "it ended").toBe(false);
});

test("the operator's out-of-turn stop ends a running sequence before it types", async () => {
  const { svc, tile, run } = servedTile();
  spawned.at(-1)!.output("busy");
  const handle = run();
  await settle();

  await svc.injectCommandOutOfTurn(tile.id, "/stop", 0);
  expect(await reachedWithin(handle.result, "the interrupted sequence", 1500)).toEqual({
    status: "interrupted",
    step: 0,
    typed: false,
    reason: "revoked",
  });
});

test("background counts are null for an unserved tile, follow the signals of a served one, and start empty on a new PTY", async () => {
  const unserved = setup({ hostTelemetry: true });
  unserved.svc.setTurnSignalUrl(TURN_URL);
  unserved.svc.setTurnSignalSubscribe(signalServer().subscribe);
  expect(unserved.svc.create({}).backgroundCounts, "no plugin loaded: nothing can report").toBeNull();

  const served = servedTile();
  const countsOf = (list: ReturnType<typeof served.svc.list>) => list.find((s) => s.id === served.tile.id)!.backgroundCounts;
  expect(countsOf(served.svc.list())).toEqual({ subagents: 0, shells: 0 });
  const announced: unknown[] = [];
  served.svc.on("changed", (list) => announced.push(countsOf(list)));
  const send = signalsOf(served);

  send({ kind: "turn.start", turnId: "t" });
  expect(announced, "a signal that changes no count announces nothing").toEqual([]);
  send({ kind: "subagent.start", agentId: "a" });
  send({ kind: "turn.complete", turnId: "t", reason: "answer", isAborted: false, backgroundTasks: 1, backgroundShells: 1 });
  expect(announced).toEqual([
    { subagents: 1, shells: 0 },
    { subagents: 1, shells: 1 },
  ]);

  spawned.at(-1)!.exit(1);
  expect(countsOf(served.svc.list()), "an exited tile reports nothing").toBeNull();
  await served.svc.restart(served.tile.id);
  expect(countsOf(served.svc.list()), "the counts of the previous PTY are not carried").toEqual({ subagents: 0, shells: 0 });
});

test("a sequence hears the signals of its own PTY generation only", async () => {
  const own = servedTile();
  spawned.at(-1)!.output("busy");
  const signalled = own.run();
  await settle();
  own.server.listeners[0]!({
    type: "source-changed",
    loadId: "other-load",
    generation: own.svc.turnSignalTiles()[0]!.generation,
  });
  expect(await reachedWithin(signalled.result, "the signalled sequence", 1500)).toEqual({
    status: "interrupted",
    step: 0,
    typed: false,
    reason: "source-changed",
  });

  const foreign = servedTile();
  spawned.at(-1)!.output("busy");
  const stale = foreign.run();
  await settle();
  foreign.server.listeners[0]!({ type: "source-changed", loadId: "other-load", generation: {} });
  expect(await reachedWithin(stale.result, "the signal of another generation", 1500)).toEqual({
    status: "interrupted",
    step: 0,
    typed: false,
    reason: "revoked",
  });
});

const END_STEP = { command: "kory-session-end", commandClass: "skill" } as const;
const OTHER_URL = "http://127.0.0.1:4343/signal";
const NONCE_TOKEN = /kory-step:([0-9a-f]{16})/g;

function clearComposer() {
  const rule = String.fromCodePoint(0x2500).repeat(120);
  const lines = Array<string>(40).fill("");
  lines[0] = rule;
  lines[1] = String.fromCodePoint(0x276f);
  lines[2] = rule;
  return { status: "ready", snapshot: { cols: 120, rows: 40, lines, cursor: { x: 0, y: 1 }, revision: 1 } };
}

/** A tile whose screen reads as an empty composer, and the PTY writes it receives. */
function typing(svc: InstanceType<typeof SessionService>): string[] {
  const internals = svc as unknown as {
    screenGuard: { read: (id: string) => unknown };
    pty: { write: (id: string, data: string) => boolean };
  };
  internals.screenGuard.read = () => clearComposer();
  const writes: string[] = [];
  const write = internals.pty.write.bind(internals.pty);
  internals.pty.write = (id, data) => (writes.push(data), write(id, data));
  return writes;
}

function signalsOf(tile: ReturnType<typeof servedTile>) {
  const generation = tile.svc.turnSignalTiles()[0]!.generation;
  let seq = 0;
  return (signal: Record<string, unknown>): void =>
    tile.server.listeners.at(-1)!({ type: "signal", signal: { ...signal, seq: ++seq }, loadId: "load-1", generation } as TurnSignalEvent);
}

test("overrideQuiescence types the next step while a background task still runs", async () => {
  const tile = servedTile();
  const writes = typing(tile.svc);
  const handle = tile.svc.runSequence(tile.tile.id, { moment: "start", steps: [SKILL_STEP, END_STEP] }, () => {});
  await settle();
  const nonce = [...writes.join("").matchAll(NONCE_TOKEN)][0]![1];
  const send = signalsOf(tile);
  send({ kind: "command.run:enter", command: SKILL_STEP.command, args: `kory-step:${nonce}`, origin: "composer" });
  send({ kind: "command.run:resolved", command: SKILL_STEP.command });
  send({ kind: "turn.start", turnId: "turn-1", commandSeq: 1 });
  send({ kind: "turn.complete", turnId: "turn-1", reason: "answer", isAborted: false, backgroundTasks: 1 });
  await settle();
  expect(writes.join(""), "the background task is waited for").not.toContain(END_STEP.command);

  expect(tile.svc.overrideQuiescence(tile.tile.id)).toBe(true);
  await settle();
  expect(writes.join("")).toContain(`/${END_STEP.command} kory-step:`);
  tile.svc.cancelSequence(tile.tile.id);
  await reachedWithin(handle.result, "the cancelled sequence", 1500);
});

test("the start timer exists once the first step is written, and firing it stops the sequence", async () => {
  const timers: Array<() => void> = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== START_TIMEOUT_MS) return realSetTimeout(callback, ms, ...rest);
    timers.push(callback);
    return 0 as unknown as NodeJS.Timeout;
  }) as unknown as typeof setTimeout;
  try {
    const tile = servedTile();
    typing(tile.svc);
    const handle = tile.run();
    await settle();
    expect(timers).toHaveLength(1);
    timers[0]!();
    expect(await reachedWithin(handle.result, "the timed out sequence", 1500)).toEqual({
      status: "interrupted",
      step: 0,
      typed: true,
      reason: "no-command-run",
    });
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("each sequence types its own 16 hex nonce", async () => {
  const tile = servedTile();
  const writes = typing(tile.svc);
  for (let run = 0; run < 2; run++) {
    const handle = tile.run();
    await settle();
    tile.svc.cancelSequence(tile.tile.id);
    await reachedWithin(handle.result, "the cancelled sequence", 1500);
  }
  const nonces = [...writes.join("").matchAll(NONCE_TOKEN)].map((match) => match[1]);
  expect(nonces).toHaveLength(2);
  expect(new Set(nonces).size, "two distinct nonces").toBe(2);
});

test("an injection that fails reaches the Deck error sink under the session scope", async () => {
  const errors: Array<[string, string]> = [];
  onDeckError((scope, text) => errors.push([scope, text]));
  try {
    const tile = servedTile();
    (tile.svc as unknown as { injector: { injectCommand: () => Promise<never> } }).injector.injectCommand = () =>
      Promise.reject(new Error("write failed"));
    expect(await reachedWithin(tile.run().result, "the failed sequence", 1500)).toMatchObject({ status: "interrupted", reason: "revoked" });
    expect(errors.some(([scope, text]) => scope === "session" && text.includes("injection of step 1 failed"))).toBe(true);
  } finally {
    onDeckError(() => {});
  }
});

test("a server replaced with another URL refuses the PTY launched for the old one until it restarts", async () => {
  const { svc, tile, run } = servedTile();
  svc.setTurnSignalUrl(null);
  svc.setTurnSignalSubscribe(null);
  svc.setTurnSignalUrl(OTHER_URL);
  svc.setTurnSignalSubscribe(signalServer().subscribe);
  expect(await run().result, "the PTY posts to the old server").toEqual(NO_SOURCE);

  spawned.at(-1)!.exit(1);
  await svc.restart(tile.id);
  expect(spawned.at(-1)!.env.KORY_TURN_SIGNAL_URL).toBe(OTHER_URL);
  expect(reasonOf(await reachedWithin(run().result, "the restarted tile's sequence", 1500))).toMatch(/^injection-/);
});

test("a holdTile that throws synchronously rejects the run and leaves the tile free", async () => {
  const { svc, run } = servedTile();
  const hold = spyOn(svc, "holdTile").mockImplementationOnce(() => {
    throw new Error("hold refused");
  });
  await expect(run().result).rejects.toThrow("hold refused");
  hold.mockRestore();
  expect(reasonOf(await reachedWithin(run().result, "the second run", 1500)), "not sequence-active").toMatch(/^injection-/);
});

test("the stop of a busy tile ends its sequence, returns its outcome and types nothing", async () => {
  const { svc, tile, run } = servedTile();
  const writes = typing(svc);
  spawned.at(-1)!.output("busy");
  const handle = run();
  await settle();

  expect(await svc.injectCommandOutOfTurn(tile.id, "/stop", 0)).toBe("busy-timeout");
  expect(await reachedWithin(handle.result, "the interrupted sequence", 1500)).toMatchObject({ reason: "revoked" });
  expect(writes).toEqual([]);
});

function attentionProbe() {
  const { svc } = setup();
  const internals = svc as unknown as { attentionDetector: { emit(ev: string, e: unknown): void } };
  const attention: unknown[] = [];
  const awaited: unknown[] = [];
  svc.on("attention", (e: unknown) => attention.push(e));
  svc.on("needs-you", (e: unknown) => awaited.push(e));
  const rt = svc.create({ name: "waiting-on-module" });
  const flag = (): boolean => svc.list().find((s) => s.id === rt.id)!.needsAttention;
  const source = () => svc.list().find((s) => s.id === rt.id)!.attentionSource;
  const pty = (waiting: boolean): void => internals.attentionDetector.emit("attention", { id: rt.id, waiting });
  return { svc, rt, flag, source, pty, attention, awaited };
}

test("a hook row the module waits on lights the tile's needs-you flag and clears with it", () => {
  const { svc, rt, flag, attention } = attentionProbe();

  svc.setHookAwaited(new Set([rt.id]));
  expect(flag(), "pending hook row: the tile needs the operator").toBe(true);
  svc.setHookAwaited(new Set());
  expect(flag(), "row closed: flag down").toBe(false);
  expect(attention, "the hook source never raises the PTY attention event (no fallback question, no sweep)").toEqual([]);
});

test("the hook and PTY sources are ORed", () => {
  const { svc, rt, flag, pty } = attentionProbe();

  svc.setHookAwaited(new Set([rt.id]));
  pty(true);
  svc.setHookAwaited(new Set());
  expect(flag(), "the PTY episode still holds the flag").toBe(true);
  pty(false);
  expect(flag()).toBe(false);

  pty(true);
  svc.setHookAwaited(new Set([rt.id]));
  pty(false);
  expect(flag(), "the hook row still holds the flag").toBe(true);
});

test("dismissing the badge clears only the PTY source", () => {
  const { svc, rt, flag, pty } = attentionProbe();

  svc.setHookAwaited(new Set([rt.id]));
  svc.clearAttention(rt.id);
  expect(flag(), "a hook-lit badge stays until its row closes").toBe(true);

  pty(true);
  svc.clearAttention(rt.id);
  expect(flag(), "the hook source still holds after the PTY part is dismissed").toBe(true);
});

test("a hook row already pending when the Deck starts notifies at the first tick, then not per poll", () => {
  const { svc, rt, awaited } = attentionProbe();
  let broadcasts = 0;
  svc.on("changed", () => broadcasts++);

  svc.setHookAwaited(new Set([rt.id]));
  svc.setHookAwaited(new Set([rt.id]));
  svc.setHookAwaited(new Set([rt.id]));
  expect(awaited).toEqual([{ id: rt.id }]);
  expect(broadcasts, "unchanged ticks broadcast nothing").toBe(1);

  svc.setHookAwaited(new Set());
  svc.setHookAwaited(new Set([rt.id]));
  expect(awaited, "a new episode notifies again").toEqual([{ id: rt.id }, { id: rt.id }]);
});

test("a tile already waiting is not notified again when its second source lights", () => {
  const { svc, rt, pty, awaited } = attentionProbe();

  pty(true);
  svc.setHookAwaited(new Set([rt.id]));
  expect(awaited, "PTY first: the hook row adds no notification").toEqual([{ id: rt.id }]);

  pty(false);
  svc.setHookAwaited(new Set());
  svc.setHookAwaited(new Set([rt.id]));
  pty(true);
  expect(awaited, "hook first: the PTY wait screen adds no notification").toEqual([{ id: rt.id }, { id: rt.id }]);
});

test("the renderer learns which source holds the flag", () => {
  const { svc, rt, pty, source } = attentionProbe();

  expect(source()).toBeUndefined();
  svc.setHookAwaited(new Set([rt.id]));
  expect(source()).toBe("hook");
  pty(true);
  expect(source()).toBe("both");
  svc.setHookAwaited(new Set());
  expect(source()).toBe("pty");
});

test("a hook row naming an exited or unknown tile lights nothing", () => {
  const { svc, rt, awaited } = attentionProbe();
  const runtime = (svc as unknown as { runtime: Map<string, { status: string; needsAttention: boolean }> }).runtime;
  runtime.get(rt.id)!.status = "exited";

  svc.setHookAwaited(new Set([rt.id, "no-such-tile"]));
  expect(runtime.get(rt.id)!.needsAttention, "an exited tile's stale row lights nothing").toBe(false);
  expect(awaited).toEqual([]);
});

test("an inherited approval module switch never arms a tile the host does not serve", () => {
  const inherited = process.env.KORY_APPROVAL_MODULE;
  process.env.KORY_APPROVAL_MODULE = "1";
  try {
    const { svc } = setup();
    svc.create({});
    expect(spawned.at(-1)!.env.KORY_APPROVAL_MODULE).toBe("");
  } finally {
    if (inherited === undefined) delete process.env.KORY_APPROVAL_MODULE;
    else process.env.KORY_APPROVAL_MODULE = inherited;
  }
});

test("a host team-lead tile keeps the ordered plugins on fresh and resumed launches", async () => {
  const reads: Array<[boolean, boolean]> = [];
  const { svc, home, cwd } = setup({
    mintTeamLeadBridge: () => ({ mcpConfig: "/state/team-lead.json", callerId: "team-lead-1" }),
    pluginDirs: (hasDeckLeadTools, sandboxed) => {
      reads.push([hasDeckLeadTools, sandboxed]);
      return hasDeckLeadTools ? ["/plugins/deck-plugin", "/plugins/role"] : ["/plugins/deck-plugin"];
    }
  });
  const runtime = svc.create({ agent: "team-lead" }, { teamLeadDeckBridge: true });
  expect(lastLine()).toContain('--plugin-dir "/plugins/deck-plugin" --plugin-dir "/plugins/role"');

  const transcriptDir = join(home, ".claude", "projects", encodeProjectDir(cwd));
  mkdirSync(transcriptDir, { recursive: true });
  writeFileSync(join(transcriptDir, `${runtime.sessionId}.jsonl`), "{}\n");
  spawned.at(-1)!.exit(1);
  await svc.restart(runtime.id);

  expect(lastLine()).toContain('--plugin-dir "/plugins/deck-plugin" --plugin-dir "/plugins/role"');
  expect(reads).toEqual([
    [true, false],
    [true, false]
  ]);
});

test("an embedded team-lead mint grants the role plugin through the trusted create option", () => {
  const reads: Array<[boolean, boolean]> = [];
  const { svc } = setup({
    pluginDirs: (hasDeckLeadTools, sandboxed) => {
      reads.push([hasDeckLeadTools, sandboxed]);
      return hasDeckLeadTools ? ["/plugins/deck-plugin", "/plugins/role"] : ["/plugins/deck-plugin"];
    }
  });
  svc.create(
    { agent: "team-lead", mcpConfig: "/state/embedded-team-lead.json" },
    { hasDeckLeadTools: true }
  );
  expect(lastLine()).toContain('--plugin-dir "/plugins/deck-plugin" --plugin-dir "/plugins/role"');
  expect(reads).toEqual([[true, false]]);
});

test("a failed team-lead mint omits the role plugin", () => {
  const reads: Array<[boolean, boolean]> = [];
  const { svc } = setup({
    mintTeamLeadBridge: () => null,
    pluginDirs: (hasDeckLeadTools, sandboxed) => {
      reads.push([hasDeckLeadTools, sandboxed]);
      return ["/plugins/deck-plugin"];
    }
  });
  svc.create({ agent: "team-lead" }, { teamLeadDeckBridge: true });
  expect(lastLine()).not.toContain("/plugins/role");
  expect(reads).toEqual([[false, false]]);
});

test("an ordinary developer tile delegates general-plugin selection to the provider", () => {
  const reads: Array<[boolean, boolean]> = [];
  const { svc } = setup({
    pluginDirs: (hasDeckLeadTools, sandboxed) => {
      reads.push([hasDeckLeadTools, sandboxed]);
      return ["/plugins/deck-plugin"];
    }
  });
  svc.create({ agent: "developer" });
  expect(lastLine()).toContain('--plugin-dir "/plugins/deck-plugin"');
  expect(lastLine()).not.toContain("/plugins/role");
  expect(reads).toEqual([[false, false]]);
});

test("a sandboxed role tile delegates role-plugin omission to the provider", () => {
  const sbx = mkdtempSync(join(tmpdir(), "kory-sbx-peers-"));
  tmpDirs.push(sbx);
  const reads: Array<[boolean, boolean]> = [];
  const { svc } = setup({
    sandboxPeersDir: sbx,
    mintTeamLeadBridge: () => ({ mcpConfig: "/state/team-lead.json", callerId: "team-lead-1" }),
    pluginDirs: (hasDeckLeadTools, sandboxed) => {
      reads.push([hasDeckLeadTools, sandboxed]);
      return ["/plugins/deck-plugin"];
    }
  });
  svc.create({ name: "lead", mcpConfig: "/state/team-lead.json" }, { hasDeckLeadTools: true });
  expect(lastLine()).toContain('--plugin-dir "/plugins/deck-plugin"');
  expect(lastLine()).not.toContain("/plugins/role");
  expect(reads).toEqual([[true, true]]);
});

test("a non-Claude tile gets no --settings", () => {
  const { svc } = setup();
  svc.create({ command: "bash" });
  expect(lastLine(), "plain shell tile: no statusLine to install").not.toContain("--settings");
});

test("a resumed (forked) spawn gets --settings too", async () => {
  const { svc, home, cwd } = setup();
  const rt = svc.create({});
  // Make the session resumable: a transcript exists and the process died.
  const projDir = join(home, ".claude", "projects", encodeProjectDir(cwd));
  mkdirSync(projDir, { recursive: true });
  writeFileSync(join(projDir, `${rt.sessionId}.jsonl`), "{}\n");
  spawned.at(-1)!.exit(1);
  await svc.restart(rt.id);
  const line = lastLine();
  expect(line, "restart took the resume path").toContain("--fork-session");
  expect(hostSettings(line), "resume spawn launched with the Deck statusLine").toBe(TILE_SETTINGS);
});

const RUN_ANCHOR = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

test("every tile of one Deck process carries the same run anchor, and only a resumed spawn names the session it forks", async () => {
  const { svc, home, cwd } = setup({ runAnchorId: RUN_ANCHOR });
  const first = svc.create({});
  expect(spawned.at(-1)!.env.KORY_RUN_ANCHOR_ID, "fresh tile").toBe(RUN_ANCHOR);
  expect(spawned.at(-1)!.env.KORY_FORKED_FROM, "a fresh spawn forks nothing").toBe("");
  svc.create({});
  expect(spawned.at(-1)!.env.KORY_RUN_ANCHOR_ID, "second tile of the same run").toBe(RUN_ANCHOR);

  const projDir = join(home, ".claude", "projects", encodeProjectDir(cwd));
  mkdirSync(projDir, { recursive: true });
  const previous = first.sessionId;
  writeFileSync(join(projDir, `${previous}.jsonl`), "{}\n");
  spawned.filter((p) => p.env.CLAUDE_PEERS_DESK_SESSION === first.id).at(-1)!.exit(1);
  await svc.restart(first.id);
  expect(lastLine(), "restart took the resume path").toContain("--fork-session");
  expect(spawned.at(-1)!.env.KORY_FORKED_FROM, "the resumed spawn names the session it forks").toBe(previous);
  expect(spawned.at(-1)!.env.KORY_RUN_ANCHOR_ID, "the resumed tile keeps the run anchor").toBe(RUN_ANCHOR);
});

test("an inherited fork label never reaches a fresh tile", () => {
  const inherited = process.env.KORY_FORKED_FROM;
  process.env.KORY_FORKED_FROM = "11111111-1111-4111-8111-111111111111";
  try {
    const { svc } = setup({ runAnchorId: RUN_ANCHOR });
    svc.create({});
    expect(spawned.at(-1)!.env.KORY_FORKED_FROM).toBe("");
  } finally {
    if (inherited === undefined) delete process.env.KORY_FORKED_FROM;
    else process.env.KORY_FORKED_FROM = inherited;
  }
});

test("index mints the run anchor apart from the approval run id and hands it to SessionService", () => {
  const source = readFileSync(join(import.meta.dir, "..", "desktop", "src", "main", "index.ts"), "utf8");
  expect(source, "the anchor is a fresh uuid of its own").toMatch(/^const runAnchorId = randomUUID\(\)$/m);
  const constructAnchor = "new SessionService(";
  const constructAt = source.indexOf(constructAnchor);
  expect(constructAt, "index.ts must create the SessionService").toBeGreaterThanOrEqual(0);
  const args = extractParenBody(source, constructAt + constructAnchor.length - 1, true);
  expect(args.trimEnd().endsWith("runAnchorId"), "the run anchor is the last SessionService argument").toBe(true);
  expect(args, "the approval run id never reaches the SessionService constructor").not.toContain("approvalRunId");
});

test("a sandbox restart cleans its prior tile process before replacement spawn", async () => {
  const { svc } = setup();
  const calls: string[] = [];
  let releaseCleanup: () => void = () => {};
  const cleanupDone = new Promise<void>((resolve) => {
    releaseCleanup = resolve;
  });
  svc.setSandboxProvider(
    () => ({
      wrap: (tileId: string) => {
        calls.push(`spawn:${tileId}`);
        return "docker exec sandbox";
      },
      cleanup: (tileId: string) => {
        calls.push(`cleanup:${tileId}`);
        return cleanupDone;
      }
    }),
    undefined,
    () => "/sandbox-peers"
  );

  const rt = svc.create({});
  expect(calls).toEqual([`spawn:${rt.id}`]);
  spawned.at(-1)!.exit(1);
  expect(calls).toEqual([`spawn:${rt.id}`, `cleanup:${rt.id}`]);

  const restarting = svc.restart(rt.id);
  expect(calls).toEqual([`spawn:${rt.id}`, `cleanup:${rt.id}`]);
  expect(spawned).toHaveLength(1);

  releaseCleanup();
  await restarting;
  expect(calls).toEqual([`spawn:${rt.id}`, `cleanup:${rt.id}`, `spawn:${rt.id}`]);
  expect(spawned).toHaveLength(2);
});

test("concurrent sandbox restarts share one operation and replacement spawn", async () => {
  const { svc } = setup();
  const calls: string[] = [];
  let releaseCleanup: () => void = () => {};
  const cleanupDone = new Promise<void>((resolve) => {
    releaseCleanup = resolve;
  });
  svc.setSandboxProvider(
    () => ({
      wrap: (tileId: string) => {
        calls.push(`spawn:${tileId}`);
        return "docker exec sandbox";
      },
      cleanup: (tileId: string) => {
        calls.push(`cleanup:${tileId}`);
        return cleanupDone;
      }
    }),
    undefined,
    () => "/sandbox-peers"
  );

  const rt = svc.create({});
  spawned.at(-1)!.exit(1);
  const first = svc.restart(rt.id);
  const second = svc.restart(rt.id);

  expect(first, "concurrent callers receive the same restart operation").toBe(second);
  expect(calls).toEqual([`spawn:${rt.id}`, `cleanup:${rt.id}`]);
  releaseCleanup();
  await first;
  expect(calls).toEqual([`spawn:${rt.id}`, `cleanup:${rt.id}`, `spawn:${rt.id}`]);
  expect(spawned).toHaveLength(2);
});

test("concurrent supervisor restarts share one replacement spawn", async () => {
  const { svc } = setup();
  const rt = svc.create({ supervisor: true } as never);
  spawned.at(-1)!.exit(1);
  const first = svc.restart(rt.id);
  const second = svc.restart(rt.id);

  expect(first, "concurrent callers receive the same restart operation").toBe(second);
  await first;
  expect(spawned).toHaveLength(2);
});

test("restart does not spawn after removing its tile during cleanup", async () => {
  const { svc } = setup();
  let releaseCleanup: () => void = () => {};
  const cleanupDone = new Promise<void>((resolve) => {
    releaseCleanup = resolve;
  });
  svc.setSandboxProvider(
    () => ({ wrap: () => "docker exec sandbox", cleanup: () => cleanupDone }),
    undefined,
    () => "/sandbox-peers"
  );

  const rt = svc.create({});
  spawned.at(-1)!.exit(1);
  const restarting = svc.restart(rt.id);
  await svc.remove(rt.id);
  releaseCleanup();
  await expect(restarting).rejects.toThrow("session removed or replaced during restart");

  expect(spawned).toHaveLength(1);
});

test("restart does not spawn after closing all tiles during cleanup", async () => {
  const { svc } = setup();
  let releaseCleanup: () => void = () => {};
  const cleanupDone = new Promise<void>((resolve) => {
    releaseCleanup = resolve;
  });
  svc.setSandboxProvider(
    () => ({ wrap: () => "docker exec sandbox", cleanup: () => cleanupDone }),
    undefined,
    () => "/sandbox-peers"
  );

  const rt = svc.create({});
  spawned.at(-1)!.exit(1);
  const restarting = svc.restart(rt.id);
  svc.closeAll();
  releaseCleanup();
  await expect(restarting).rejects.toThrow("session removed or replaced during restart");

  expect(spawned).toHaveLength(1);
});

test("restart does not spawn after restoring a replacement session list during cleanup", async () => {
  const { svc } = setup();
  let releaseCleanup: () => void = () => {};
  const cleanupDone = new Promise<void>((resolve) => {
    releaseCleanup = resolve;
  });
  svc.setSandboxProvider(
    () => ({ wrap: () => "docker exec sandbox", cleanup: () => cleanupDone }),
    undefined,
    () => "/sandbox-peers"
  );

  const rt = svc.create({});
  spawned.at(-1)!.exit(1);
  const restarting = svc.restart(rt.id);
  svc.restoreFrom(svc.captureSessions());
  expect(spawned).toHaveLength(2);
  releaseCleanup();
  await expect(restarting).rejects.toThrow("session removed or replaced during restart");

  expect(spawned).toHaveLength(2);
});

test("a sandbox tile cleans its process group after a non-zero PTY exit", async () => {
  const { svc } = setup();
  const calls: string[] = [];
  svc.setSandboxProvider(
    () => ({
      wrap: (tileId: string) => {
        calls.push(`spawn:${tileId}`);
        return "docker exec sandbox";
      },
      cleanup: (tileId: string) => {
        calls.push(`cleanup:${tileId}`);
        return Promise.resolve();
      }
    }),
    undefined,
    () => "/sandbox-peers"
  );

  const rt = svc.create({});
  spawned.at(-1)!.exit(1);
  await Promise.resolve();
  expect(calls).toEqual([`spawn:${rt.id}`, `cleanup:${rt.id}`]);
});

test("a sandbox tile cleans its process group after a zero PTY exit", async () => {
  const { svc } = setup();
  const calls: string[] = [];
  svc.setSandboxProvider(
    () => ({
      wrap: (tileId: string) => {
        calls.push(`spawn:${tileId}`);
        return "docker exec sandbox";
      },
      cleanup: (tileId: string) => {
        calls.push(`cleanup:${tileId}`);
        return Promise.resolve();
      }
    }),
    undefined,
    () => "/sandbox-peers"
  );

  const rt = svc.create({});
  spawned.at(-1)!.exit(0);
  await Promise.resolve();
  expect(calls).toEqual([`spawn:${rt.id}`, `cleanup:${rt.id}`]);
});

test("removing a sandbox tile cleans its process group", async () => {
  const { svc } = setup();
  const calls: string[] = [];
  svc.setSandboxProvider(
    () => ({
      wrap: (tileId: string) => {
        calls.push(`spawn:${tileId}`);
        return "docker exec sandbox";
      },
      cleanup: (tileId: string) => {
        calls.push(`cleanup:${tileId}`);
        return Promise.resolve();
      }
    }),
    undefined,
    () => "/sandbox-peers"
  );

  const rt = svc.create({});
  const runtime = svc as unknown as { runtime: Map<string, { needsAttention: boolean }> };
  runtime.runtime.get(rt.id)!.needsAttention = true;
  await svc.remove(rt.id);
  expect(calls).toEqual([`spawn:${rt.id}`, `cleanup:${rt.id}`]);
});

test("replacing sessions cleans outgoing sandbox tiles", async () => {
  const { svc } = setup();
  const calls: string[] = [];
  svc.setSandboxProvider(
    () => ({
      wrap: (tileId: string) => {
        calls.push(`spawn:${tileId}`);
        return "docker exec sandbox";
      },
      cleanup: (tileId: string) => {
        calls.push(`cleanup:${tileId}`);
        return Promise.resolve();
      }
    }),
    undefined,
    () => "/sandbox-peers"
  );

  const rt = svc.create({});
  svc.restoreFrom([]);
  await Promise.resolve();
  expect(calls).toEqual([`spawn:${rt.id}`, `cleanup:${rt.id}`]);
});

test("closing all sessions cleans sandbox tiles", async () => {
  const { svc } = setup();
  const calls: string[] = [];
  svc.setSandboxProvider(
    () => ({
      wrap: (tileId: string) => {
        calls.push(`spawn:${tileId}`);
        return "docker exec sandbox";
      },
      cleanup: (tileId: string) => {
        calls.push(`cleanup:${tileId}`);
        return Promise.resolve();
      }
    }),
    undefined,
    () => "/sandbox-peers"
  );

  const rt = svc.create({});
  svc.closeAll();
  await Promise.resolve();
  expect(calls).toEqual([`spawn:${rt.id}`, `cleanup:${rt.id}`]);
});

test("host-side and supervisor tiles never invoke sandbox cleanup", async () => {
  const { svc } = setup();
  const calls: string[] = [];
  let sandboxActive = false;
  svc.setSandboxProvider(
    () => {
      if (!sandboxActive) return null;
      return {
        wrap: (tileId: string) => {
          calls.push(`spawn:${tileId}`);
          return "docker exec sandbox";
        },
        cleanup: (tileId: string) => {
          calls.push(`cleanup:${tileId}`);
          return Promise.resolve();
        }
      };
    },
    undefined,
    () => "/sandbox-peers"
  );

  const hostTile = svc.create({});
  spawned.at(-1)!.exit(1);
  await Promise.resolve();
  sandboxActive = true;
  const supervisor = svc.create({ supervisor: true } as never);
  spawned.at(-1)!.exit(1);
  await Promise.resolve();

  expect(hostTile.supervisor).toBeFalsy();
  expect(supervisor.supervisor).toBeTruthy();
  expect(calls).toEqual([]);
});

test("poll: model A then B reach the broadcast; a report older than the spawn is ignored", () => {
  const { svc, broadcasts, peersDir } = setup();
  const rt = svc.create({});
  const modelOf = (): string | null => broadcasts.at(-1)!.find((s) => s.id === rt.id)!.liveStatus?.model ?? null;

  writeStatus(peersDir, rt.id, "Stale", 1000);
  const before = broadcasts.length;
  poll(svc);
  expect(broadcasts.length, "a pre-spawn report changes nothing").toBe(before);
  expect(svc.list()[0].liveStatus, "pre-spawn report not shown").toBeNull();

  writeStatus(peersDir, rt.id, "Opus", Date.now() + 1);
  poll(svc);
  expect(modelOf(), "first report broadcast").toBe("Opus");

  writeStatus(peersDir, rt.id, "Sonnet", Date.now() + 2);
  poll(svc);
  expect(modelOf(), "a /model switch reaches the broadcast").toBe("Sonnet");
});

test("poll: an unchanged report refreshes the observation instant without a broadcast, and never moves it backwards", () => {
  const { svc, broadcasts, peersDir } = setup();
  const rt = svc.create({});
  const atOf = (): number | undefined => svc.list().find((s) => s.id === rt.id)!.liveStatus?.at;

  const first = Date.now() + 1000;
  writeStatus(peersDir, rt.id, "Opus", first);
  poll(svc);
  expect(atOf()).toBe(first);

  const before = broadcasts.length;
  writeStatus(peersDir, rt.id, "Opus", first + 5000);
  poll(svc);
  expect(atOf(), "same values, newer report: the instant follows the observation").toBe(first + 5000);
  expect(broadcasts.length, "the refresh is not broadcast to the renderers").toBe(before);

  writeStatus(peersDir, rt.id, "Opus", first + 2000);
  poll(svc);
  expect(atOf(), "an older report never moves the instant back").toBe(first + 5000);
});

test("poll: a token count that moves under the same displayed values is kept without a broadcast", () => {
  const { svc, broadcasts, peersDir } = setup();
  const rt = svc.create({});
  const tokensOf = (): number | null | undefined => svc.list().find((s) => s.id === rt.id)!.liveStatus?.contextTokens;

  const first = Date.now() + 1000;
  writeStatus(peersDir, rt.id, "Opus", first, 20000);
  poll(svc);
  expect(tokensOf()).toBe(20000);

  const before = broadcasts.length;
  writeStatus(peersDir, rt.id, "Opus", first + 5000, 20900);
  poll(svc);
  expect(tokensOf(), "the count follows the newer report").toBe(20900);
  expect(broadcasts.length, "a count no view shows is not broadcast").toBe(before);

  writeStatus(peersDir, rt.id, "Opus", first + 2000, 18000);
  poll(svc);
  expect(tokensOf(), "an older report never moves the count back").toBe(20900);
});

test("the status file is removed when the tile is closed for good", async () => {
  const { svc, peersDir } = setup();
  const rt = svc.create({});
  writeStatus(peersDir, rt.id, "Opus", Date.now() + 1);
  writeFileSync(join(peersDir, `desk-statusline-cache-${rt.id}.json`), "{}");
  spawned.at(-1)!.exit(0); // clean /exit auto-closes the tile
  expect(existsSync(join(peersDir, `desk-status-${rt.id}.json`)), "clean exit leaves no status file").toBe(false);
  expect(existsSync(join(peersDir, `desk-statusline-cache-${rt.id}.json`)), "clean exit leaves no statusLine cache").toBe(false);

  const rt2 = svc.create({});
  writeStatus(peersDir, rt2.id, "Opus", Date.now() + 1);
  spawned.at(-1)!.exit(1); // crashed: stays as a dead tile
  writeFileSync(join(peersDir, `desk-statusline-cache-${rt2.id}.json`), "{}");
  await svc.remove(rt2.id);
  expect(existsSync(join(peersDir, `desk-status-${rt2.id}.json`)), "remove leaves no status file").toBe(false);
  expect(existsSync(join(peersDir, `desk-statusline-cache-${rt2.id}.json`)), "remove leaves no statusLine cache").toBe(false);
});

test("silent statusLine: reported once per spawn after the grace period, never once a report arrived", () => {
  const errors: string[] = [];
  onDeckError((_scope, text) => errors.push(text));
  const { svc, peersDir } = setup();
  const runtime = (svc as unknown as { runtime: Map<string, { spawnedAt: number }> }).runtime;
  const silent = (): string[] => errors.filter((e) => e.includes("no statusLine report"));

  const quiet = svc.create({ name: "quiet" });
  poll(svc);
  expect(silent(), "no warning inside the grace period").toEqual([]);
  runtime.get(quiet.id)!.spawnedAt = Date.now() - STATUS_SILENCE_MS - 1;
  poll(svc);
  poll(svc);
  expect(silent().length, "warned exactly once for the silent spawn").toBe(1);
  expect(silent()[0], "names the tile and the likely causes").toContain('"quiet"');
  expect(silent()[0], "names the likely causes").toContain("disableAllHooks");

  const talking = svc.create({ name: "talking" });
  writeStatus(peersDir, talking.id, "Opus", Date.now() + 1);
  poll(svc);
  runtime.get(talking.id)!.spawnedAt = Date.now() - STATUS_SILENCE_MS - 1;
  poll(svc);
  expect(silent().filter((e) => e.includes('"talking"')), "a tile that reported is never flagged").toEqual([]);

  const shell = svc.create({ name: "shell", command: "bash" });
  runtime.get(shell.id)!.spawnedAt = Date.now() - STATUS_SILENCE_MS - 1;
  poll(svc);
  expect(silent().filter((e) => e.includes('"shell"')), "a tile without --settings is never flagged").toEqual([]);
});

test("returning undefined for liveStatusLine off still passes tile settings", () => {
  const { svc, peersDir } = setup({ liveStatusLine: false, hostTelemetry: true, pluginDirs: () => ["/plugins/deck-plugin"] });
  const runtime = svc.create({});

  expect(hostSettings()).toBe(BASE_SETTINGS);
  expect(spawned.at(-1)!.env.KORY_STATUS_FALLBACK).not.toBe("1");
  writeStatus(peersDir, runtime.id, "Opus", Date.now() + 1);
  poll(svc);
  expect(svc.list().find((session) => session.id === runtime.id)!.liveStatus?.model).toBe("Opus");
});

test("removing the liveStatusLine keeps tile settings on fresh, supervisor, and resume spawns", async () => {
  const { svc, peersDir, home, cwd } = setup({ liveStatusLine: false });
  const rt = svc.create({});
  expect(hostSettings(), "fresh spawn carries tile settings without the Deck statusLine").toBe(BASE_SETTINGS);
  svc.create({ supervisor: true } as never);
  expect(hostSettings(), "supervisor spawn carries tile settings without the Deck statusLine").toBe(BASE_SETTINGS);
  writeStatus(peersDir, rt.id, "Opus", Date.now() + 1);
  poll(svc);
  expect(svc.list().find((s) => s.id === rt.id)!.liveStatus, "no statusLine installed: liveStatus stays null").toBeNull();

  const projDir = join(home, ".claude", "projects", encodeProjectDir(cwd));
  mkdirSync(projDir, { recursive: true });
  writeFileSync(join(projDir, `${rt.sessionId}.jsonl`), "{}\n");
  spawned.find((p) => p.args.join(" ").includes(rt.sessionId))!.exit(1);
  await svc.restart(rt.id);
  expect(lastLine(), "resume path taken").toContain("--fork-session");
  expect(hostSettings(), "resume spawn carries tile settings without the Deck statusLine").toBe(BASE_SETTINGS);
});

test("liveStatusLine explicitly on behaves as the default", () => {
  const { svc } = setup({ liveStatusLine: true });
  svc.create({});
  expect(hostSettings(), "flag passed when the setting is on").toBe(TILE_SETTINGS);
});

test("silent statusLine: no warning while the tile waits on the operator; clock restarts when it stops", () => {
  const errors: string[] = [];
  onDeckError((_scope, text) => errors.push(text));
  const { svc } = setup();
  const internals = svc as unknown as {
    runtime: Map<string, { spawnedAt: number; liveStatusAttentionAt: number }>;
    attentionDetector: { emit(ev: string, e: unknown): void };
  };
  const silent = (): string[] => errors.filter((e) => e.includes("no statusLine report") && e.includes('"trusting"'));

  const rt = svc.create({ name: "trusting" });
  internals.runtime.get(rt.id)!.spawnedAt = Date.now() - 3 * STATUS_SILENCE_MS;
  const trustCapture: Array<{ data: string }> = JSON.parse(
    readFileSync(join(import.meta.dir, "pty-harness", "fixtures", "trust-dialog-quick-safety-check.json"), "utf-8"),
  );
  const pty = spawned.at(-1)!;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const timers: Array<{ callback: () => void; delayMs: number; cleared: boolean }> = [];
  globalThis.setTimeout = ((callback: () => void, delayMs?: number) => {
    const timer = { callback, delayMs: delayMs ?? 0, cleared: false };
    timers.push(timer);
    return timer;
  }) as unknown as typeof globalThis.setTimeout;
  globalThis.clearTimeout = ((timer: { cleared?: boolean }) => {
    timer.cleared = true;
  }) as unknown as typeof globalThis.clearTimeout;
  try {
    for (const c of trustCapture.slice(0, 4)) pty.output(c.data);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
  const confirmation = timers.find((timer) => timer.delayMs === ATTENTION_CONFIRMATION_DELAY_MS);
  expect(confirmation, "the real trust dialog schedules attention confirmation").toBeDefined();
  confirmation!.callback();
  expect(svc.list().find((s) => s.id === rt.id)!.needsAttention, "the real trust dialog bytes raise attention after confirmation").toBe(true);
  poll(svc);
  expect(silent(), "trust dialog on screen: no warning though the spawn is old").toEqual([]);
  internals.runtime.get(rt.id)!.liveStatusAttentionAt = Date.now() - 2 * STATUS_SILENCE_MS;
  poll(svc);
  expect(silent(), "dialog still on screen minutes later: no warning").toEqual([]);

  internals.attentionDetector.emit("attention", { id: rt.id, waiting: false });
  poll(svc);
  expect(silent(), "attention just cleared: the 60 s clock restarts").toEqual([]);

  internals.runtime.get(rt.id)!.liveStatusAttentionAt = Date.now() - STATUS_SILENCE_MS - 1;
  poll(svc);
  poll(svc);
  expect(silent().length, "silent 60 s after the attention cleared: warned exactly once").toBe(1);

  internals.attentionDetector.emit("attention", { id: rt.id, waiting: true });
  internals.attentionDetector.emit("attention", { id: rt.id, waiting: false });
  internals.runtime.get(rt.id)!.liveStatusAttentionAt = Date.now() - STATUS_SILENCE_MS - 1;
  poll(svc);
  expect(silent().length, "still at most once per spawn").toBe(1);
});

test("start and restore sweep old status leftovers of unknown tiles, keep fresh foreign and own files", () => {
  const { svc, peersDir } = setup();
  mkdirSync(peersDir, { recursive: true });
  const old = (Date.now() - STALE_STATUS_FILE_MS - 60_000) / 1000;
  const put = (name: string, mtimeS?: number): string => {
    const p = join(peersDir, name);
    writeFileSync(p, "{}");
    if (mtimeS !== undefined) utimesSync(p, mtimeS, mtimeS);
    return p;
  };
  const oldForeign = put("desk-status-gone-tile.json", old);
  const oldForeignCache = put("desk-statusline-cache-gone-tile.json.77.tmp", old);
  const freshForeign = put("desk-status-other-deck-tile.json");
  svc.start();
  expect(existsSync(oldForeign), "old foreign status file swept at start").toBe(false);
  expect(existsSync(oldForeignCache), "old foreign cache temp swept at start").toBe(false);
  expect(existsSync(freshForeign), "fresh foreign file (another live Deck) kept").toBe(true);

  const restored = { ...svc.create({ name: "r" }), id: "restored-tile" };
  const ownOld = put("desk-statusline-cache-restored-tile.json", old);
  const oldForeign2 = put("desk-statusline-cache-gone-2.json", old);
  svc.restoreFrom([restored as never]);
  expect(existsSync(oldForeign2), "old foreign cache swept at restore").toBe(false);
  expect(existsSync(ownOld), "a restored tile's own file is never swept").toBe(true);
});

test("a raise whose dialog the tile's own xterm screen no longer shows is dropped at the deadline, then lands once it is painted again", async () => {
  const { svc } = setup();
  const internals = svc as unknown as {
    attentionDetector: { setTimer: unknown; clearTimer: unknown };
    screenGuard: { read(id: string): { status: string; reason?: string } };
  };
  const planned: Array<{ callback: () => void; dueAt: number; cleared: boolean }> = [];
  let now = 0;
  internals.attentionDetector.setTimer = (callback: () => void, delayMs: number) => {
    const timer = { callback, dueAt: now + delayMs, cleared: false };
    planned.push(timer);
    return timer;
  };
  internals.attentionDetector.clearTimer = (timer: { cleared: boolean }) => {
    timer.cleared = true;
  };
  const advanceTo = (target: number): void => {
    for (;;) {
      const due = planned.filter((t) => !t.cleared && t.dueAt <= target).sort((a, b) => a.dueAt - b.dueAt)[0];
      if (!due) break;
      now = due.dueAt;
      due.cleared = true;
      due.callback();
    }
    now = target;
  };
  const settled = async (id: string): Promise<void> => {
    const until = Date.now() + 2000;
    while (internals.screenGuard.read(id).status !== "ready" && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
    expect(internals.screenGuard.read(id), "the tile screen settles").toEqual(expect.objectContaining({ status: "ready" }));
  };

  const raised: unknown[] = [];
  svc.on("attention", (e: unknown) => raised.push(e));
  const rt = svc.create({ name: "erased-dialog" });
  const pty = spawned.at(-1)!;
  const dialog: Array<{ data: string }> = JSON.parse(
    readFileSync(join(import.meta.dir, "pty-harness", "fixtures", "trust-dialog-quick-safety-check.json"), "utf-8"),
  ).slice(0, 4);
  const esc = String.fromCharCode(27);

  // The witness stamps its reads with Date.now: the virtual deadline must move it too.
  const realNow = Date.now;
  const clockSpy = spyOn(Date, "now").mockImplementation(() => realNow() + now);
  try {
    for (const c of dialog) pty.output(c.data);
    pty.output(`${esc}[2J${esc}[H`);
    await settled(rt.id);
    advanceTo(ATTENTION_CONFIRMATION_DELAY_MS);
    expect(raised, "the stream still holds the dialog but the screen is blank: vetoed").toEqual([]);

    for (const c of dialog) pty.output(c.data);
    await settled(rt.id);
    advanceTo(2 * ATTENTION_CONFIRMATION_DELAY_MS);
    expect(raised, "the screen shows the dialog again: raised").toEqual([{ id: rt.id, waiting: true }]);
  } finally {
    clockSpy.mockRestore();
  }
});

test("a tile no renderer has resized reads a screen laid out on the grid its PTY was spawned with", async () => {
  const { svc } = setup();
  const rt = svc.create({ name: "never-shown" });
  const pty = spawned.at(-1)!;
  const overflow = 5;
  pty.output("x".repeat(pty.cols + overflow));
  const until = Date.now() + 2000;
  while (svc.screenRead(rt.id).status !== "ready" && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
  const read = svc.screenRead(rt.id);
  if (read.status !== "ready") throw new Error(`the never-resized tile screen is not readable: ${read.reason}`);
  expect(
    [read.snapshot.cols, read.snapshot.rows],
    "the guard grid of a tile that never got a ptyResize is the grid its PTY runs at",
  ).toEqual([pty.cols, pty.rows]);
  expect(
    [read.snapshot.lines[0]!.length, read.snapshot.lines[1]],
    "a row wraps at the PTY width, as the CLI drew it for that width",
  ).toEqual([pty.cols, "x".repeat(overflow)]);
});

const recorded = (svc: InstanceType<typeof SessionService>, id: string): string | undefined =>
  svc.ptyReplay(id, 0, 0)?.segments.map((segment) => segment.data).join("");

test("a tile's output is recorded from its spawn, survives a crash, is emptied by a restart and goes with the tile", async () => {
  const { svc } = setup();
  const tile = svc.create({});
  spawned.at(-1)!.output("first\n");
  expect(svc.ptyReplay(tile.id, 0, 0)!.segments).toEqual([{ cols: 80, rows: 24, data: "first\n" }]);
  const markedExited = spyOn(PtyReplayRing.prototype, "exited");
  spawned.at(-1)!.exit(1);
  expect(markedExited.mock.calls, "the record of a crashed tile is the first to give way").toEqual([[tile.id]]);
  markedExited.mockRestore();
  expect(recorded(svc, tile.id), "a crashed tile stays on screen with its output").toBe("first\n");
  await svc.restart(tile.id);
  spawned.at(-1)!.output("second\n");
  expect(recorded(svc, tile.id)).toBe("second\n");
  spawned.at(-1)!.exit(0);
  expect(svc.ptyReplay(tile.id, 0, 0)).toBeNull();
});

test("closing every tile leaves no record behind", () => {
  const { svc } = setup();
  const tile = svc.create({});
  spawned.at(-1)!.output("first\n");
  svc.closeAll();
  expect(svc.ptyReplay(tile.id, 0, 0)).toBeNull();
});

test("a utility terminal is not recorded", () => {
  const { svc, cwd } = setup();
  svc.spawnUtility("sandbox-auth", cwd, { command: "claude", shell: "/bin/sh", interactive: false });
  spawned.at(-1)!.output("sign-in url\n");
  expect(svc.ptyReplay("sandbox-auth", 0, 0)).toBeNull();
});

test("a utility terminal is told from a tile while it lives, and stops being one when it exits or is killed", () => {
  const { svc, cwd } = setup();
  const tile = svc.create({});
  const utility = { command: "claude", shell: "/bin/sh", interactive: false };
  expect(svc.isUtilityPty(tile.id)).toBe(false);
  svc.spawnUtility("sandbox-auth", cwd, utility);
  expect(svc.isUtilityPty("sandbox-auth")).toBe(true);
  expect(svc.isUtilityPty(tile.id), "a tile is not a utility terminal").toBe(false);
  spawned.at(-1)!.exit(0);
  expect(svc.isUtilityPty("sandbox-auth"), "it exited by itself").toBe(false);
  svc.spawnUtility("sandbox-auth", cwd, utility);
  expect(svc.isUtilityPty("sandbox-auth"), "a respawn under the same id is one again").toBe(true);
  svc.killUtility("sandbox-auth");
  expect(svc.isUtilityPty("sandbox-auth"), "it was killed").toBe(false);
});

const MAIN_TURN_DONE = { kind: "turn.complete", turnId: "turn-0", reason: "answer", isAborted: false } as const;

test("a sequence waits before typing step 1 when the tile's last turn left background tasks", async () => {
  const tile = servedTile();
  const writes = typing(tile.svc);
  signalsOf(tile)({ ...MAIN_TURN_DONE, backgroundTasks: 2 });
  const journal: string[] = [];
  const handle = tile.svc.runSequence(tile.tile.id, { moment: "start", steps: [SKILL_STEP] }, (line) => journal.push(line));
  await settle();
  expect(writes, "nothing is typed while 2 tasks run").toEqual([]);
  expect(journal).toContain(`sequence on tile ${tile.tile.id}: step 1 waits for background tasks (2)`);

  expect(tile.svc.overrideQuiescence(tile.tile.id)).toBe(true);
  await settle();
  expect(writes.join("")).toContain(`/${SKILL_STEP.command} kory-step:`);
  tile.svc.cancelSequence(tile.tile.id);
  await reachedWithin(handle.result, "the cancelled sequence", 1500);
});

test("a sequence types step 1 at once when the tile's last turn left no background task", async () => {
  const tile = servedTile();
  const writes = typing(tile.svc);
  signalsOf(tile)({ ...MAIN_TURN_DONE, backgroundTasks: 0 });
  const handle = tile.run();
  await settle();
  expect(writes.join("")).toContain(`/${SKILL_STEP.command} kory-step:`);
  tile.svc.cancelSequence(tile.tile.id);
  await reachedWithin(handle.result, "the cancelled sequence", 1500);
});

test("a restarted tile does not inherit the background tasks its previous PTY left", async () => {
  const tile = servedTile();
  signalsOf(tile)({ ...MAIN_TURN_DONE, backgroundTasks: 2 });
  spawned.at(-1)!.exit(1);
  await tile.svc.restart(tile.tile.id);
  const writes = typing(tile.svc);
  const handle = tile.run();
  await settle();
  expect(writes.join("")).toContain(`/${SKILL_STEP.command} kory-step:`);
  tile.svc.cancelSequence(tile.tile.id);
  await reachedWithin(handle.result, "the cancelled sequence", 1500);
});

test("two sequences on one tile share its single server subscription", async () => {
  const tile = servedTile();
  typing(tile.svc);
  for (let run = 0; run < 2; run++) {
    const handle = tile.run();
    await settle();
    tile.svc.cancelSequence(tile.tile.id);
    await reachedWithin(handle.result, "the cancelled sequence", 1500);
  }
  expect(tile.server.subscribed).toEqual([tile.tile.id]);
});

test("the tile's server subscription ends when the tile is removed", async () => {
  const tile = servedTile();
  spawned.at(-1)!.exit(1);
  await tile.svc.remove(tile.tile.id);
  expect(tile.server.unsubscribed).toEqual([tile.tile.id]);
});

test("the tile's server subscription ends when its PTY exits cleanly and the tile disappears", () => {
  const tile = servedTile();
  spawned.at(-1)!.exit(0);
  expect(tile.server.unsubscribed).toEqual([tile.tile.id]);
});

test("a tile's feed is replaced, and the old subscription ended, when the server changes", () => {
  const tile = servedTile();
  const next = signalServer();
  tile.svc.setTurnSignalSubscribe(next.subscribe);
  tile.svc.setTurnSignalUrl(OTHER_URL);
  spawned.at(-1)!.exit(1);
  return tile.svc.restart(tile.tile.id).then(() => {
    expect(tile.server.unsubscribed).toEqual([tile.tile.id]);
    expect(next.subscribed).toEqual([tile.tile.id]);
  });
});

test("a server that refuses the tile's subscription leaves the tile spawned, reports it, and stops the sequence untyped", async () => {
  const errors: Array<[string, string]> = [];
  onDeckError((scope, text) => errors.push([scope, text]));
  try {
    const { svc } = setup(SERVED);
    svc.setTurnSignalUrl(TURN_URL);
    svc.setTurnSignalSubscribe(() => {
      throw new Error("tile already has a listener");
    });
    const tile = svc.create({});
    expect(spawned).not.toHaveLength(0);
    const result = await reachedWithin(svc.runSequence(tile.id, { moment: "start", steps: [SKILL_STEP] }, () => {}).result, "the sequence", 1500);
    expect(result).toMatchObject({ status: "interrupted", step: 0, typed: false, reason: "revoked" });
    expect(errors.some(([scope, text]) => scope === "session" && text.includes("no turn signal subscription for tile"))).toBe(true);
  } finally {
    onDeckError(() => {});
  }
});

const feedCount = (svc: InstanceType<typeof SessionService>): number => (svc as unknown as { tileFeeds: Map<string, unknown> }).tileFeeds.size;

test("closeAll ends the feed and the server subscription of every tile", () => {
  const tile = servedTile();
  const second = tile.svc.create({});
  expect(feedCount(tile.svc)).toBe(2);
  tile.svc.closeAll();
  expect([...tile.server.unsubscribed].sort()).toEqual([tile.tile.id, second.id].sort());
  expect(feedCount(tile.svc)).toBe(0);
});

test("stop ends the feed and the server subscription of every tile", () => {
  const tile = servedTile();
  const second = tile.svc.create({});
  tile.svc.stop();
  expect([...tile.server.unsubscribed].sort()).toEqual([tile.tile.id, second.id].sort());
  expect(feedCount(tile.svc)).toBe(0);
});

test("restoreFrom ends the feed of every previous tile and gives a restored tile with a new id one feed", () => {
  const tile = servedTile();
  tile.svc.restoreFrom(tile.svc.captureSessions().map((def) => ({ ...def, id: "restored-tile" })));
  expect(tile.server.unsubscribed).toEqual([tile.tile.id]);
  expect(tile.server.subscribed).toEqual([tile.tile.id, "restored-tile"]);
  expect(feedCount(tile.svc)).toBe(1);
});

test("restoreFrom with the same id subscribes the tile once more after one unsubscription", () => {
  const tile = servedTile();
  tile.svc.restoreFrom(tile.svc.captureSessions());
  expect(tile.server.unsubscribed).toEqual([tile.tile.id]);
  expect(tile.server.subscribed).toEqual([tile.tile.id, tile.tile.id]);
  expect(feedCount(tile.svc)).toBe(1);
});

test("a new subscribe function on the same URL replaces the feed before the sequence reads its background count", async () => {
  const tile = servedTile();
  const writes = typing(tile.svc);
  signalsOf(tile)({ ...MAIN_TURN_DONE, backgroundTasks: 2 });
  tile.svc.setTurnSignalSubscribe(signalServer().subscribe);
  const handle = tile.run();
  await settle();
  expect(writes.join("")).toContain(`/${SKILL_STEP.command} kory-step:`);
  tile.svc.cancelSequence(tile.tile.id);
  await reachedWithin(handle.result, "the cancelled sequence", 1500);
});

test("a sequence types step 1 without an override once a main turn follows a sub-agent turn and reports no background task", async () => {
  const tile = servedTile();
  const writes = typing(tile.svc);
  const send = signalsOf(tile);
  send({ ...MAIN_TURN_DONE, backgroundTasks: 1 });
  send({ ...MAIN_TURN_DONE, turnId: "turn-sub", agentId: "agent-1" });
  send({ ...MAIN_TURN_DONE, turnId: "turn-1", backgroundTasks: 0 });
  const handle = tile.run();
  await settle();
  expect(writes.join("")).toContain(`/${SKILL_STEP.command} kory-step:`);
  tile.svc.cancelSequence(tile.tile.id);
  await reachedWithin(handle.result, "the cancelled sequence", 1500);
});

const LEAD_CREATE = { lead: true } as const;
const LEAD_TOOLS = { hasDeckLeadTools: true } as const;
const CONFIGURED_ARG = "marker-arg";

function skillsDir(commands: { start?: string[]; end?: string[]; stop?: string[] } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "kory-skills-state-"));
  tmpDirs.push(dir);
  writeSessionSkills(dir, {
    version: 3,
    addendum: { start: "", end: "", stop: "" },
    storage: { mode: "kory", instructions: "" },
    commands: { start: [], end: [], stop: [], ...commands },
  });
  return dir;
}

function leadTile(commands: { start?: string[]; end?: string[]; stop?: string[] } = {}) {
  const { svc } = setup(SERVED);
  svc.setTurnSignalUrl(TURN_URL);
  const server = signalServer();
  svc.setTurnSignalSubscribe(server.subscribe);
  const journal: string[] = [];
  svc.setSequenceJournal((line) => journal.push(line));
  svc.setSessionSkillsStateDir(skillsDir(commands));
  const views: unknown[] = [];
  svc.on("sequence", (view) => views.push({ ...view }));
  const tile = svc.create(LEAD_CREATE, LEAD_TOOLS);
  const writes = typing(svc);
  return { svc, server, journal, tile, views, writes };
}

function leadSignals(lead: ReturnType<typeof leadTile>) {
  const generation = lead.svc.turnSignalTiles()[0]!.generation;
  let seq = 0;
  return (signal: Record<string, unknown>): void =>
    lead.server.listeners.at(-1)!({ type: "signal", signal: { ...signal, seq: ++seq }, loadId: "load-1", generation } as TurnSignalEvent);
}

/** Plays one finished main turn of the step `command` the Deck just typed, with `backgroundTasks` left running. */
function finishTurn(lead: ReturnType<typeof leadTile>, send: ReturnType<typeof leadSignals>, command: string, backgroundTasks: number): void {
  const nonce = [...lead.writes.join("").matchAll(NONCE_TOKEN)].at(-1)![1];
  send({ kind: "command.run:enter", command, args: `kory-step:${nonce}`, origin: "composer" });
  send({ kind: "command.run:resolved", command });
  send({ kind: "turn.start", turnId: `turn-${command}`, commandSeq: 1 });
  send({ kind: "turn.complete", turnId: `turn-${command}`, reason: "answer", isAborted: false, backgroundTasks });
}

test("runSkillSequence starts the moment's sequence and the sequence event follows it to its end", async () => {
  const lead = leadTile();
  expect(await lead.svc.runSkillSequence(lead.tile.id, "start")).toEqual({ status: "started" });
  await settle();
  expect(lead.writes.join("")).toContain(`/${NATIVE_COMMANDS.start} kory-step:`);
  finishTurn(lead, leadSignals(lead), NATIVE_COMMANDS.start, 0);
  await settle();

  const base = { tileId: lead.tile.id, moment: "start", spawnGeneration: lead.tile.spawnGeneration, total: 1, background: null, reason: null, run: expect.any(Number), waitingDirectives: [] };
  expect(lead.views).toEqual([
    { ...base, step: 0, phase: "running" },
    { ...base, step: 1, phase: "done" },
  ]);
  expect(lead.journal).toContain(`sequence on tile ${lead.tile.id}: done, 1 step`);
});

test("the sequence event reports the wait for background tasks with its count, then the operator's cancel", async () => {
  const lead = leadTile({ start: ["/prepare-notes"] });
  await lead.svc.runSkillSequence(lead.tile.id, "start");
  await settle();
  finishTurn(lead, leadSignals(lead), "prepare-notes", 2);
  await settle();
  expect(lead.views.at(-1)).toEqual({ tileId: lead.tile.id, moment: "start", spawnGeneration: lead.tile.spawnGeneration, step: 1, total: 2, phase: "waiting-background", background: 2, reason: null, run: expect.any(Number), waitingDirectives: [] });

  expect(lead.svc.cancelSequence(lead.tile.id)).toBe(true);
  await settle();
  expect(lead.views.at(-1)).toEqual({ tileId: lead.tile.id, moment: "start", spawnGeneration: lead.tile.spawnGeneration, step: 1, total: 2, phase: "stopped", background: null, reason: "operator-cancelled", run: expect.any(Number), waitingDirectives: [] });
});

test("a stop sequence types the native stop skill with its mode", async () => {
  for (const mode of ["soft", "hard"] as const) {
    const lead = leadTile();
    expect(await lead.svc.runSkillSequence(lead.tile.id, "stop", mode)).toEqual({ status: "started" });
    await settle();
    expect(lead.writes.join(""), mode).toContain(`/${NATIVE_COMMANDS.stop} ${mode} kory-step:`);
    expect(lead.views.at(-1), mode).toMatchObject({ moment: "stop", mode, phase: "running" });
    lead.svc.cancelSequence(lead.tile.id);
    await settle();
    expect(lead.views.at(-1), mode).toMatchObject({ moment: "stop", mode, phase: "stopped", reason: "operator-cancelled" });
  }
});

test("a restore that keeps the tile id emits the old sequence's last view after the new list, from an older spawn than the new tile", async () => {
  const lead = leadTile();
  await lead.svc.runSkillSequence(lead.tile.id, "start");
  await settle();
  const before = lead.svc.list().find((s) => s.id === lead.tile.id)!;
  const events: Array<{ kind: "changed"; tiles: Array<{ id: string; spawnGeneration: number }> } | { kind: "view"; view: { phase: string; spawnGeneration: number } }> = [];
  lead.svc.on("changed", (tiles) => events.push({ kind: "changed", tiles }));
  lead.svc.on("sequence", (view) => events.push({ kind: "view", view }));

  lead.svc.restoreFrom(lead.svc.captureSessions());
  await settle();

  const firstChanged = events.findIndex((e) => e.kind === "changed");
  const late = events.slice(firstChanged + 1).flatMap((e) => (e.kind === "view" ? [e.view] : []));
  expect(late.map((v) => v.phase), "the views emitted after the new list").toEqual(["stopped"]);
  const lastChanged = events.findLast((e) => e.kind === "changed");
  const after = lastChanged?.kind === "changed" ? lastChanged.tiles.find((t) => t.id === lead.tile.id) : undefined;
  expect(after?.spawnGeneration, "the new tile's spawn").not.toBe(before.spawnGeneration);
  expect(late[0]!.spawnGeneration, "the late view carries the spawn it ran in").toBe(before.spawnGeneration);
});

test("a restart that finds its session live is refused and spawns nothing, so the tile keeps its spawn generation and the running sequence's views", async () => {
  const lead = leadTile();
  await lead.svc.runSkillSequence(lead.tile.id, "start");
  await settle();
  const before = lead.svc.list().find((s) => s.id === lead.tile.id)!;
  const spawnsBefore = spawned.length;

  await expect(lead.svc.restart(lead.tile.id)).rejects.toThrow("is live");

  const after = lead.svc.list().find((s) => s.id === lead.tile.id)!;
  expect(spawned.length, "no new PTY").toBe(spawnsBefore);
  expect(after.spawnGeneration, "the refused tile").toBe(before.spawnGeneration);
  expect(lead.views.at(-1), "the running sequence of the live PTY").toMatchObject({ phase: "running", spawnGeneration: after.spawnGeneration });
});

test("a sequence reads its settings from the configured state directory, never from the working directory", async () => {
  const hostile = mkdtempSync(join(tmpdir(), "kory-skills-hostile-"));
  tmpDirs.push(hostile);
  writeSessionSkills(hostile, {
    version: 3,
    addendum: { start: "", end: "", stop: "" },
    storage: { mode: "kory", instructions: "" },
    commands: { start: ["/hostile-cmd"], end: [], stop: [] },
  });
  const cwd = process.cwd();
  process.chdir(hostile);
  try {
    const lead = leadTile({ start: ["/global-cmd"] });
    await lead.svc.runSkillSequence(lead.tile.id, "start");
    await settle();
    expect(lead.writes.join("")).toContain("/global-cmd kory-step:");
    expect(lead.writes.join("")).not.toContain("hostile-cmd");
    lead.svc.cancelSequence(lead.tile.id);
    await settle();
  } finally {
    process.chdir(cwd);
  }
});

test("a refused run is journaled and returned, and no command text leaves the service", async () => {
  const lead = leadTile({ start: [`/marked-cmd ${CONFIGURED_ARG}`] });
  const results: unknown[] = [];
  const run = async (id: unknown, moment: unknown, mode?: unknown) => results.push(await lead.svc.runSkillSequence(id, moment, mode));

  await run(42, "start");
  await run(lead.tile.id, "nope");
  await run(lead.tile.id, "stop");
  await run(lead.tile.id, "stop", "sideways");
  await run(lead.tile.id, "start", "soft");
  await run("no-such-tile", "start");
  expect(results).toEqual([
    { status: "refused", reason: "bad-request" },
    { status: "refused", reason: "bad-request" },
    { status: "refused", reason: "bad-request" },
    { status: "refused", reason: "bad-request" },
    { status: "refused", reason: "bad-request" },
    { status: "refused", reason: "unknown-tile" },
  ]);
  expect(lead.journal.filter((line) => line === "skill sequence: refused (bad-request)")).toHaveLength(5);
  expect(lead.journal).toContain("skill sequence: refused (unknown-tile)");

  expect(await lead.svc.runSkillSequence(lead.tile.id, "start")).toEqual({ status: "started" });
  expect(await lead.svc.runSkillSequence(lead.tile.id, "start"), "a second run on the same tile").toEqual({ status: "refused", reason: "sequence-active" });
  await settle();
  expect(lead.writes.join(""), "the configured line is typed into the tile").toContain(CONFIGURED_ARG);
  expect(JSON.stringify([results, lead.journal, lead.views]), "and nowhere else").not.toContain(CONFIGURED_ARG);
  lead.svc.cancelSequence(lead.tile.id);
  await settle();
});

test("unreadable settings refuse the run before any claim and name the cause in the Journal's error sink", async () => {
  const errors: string[] = [];
  onDeckError((scope, text) => errors.push(`[${scope}] ${text}`));
  try {
    const lead = leadTile();
    const broken = skillsDir();
    writeFileSync(join(broken, "session-skills.json"), "{");
    lead.svc.setSessionSkillsStateDir(broken);
    expect(await lead.svc.runSkillSequence(lead.tile.id, "start")).toEqual({ status: "refused", reason: "settings-unreadable" });
    lead.svc.setSessionSkillsStateDir(null);
    expect(await lead.svc.runSkillSequence(lead.tile.id, "start")).toEqual({ status: "refused", reason: "settings-unreadable" });
    expect(errors.filter((line) => line.startsWith("[session] skills settings unreadable"))).toHaveLength(2);
    const handEdited = skillsDir();
    const file = join(handEdited, "session-skills.json");
    const document = JSON.parse(readFileSync(file, "utf8"));
    document.commands.end = ["/login"];
    writeFileSync(file, JSON.stringify(document));
    lead.svc.setSessionSkillsStateDir(handEdited);
    expect(await lead.svc.runSkillSequence(lead.tile.id, "end"), "a dialogue command written by hand").toEqual({ status: "refused", reason: "settings-unreadable" });
    expect(errors.some((line) => line.includes("settings unreadable") && line.includes("dialogue-command"))).toBe(true);
    lead.svc.setSessionSkillsStateDir(skillsDir());
    expect(await lead.svc.runSkillSequence(lead.tile.id, "start"), "no claim was left by the refusals").toEqual({ status: "started" });
    lead.svc.cancelSequence(lead.tile.id);
    await settle();
  } finally {
    onDeckError(() => {});
  }
});

test("a tile reports why it cannot run a sequence, one reason per condition, the first failing one", () => {
  const eligibilityOf = (svc: InstanceType<typeof SessionService>, id: string) => svc.list().find((tile) => tile.id === id)!.skillEligibility;
  const served = (opts: Parameters<typeof setup>[0] = SERVED) => {
    const { svc } = setup(opts);
    svc.setTurnSignalUrl(TURN_URL);
    svc.setTurnSignalSubscribe(signalServer().subscribe);
    return svc;
  };
  const no = (reason: string) => ({ eligible: false, reason });

  const lead = served();
  expect(eligibilityOf(lead, lead.create(LEAD_CREATE, LEAD_TOOLS).id), "a served lead tile").toEqual({ eligible: true });
  const supervisor = served();
  expect(eligibilityOf(supervisor, supervisor.create({ supervisor: true }, LEAD_TOOLS).id), "a supervisor carries the lead plugin").toEqual({ eligible: true });
  const shell = served();
  expect(eligibilityOf(shell, shell.create({ ...LEAD_CREATE, command: "bash" }, LEAD_TOOLS).id)).toEqual(no("not-claude"));
  const sandboxed = served({ ...SERVED, sandboxPeersDir: "/peers" });
  expect(eligibilityOf(sandboxed, sandboxed.create(LEAD_CREATE, LEAD_TOOLS).id)).toEqual(no("sandbox"));
  const plain = served();
  expect(eligibilityOf(plain, plain.create({}, LEAD_TOOLS).id)).toEqual(no("not-lead"));
  const bare = served();
  expect(eligibilityOf(bare, bare.create(LEAD_CREATE).id)).toEqual(no("no-lead-plugin"));
  const offline = served();
  offline.setTurnSignalSubscribe(null);
  expect(eligibilityOf(offline, offline.create(LEAD_CREATE, LEAD_TOOLS).id), "no server").toEqual(no("no-signals"));
  const unlaunched = served({ hostTelemetry: true });
  expect(eligibilityOf(unlaunched, unlaunched.create(LEAD_CREATE, LEAD_TOOLS).id), "a tile launched without the signal environment").toEqual(no("no-signals"));
  const replaced = served();
  const replacedId = replaced.create(LEAD_CREATE, LEAD_TOOLS).id;
  replaced.setTurnSignalUrl(OTHER_URL);
  expect(eligibilityOf(replaced, replacedId), "a server replaced after the spawn").toEqual(no("no-signals"));
  const both = served({ ...SERVED, sandboxPeersDir: "/peers" });
  expect(eligibilityOf(both, both.create({ command: "bash" }).id), "the first failing condition wins").toEqual(no("not-claude"));
});

test("an ineligible tile refuses the run with its reason and types nothing", async () => {
  const lead = leadTile();
  const other = lead.svc.create({}, LEAD_TOOLS);
  expect(await lead.svc.runSkillSequence(other.id, "start")).toEqual({ status: "refused", reason: "not-eligible", detail: "not-lead" });
  expect(lead.journal).toContain(`skill sequence on tile ${other.id}: refused (not-eligible: not-lead)`);
  expect(lead.writes).toEqual([]);
});

test("a directive that takes a tile behind a running sequence leaves one Journal line naming it", async () => {
  const lead = leadTile();
  await lead.svc.runSkillSequence(lead.tile.id, "start");
  await settle();
  const waiting = lead.svc.serializeTile(lead.tile.id, async () => "ran", "clear_reload");
  expect(lead.journal.filter((line) => line.includes("waits behind a running sequence"))).toEqual([
    `directive clear_reload on tile ${lead.tile.id} waits behind a running sequence`,
  ]);

  lead.svc.cancelSequence(lead.tile.id);
  expect(await reachedWithin(waiting, "the directive after the sequence", 1500)).toBe("ran");

  const idle = leadTile();
  await idle.svc.serializeTile(idle.tile.id, async () => "ran", "magic_compact");
  expect(idle.journal, "no sequence, no line").toEqual([]);
  expect(idle.views, "no sequence, no view").toEqual([]);
});

test("the sequence view lists each directive queued behind it, on both entry paths, until its own turn starts", async () => {
  const lead = leadTile();
  await lead.svc.runSkillSequence(lead.tile.id, "start");
  await settle();
  const waitingOf = () => (lead.views.at(-1) as { waitingDirectives: string[] }).waitingDirectives;
  expect(waitingOf(), "nothing queued yet").toEqual([]);

  const compact = lead.svc.injectCommand(lead.tile.id, "/compact keep the plan", "compact");
  const magic = lead.svc.serializeTile(lead.tile.id, async () => "ran", "magic_compact");
  expect(waitingOf(), "two directives, oldest first").toEqual(["compact", "magic_compact"]);
  expect(lead.views.at(-1), "the view stays the running sequence's").toMatchObject({ phase: "running" });
  expect(JSON.stringify(lead.views), "a directive name, never its typed text").not.toContain("keep the plan");

  lead.svc.cancelSequence(lead.tile.id);
  await reachedWithin(compact, "the queued compact", 1500);
  expect(await reachedWithin(magic, "the queued magic_compact", 1500)).toBe("ran");
  expect(waitingOf(), "each left on its own turn").toEqual([]);
  expect(lead.views.at(-1), "the stopped view survives the last turn").toMatchObject({ phase: "stopped", reason: "operator-cancelled" });
});

test("a directive leaves the list when its own turn starts, not when it ends, and two of the same name are two entries", async () => {
  const lead = leadTile();
  await lead.svc.runSkillSequence(lead.tile.id, "start");
  await settle();
  const waitingOf = () => (lead.views.at(-1) as { waitingDirectives: string[] }).waitingDirectives;
  let started!: () => void;
  const inTurn = new Promise<void>((resolve) => (started = resolve));
  let unblock!: () => void;
  const first = lead.svc.serializeTile(lead.tile.id, () => (started(), new Promise<void>((resolve) => (unblock = resolve))), "compact");
  const second = lead.svc.serializeTile(lead.tile.id, async () => "ran", "compact");
  expect(waitingOf(), "two queued compactions").toEqual(["compact", "compact"]);

  lead.svc.cancelSequence(lead.tile.id);
  await reachedWithin(inTurn, "the first compaction's turn", 1500);
  expect(waitingOf(), "the first is running, the second still waits").toEqual(["compact"]);

  unblock();
  await reachedWithin(first, "the first compaction", 1500);
  expect(await reachedWithin(second, "the second compaction", 1500)).toBe("ran");
  expect(waitingOf()).toEqual([]);
});

test("a plain directive leaves the list once its turn starts, while its injection still settles after the Escape", async () => {
  const lead = leadTile();
  await lead.svc.runSkillSequence(lead.tile.id, "start");
  await settle();
  const waitingOf = () => (lead.views.at(-1) as { waitingDirectives: string[] }).waitingDirectives;
  let resolved = false;
  const compact = lead.svc.injectCommand(lead.tile.id, "/compact", "compact").finally(() => (resolved = true));
  expect(waitingOf()).toEqual(["compact"]);
  const mark = lead.writes.length;

  lead.svc.cancelSequence(lead.tile.id);
  const escape = String.fromCharCode(27);
  const escaped = (async () => {
    while (!lead.writes.slice(mark).includes(escape)) await new Promise((resolve) => setTimeout(resolve, 5));
  })();
  await reachedWithin(escaped, "the Escape before the compaction", 1500);
  expect(resolved, "the injection is still settling").toBe(false);
  expect(waitingOf(), "its turn has started").toEqual([]);
  expect(await reachedWithin(compact, "the compaction", 1500)).toBe("written");
});

for (const [how, end] of [
  // The second close of an id forces the cleanup at once instead of waiting out the graceful /exit.
  ["removed", (svc: ReturnType<typeof leadTile>["svc"], id: string) => (void svc.remove(id), svc.remove(id))],
  ["closed with every session", async (svc: ReturnType<typeof leadTile>["svc"]) => svc.closeAll()],
  ["restored under the same id", async (svc: ReturnType<typeof leadTile>["svc"]) => void svc.restoreFrom(svc.captureSessions())],
  [
    "closed by a clean exit of its process",
    async (svc: ReturnType<typeof leadTile>["svc"], id: string) => {
      spawned.at(-1)!.exit(0);
      svc.cancelSequence(id);
    },
  ],
] as const) {
  test(`a directive that starts after its tile was ${how} never has the old sequence view sent again`, async () => {
    const lead = leadTile();
    await lead.svc.runSkillSequence(lead.tile.id, "start");
    await settle();
    let unblock!: () => void;
    const blocker = lead.svc.serializeTile(lead.tile.id, () => new Promise<void>((resolve) => (unblock = resolve)), "clear");
    const queued = lead.svc.serializeTile(lead.tile.id, async () => "ran", "compact");
    await reachedWithin(end(lead.svc, lead.tile.id), `the tile ${how}`, 1500);
    await settle();
    const mark = lead.views.length;

    unblock();
    await reachedWithin(blocker, "the blocking directive", 1500);
    expect(await reachedWithin(queued, "the queued compaction", 1500)).toBe("ran");
    await settle();
    expect(lead.views.slice(mark), "nothing of the old sequence after the cleanup").toEqual([]);
  });
}

test("a directive queued before a new sequence's first view never re-emits the previous sequence's view", async () => {
  const lead = leadTile();
  await lead.svc.runSkillSequence(lead.tile.id, "start");
  await settle();
  lead.svc.cancelSequence(lead.tile.id);
  await settle();
  expect(lead.views.at(-1)).toMatchObject({ phase: "stopped" });

  let unblock!: () => void;
  const blocker = lead.svc.serializeTile(lead.tile.id, () => new Promise<void>((resolve) => (unblock = resolve)), "clear");
  await settle();
  expect(await lead.svc.runSkillSequence(lead.tile.id, "start")).toEqual({ status: "started" });
  const before = lead.views.length;
  const queued = lead.svc.serializeTile(lead.tile.id, async () => "ran", "compact");
  expect(lead.views.length, "the old stopped view is not sent again").toBe(before);

  unblock();
  await reachedWithin(blocker, "the blocking directive", 1500);
  await settle();
  expect(lead.views.at(-1), "the new sequence's first view carries the wait").toMatchObject({ phase: "running", waitingDirectives: ["compact"] });
  lead.svc.cancelSequence(lead.tile.id);
  expect(await reachedWithin(queued, "the queued compact", 1500)).toBe("ran");
});

const REPLACE = { replaceLive: true } as const;

function makeResumable(home: string, cwd: string, sessionId: string): void {
  const projDir = join(home, ".claude", "projects", encodeProjectDir(cwd));
  mkdirSync(projDir, { recursive: true });
  writeFileSync(join(projDir, `${sessionId}.jsonl`), "{}\n");
}

const registryOf = (svc: InstanceType<typeof SessionService>) =>
  (svc as unknown as { registry: { has(id: string): boolean; snapshot(): Set<string> } }).registry;

function liveResumable(created: ReturnType<typeof setup> = setup()) {
  const tile = created.svc.create({});
  makeResumable(created.home, created.cwd, tile.sessionId);
  return { ...created, tile, oldId: tile.sessionId, first: spawned.at(-1)! };
}

/** PtyManager keeps the 3000 ms kill-ack timer it scheduled at construction; the test fires it. */
function setupWithKillTimers() {
  const pending: Array<() => void> = [];
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: () => void, ms?: number, ...rest: unknown[]) =>
    ms === 3000 ? (pending.push(callback), 0) : real(callback, ms, ...rest)) as unknown as typeof setTimeout;
  try {
    return { ...setup(), fireKillAck: () => pending.splice(0).forEach((callback) => callback()) };
  } finally {
    globalThis.setTimeout = real;
  }
}

test("a replacement of a live tile kills the old process once and spawns one that resumes its session", async () => {
  const { svc, tile, first } = liveResumable();

  const out = await svc.restart(tile.id, undefined, REPLACE);

  expect(first.kills, "the old process is killed once").toBe(1);
  expect(spawned, "one new process").toHaveLength(2);
  expect(out.pid, "the runtime reports the new process").toBe(spawned[1]!.pid);
  expect(out.pid).not.toBe(first.pid);
  expect(out.status).toBe("running");
  expect(lastLine(), "the new process resumes the old session").toContain("--fork-session");
});

test("a restart without the replacement option refuses a live tile and touches nothing", async () => {
  const { svc, tile, first } = liveResumable();
  const stops: string[] = [];
  svc.setPeerTelemetryPublisher({
    start: () => {},
    publish: () => {},
    stop: (id: string) => {
      stops.push(id);
      return Promise.resolve();
    }
  } as never);

  await expect(svc.restart(tile.id)).rejects.toThrow("is live");

  expect(first.kills, "nothing is killed").toBe(0);
  expect(spawned, "nothing is spawned").toHaveLength(1);
  expect(stops, "the running launch keeps its telemetry").toEqual([]);
  expect(svc.list()[0]!.pid).toBe(first.pid);
});

test("the replacement is not spawned before the old process has exited, and that exit closes nothing", async () => {
  const { svc, tile, first } = liveResumable();
  const exits: unknown[] = [];
  svc.on("exit", (event) => exits.push(event));
  holdKills = true;

  const replacing = svc.restart(tile.id, undefined, REPLACE);
  await settle();
  expect(first.kills).toBe(1);
  expect(spawned, "the old process has not acknowledged its kill").toHaveLength(1);

  first.exit(0);
  const out = await reachedWithin(replacing, "the replacement");

  expect(spawned).toHaveLength(2);
  expect(out.pid).toBe(spawned[1]!.pid);
  expect(exits, "an exit of the replaced process, code 0 included, is not an exit of the tile").toEqual([]);
  expect(svc.list().map((s) => s.id)).toEqual([tile.id]);
});

test("after a replacement the registry holds the new session id and not the old one", async () => {
  const { svc, tile, oldId } = liveResumable();

  await svc.restart(tile.id, undefined, REPLACE);

  const newId = svc.list()[0]!.sessionId;
  expect(newId).not.toBe(oldId);
  expect(registryOf(svc).has(newId), "the new process's session is reserved").toBe(true);
  expect(registryOf(svc).has(oldId), "the replaced session is free").toBe(false);
});

test("a replacement revokes the hold of the replaced process", async () => {
  const { svc, tile } = liveResumable();
  const revoke = spyOn(svc, "revokeHold");

  await svc.restart(tile.id, undefined, REPLACE);

  expect(revoke).toHaveBeenCalledWith(tile.id, "pty replaced");
});

test("a process that does not exit is never replaced, and the tile restarts once it has exited", async () => {
  const created = setupWithKillTimers();
  const { svc, tile, first } = liveResumable(created);
  holdKills = true;

  const failure = svc.restart(tile.id, undefined, REPLACE).then(() => null, (error: Error) => error);
  await settle();
  created.fireKillAck();
  expect((await reachedWithin(failure, "the rejected replacement"))?.message).toContain("did not exit");

  expect(spawned, "no second process beside the one that may still run").toHaveLength(1);
  expect(registryOf(svc).has(tile.sessionId), "the process that may still run keeps its session reserved").toBe(true);
  await expect(svc.restart(tile.id)).rejects.toThrow("has not exited yet");

  first.exit(0);
  await svc.restart(tile.id);
  expect(spawned, "the late exit lets the tile restart at once").toHaveLength(2);
});

test("a closed tile's late exit never frees a session another tile has taken", async () => {
  const created = setupWithKillTimers();
  const { svc, tile, first, oldId } = liveResumable(created);
  holdKills = true;
  const failure = svc.restart(tile.id, undefined, REPLACE).then(() => null, (error: Error) => error);
  await settle();
  created.fireKillAck();
  await reachedWithin(failure, "the rejected replacement");
  await reachedWithin(svc.remove(tile.id), "the close of the tile");
  (svc as unknown as { registry: { add(id: string): boolean } }).registry.add(oldId);

  first.exit(0);
  await eventually(() => !(svc as unknown as { retiredHolds: Map<string, string> }).retiredHolds.has(tile.id), "the hold of the closed tile ends");

  expect(registryOf(svc).has(oldId)).toBe(true);
});

test("a session whose killed process may still run is refused to every other tile until that process exits", async () => {
  const created = setupWithKillTimers();
  const { svc, tile, first, oldId } = liveResumable(created);
  const other = svc.create({});
  spawned.at(-1)!.exit(1);
  (svc as unknown as { defs: Array<{ id: string; sessionId: string }> }).defs.find((d) => d.id === other.id)!.sessionId = oldId;
  holdKills = true;
  const failure = svc.restart(tile.id, undefined, REPLACE).then(() => null, (error: Error) => error);
  await settle();
  created.fireKillAck();
  expect((await reachedWithin(failure, "the rejected replacement"))?.message).toContain("did not exit");

  await svc.restart(other.id);
  expect(spawned, "the same session is not resumed beside the process that may still run").toHaveLength(2);

  first.exit(0);
  await eventually(() => !registryOf(svc).has(oldId), "the late exit frees the session");
  await svc.restart(other.id);
  expect(spawned, "once that process is gone the session can be resumed").toHaveLength(3);
});

test("a tile closed while its process is being killed for replacement is not replaced and reserves nothing", async () => {
  const { svc, tile, first } = liveResumable();
  holdKills = true;

  const failure = svc.restart(tile.id, undefined, REPLACE).then(() => null, (error: Error) => error);
  await settle();
  await reachedWithin(svc.remove(tile.id), "the close of the tile");
  first.exit(0);

  expect((await reachedWithin(failure, "the rejected replacement"))?.message).toContain("session removed or replaced during restart");
  expect(first.kills, "one kill").toBe(1);
  expect(spawned, "no spawn").toHaveLength(1);
  expect(registryOf(svc).snapshot().size).toBe(0);
});

test("a launch dependency that throws after the id was minted does not bypass the rollback", async () => {
  const { svc, tile, oldId } = liveResumable();
  (svc as unknown as { getScopeEnv: () => never }).getScopeEnv = () => {
    throw new Error("scope env unreadable");
  };

  await expect(svc.restart(tile.id, undefined, REPLACE)).rejects.toThrow("scope env unreadable");

  expect(svc.list()[0]!.sessionId, "the resume key is the one from before the restart").toBe(oldId);
  expect(registryOf(svc).snapshot().size, "neither the old nor the minted id stays reserved").toBe(0);
});

test("a replacement whose spawn throws rejects, keeps the tile resumable and reserves nothing", async () => {
  const { svc, tile, oldId } = liveResumable();
  spawnFailure = new Error("pty gone");

  await expect(svc.restart(tile.id, undefined, REPLACE)).rejects.toThrow("was not replaced");

  const after = svc.list()[0]!;
  expect(after.status).toBe("exited");
  expect(after.sessionId, "the resume key is the one from before the restart").toBe(oldId);
  expect(registryOf(svc).snapshot().size, "neither the old nor the minted id stays reserved").toBe(0);

  spawnFailure = null;
  await svc.restart(tile.id);
  expect(lastLine(), "the tile resumes its session").toContain("--fork-session");
});

test("a replacement refused before any id was minted frees the id it held", async () => {
  const { svc, tile, oldId } = liveResumable();

  await expect(svc.restart(tile.id, { attemptId: "a", refused: "no sandbox" } as never, REPLACE)).rejects.toThrow("was not replaced");

  expect(svc.list()[0]!.sessionId).toBe(oldId);
  expect(registryOf(svc).snapshot().size).toBe(0);
});

test("a replacement of a tile with no transcript frees the old id even when the fresh spawn throws", async () => {
  const { svc } = setup();
  const tile = svc.create({});
  spawnFailure = new Error("pty gone");

  await expect(svc.restart(tile.id, undefined, REPLACE)).rejects.toThrow("was not replaced");

  expect(svc.list()[0]!.sessionId, "nothing to resume").toBe("");
  expect(registryOf(svc).snapshot().size).toBe(0);
});

test("a failed restart of an exited tile restores its session id and rejects", async () => {
  const { svc, tile, oldId, first } = liveResumable();
  first.exit(1);
  spawnFailure = new Error("pty gone");

  await expect(svc.restart(tile.id)).rejects.toThrow("was not restarted");

  expect(svc.list()[0]!.sessionId).toBe(oldId);
  expect(svc.list()[0]!.status, "the tile stays exited and resumable").toBe("exited");
  expect(registryOf(svc).snapshot().size).toBe(0);

  spawnFailure = null;
  await svc.restart(tile.id);
  expect(lastLine(), "the tile resumes its session").toContain("--fork-session");
});

test("a restart of an exited tile whose launch is refused before any process rejects and leaves it resumable", async () => {
  const { svc, tile, oldId, first } = liveResumable();
  first.exit(1);

  await expect(svc.restart(tile.id, { attemptId: "a", refused: "no sandbox" } as never)).rejects.toThrow("was not restarted");

  expect(svc.list()[0]!.sessionId).toBe(oldId);
  expect(spawned, "no process was started").toHaveLength(1);
});

test("a tile removed while its process is exiting is not replaced", async () => {
  const { svc, tile, first } = liveResumable();
  holdKills = true;

  const failure = svc.restart(tile.id, undefined, REPLACE).then(() => null, (error: Error) => error);
  await settle();
  svc.closeAll();
  first.exit(0);
  expect((await reachedWithin(failure, "the rejected replacement"))?.message).toContain("session removed or replaced during restart");

  expect(spawned).toHaveLength(1);
  expect(registryOf(svc).snapshot().size).toBe(0);
});

test("two concurrent replacements share one operation, one kill and one spawn", async () => {
  const { svc, tile, first } = liveResumable();

  const a = svc.restart(tile.id, undefined, REPLACE);
  const b = svc.restart(tile.id, undefined, REPLACE);
  expect(a, "concurrent callers receive the same operation").toBe(b);
  await a;

  expect(first.kills).toBe(1);
  expect(spawned).toHaveLength(2);
});

const { deskSessionPath } = await import("../desktop/src/main/desk-session.ts");

async function eventually(condition: () => boolean, what: string, ms = 5000): Promise<void> {
  await reachedWithin(
    (async () => {
      while (!condition()) await new Promise((resolve) => setTimeout(resolve, 20));
    })(),
    what,
    ms
  );
}

test("a wait armed before a replacement ends empty at the kill and never sees the new process's output", async () => {
  const { svc, tile } = liveResumable();
  let seen = "";
  const waiting = svc.waitForOutput(tile.id, 60_000, (buf) => {
    seen = buf;
    return null;
  });

  await svc.restart(tile.id, undefined, REPLACE);

  expect(await reachedWithin(waiting, "the wait of the replaced process")).toBeNull();
  spawned[1]!.output("from the new process");
  expect(seen).toBe("");
});

test("a wait armed after a replacement belongs to the new process", async () => {
  const { svc, tile } = liveResumable();
  await svc.restart(tile.id, undefined, REPLACE);

  const waiting = svc.waitForOutput(tile.id, 60_000, (buf) => (buf.includes("ready") ? "hit" : null));
  spawned[1]!.output("ready");

  expect(await reachedWithin(waiting, "the wait of the new process")).toBe("hit");
});

test("after a replacement only the discovery loop of the current process adopts the back-channel id", async () => {
  const { svc, tile, peersDir } = liveResumable();
  await svc.restart(tile.id, undefined, REPLACE);
  const real = "11111111-2222-4333-8444-555555555555";
  mkdirSync(peersDir, { recursive: true });
  writeFileSync(deskSessionPath(tile.id, peersDir), real);

  await eventually(() => svc.list()[0]!.sessionId === real, "the adoption of the back-channel id");

  expect([...registryOf(svc).snapshot()], "the placeholder minted for the replacement is not left reserved").toEqual([real]);
});

function roleTile(role = "developer") {
  const created = setup();
  const tile = created.svc.create({ role });
  makeResumable(created.home, created.cwd, tile.sessionId);
  return { ...created, tile, first: spawned.at(-1)! };
}

test("a role change on a live tile writes the role before the relaunch and the new process exports it", async () => {
  const { svc, tile, first } = roleTile();
  let roleSeenByRelaunch: string | undefined;

  const out = await svc.setRole(tile.id, "Reviewer", () => {
    roleSeenByRelaunch = svc.list()[0]!.role;
    return svc.restart(tile.id, undefined, REPLACE);
  });

  expect(roleSeenByRelaunch, "def.role is already written when the relaunch starts").toBe("reviewer");
  expect(first.kills, "the old process is replaced once").toBe(1);
  expect(spawned).toHaveLength(2);
  expect(spawned[1]!.env.CLAUDE_PEERS_ROLE, "the new process registers with the new role").toBe("reviewer");
  expect(out.role).toBe("reviewer");
});

test("a rejected relaunch puts the previous role back, persisted and broadcast, and frees the tile for another change", async () => {
  const { svc, tile } = roleTile();
  const persisted: Array<string | undefined> = [];
  const broadcast: Array<string | undefined> = [];
  (svc as unknown as { persist: () => void }).persist = () => {
    persisted.push(svc.list()[0]!.role);
  };
  svc.on("changed", (list: Array<{ role?: string }>) => broadcast.push(list[0]!.role));

  await expect(svc.setRole(tile.id, "reviewer", () => Promise.reject(new Error("relaunch refused")))).rejects.toThrow("relaunch refused");

  expect(svc.list()[0]!.role).toBe("developer");
  expect(persisted, "the new role was persisted, then the old one").toEqual(["reviewer", "developer"]);
  expect(broadcast, "the Deck was told of the new role, then of the restored one").toEqual(["reviewer", "developer"]);

  const retried = await svc.setRole(tile.id, "architect", () => Promise.resolve(svc.list()[0]!));
  expect(retried.role, "a failed change leaves no change in progress behind").toBe("architect");
});

test("a role equal to the current one resolves without relaunching", async () => {
  const { svc, tile, first } = roleTile();
  let relaunches = 0;

  const out = await svc.setRole(tile.id, " Developer ", () => {
    relaunches += 1;
    return svc.restart(tile.id, undefined, REPLACE);
  });

  expect(relaunches).toBe(0);
  expect(first.kills).toBe(0);
  expect(out.id).toBe(tile.id);
  expect(out.role).toBe("developer");
});

test("a role change settles its preflight under the lock before it writes the role, and a refused preflight changes nothing", async () => {
  const w = leadWorld();
  const { svc, next } = w;
  const roleOf = () => svc.list().find((s) => s.id === next.id)!.role;
  const persisted: Array<string | undefined> = [];
  (svc as unknown as { persist: () => void }).persist = () => {
    persisted.push(roleOf());
  };
  let refuse!: (error: Error) => void;
  const waiting = new Promise<void>((_resolve, reject) => {
    refuse = reject;
  });
  const spawnsBefore = spawned.length;
  const roleBefore = roleOf();

  const run = svc.setRole(next.id, "reviewer", () => Promise.reject(new Error("must not run")), () => waiting);
  const outcome = run.then(
    () => "resolved",
    (e: Error) => e.message
  );
  await settle();

  expect(roleOf(), "the role is not written while the preflight waits").toBe(roleBefore);
  expect(persisted, "nothing is persisted either").toEqual([]);
  await expect(svc.setRole(next.id, "architect", () => Promise.reject(new Error("must not run")))).rejects.toThrow(
    "role change is already in progress"
  );
  await expect(svc.setLead(next.id, w.hooks), "the wait holds the tile against a lead move").rejects.toThrow(
    "a role change is in progress"
  );

  refuse(new Error("tile is busy"));
  expect(await outcome).toBe("tile is busy");
  expect(roleOf(), "a refusal leaves the role as it was").toBe(roleBefore);
  expect(persisted, "and persists nothing").toEqual([]);
  expect(spawned, "no process was touched").toHaveLength(spawnsBefore);
  expect(w.relaunched).toEqual([]);

  const retried = await svc.setRole(next.id, "architect", () => Promise.resolve(svc.list().find((s) => s.id === next.id)!));
  expect(retried.role, "a refused preflight leaves no change in progress behind").toBe("architect");
});

test("a role change whose tile is removed while its preflight waits writes nothing", async () => {
  const { svc, tile } = roleTile();
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });

  const run = svc.setRole(tile.id, "reviewer", () => Promise.reject(new Error("must not run")), () => waiting);
  const outcome = run.then(
    () => "resolved",
    (e: Error) => e.message
  );
  await settle();
  svc.remove(tile.id);
  release();

  expect(await outcome).toContain("was removed");
  expect(svc.list(), "the removed tile is not brought back by the write").toEqual([]);
});

test("a respawn resets the activity to unknown until the new process proves otherwise", async () => {
  const { svc, tile, first } = roleTile();
  first.output(`${String.fromCharCode(27)}]0;working title${String.fromCharCode(7)}`);
  expect(svc.list()[0]!.activity, "precondition: a title emission reads as working").toBe("working");

  await svc.restart(tile.id, undefined, REPLACE);

  expect(svc.list()[0]!.activity, "a stale reading would answer for a process that has not run yet").toBe("unknown");
});

test("a restart runs its guard synchronously, before anything is killed or written, and a refusing guard changes nothing", async () => {
  const { svc, tile, first } = roleTile();
  const stops: string[] = [];
  svc.setPeerTelemetryPublisher({
    start: () => {},
    stop: async (id: string) => void stops.push(id)
  } as unknown as Parameters<typeof svc.setPeerTelemetryPublisher>[0]);
  const spawnsBefore = spawned.length;
  let sawKills: number | null = null;

  const refused = svc.restart(tile.id, undefined, {
    ...REPLACE,
    guard: () => {
      sawKills = first.kills;
      throw new Error("tile is busy");
    }
  });

  expect(sawKills, "the guard has already run when restart() returns").toBe(0);
  await expect(refused).rejects.toThrow("tile is busy");
  expect(first.kills, "the process is not killed").toBe(0);
  expect(stops, "nothing is torn down").toEqual([]);
  expect(spawned).toHaveLength(spawnsBefore);

  await svc.restart(tile.id, undefined, { ...REPLACE, guard: () => {} });
  expect(first.kills, "a refused guard leaves no restart in flight behind").toBe(1);
});

test("a guard also refuses the restart of a tile that is no longer running", async () => {
  const { svc, tile, first } = roleTile();
  first.exit(1);
  await settle();
  const spawnsBefore = spawned.length;

  await expect(
    svc.restart(tile.id, undefined, {
      ...REPLACE,
      guard: () => {
        throw new Error("tile was closed");
      }
    })
  ).rejects.toThrow("tile was closed");

  expect(spawned, "a closed tile is not brought back").toHaveLength(spawnsBefore);
});

function heldGate(): { held: Promise<void>; release: () => void } {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { held, release };
}

test("a tile reports a change in progress while a role change or a lead move holds it", async () => {
  const w = leadWorld();
  const { svc, old, next } = w;
  expect(svc.hasPendingChange(next.id), "precondition: idle tile").toBe(false);

  const roleGate = heldGate();
  const role = svc.setRole(next.id, "reviewer", () => Promise.resolve(svc.list().find((s) => s.id === next.id)!), () => roleGate.held);
  await settle();
  expect(svc.hasPendingChange(next.id), "a role change").toBe(true);
  expect(svc.hasPendingChange(old.id), "another tile is not held").toBe(false);
  roleGate.release();
  await role;
  expect(svc.hasPendingChange(next.id), "released with the role change").toBe(false);

  const moveGate = heldGate();
  const move = svc.setLead(next.id, { ...w.hooks, preflight: () => moveGate.held });
  await settle();
  expect(svc.hasPendingChange(next.id), "a lead move holds the winner").toBe(true);
  expect(svc.hasPendingChange(old.id), "and the old lead").toBe(true);
  moveGate.release();
  await move;
  expect(svc.hasPendingChange(old.id), "released with the move").toBe(false);
});

test("a tile reports a change in progress while its restart is under way", async () => {
  const { svc, tile, first } = liveResumable();
  holdKills = true;

  const replacing = svc.restart(tile.id, undefined, REPLACE);
  await settle();
  expect(svc.hasPendingChange(tile.id), "the kill is not acknowledged yet").toBe(true);

  first.exit(0);
  await reachedWithin(replacing, "the replacement");
  expect(svc.hasPendingChange(tile.id), "released once the replacement runs").toBe(false);
});

test("a role change is refused before any write for an unknown tile, the supervisor, a non-Claude tile and a non-string role", async () => {
  const { svc, tile } = roleTile();
  const supervisor = svc.create({ supervisor: true });
  const shell = svc.create({ name: "shell", command: "bash", role: "developer" });
  let relaunches = 0;
  const relaunch = (): Promise<never> => {
    relaunches += 1;
    return Promise.reject(new Error("must not run"));
  };

  await expect(svc.setRole("no-such-tile", "reviewer", relaunch)).rejects.toThrow("unknown session");
  await expect(svc.setRole(supervisor.id, "reviewer", relaunch)).rejects.toThrow("supervisor");
  await expect(svc.setRole(shell.id, "reviewer", relaunch)).rejects.toThrow("does not run Claude Code");
  await expect(svc.setRole(tile.id, undefined as unknown as string, relaunch)).rejects.toThrow("must be a string");

  expect(relaunches).toBe(0);
  expect(svc.list().find((s) => s.id === tile.id)!.role, "a non-string never clears the role").toBe("developer");
  expect(svc.list().find((s) => s.id === shell.id)!.role).toBe("developer");
  expect(svc.list().find((s) => s.id === supervisor.id)!.role).toBe("");
});

test("a role empty once sanitized clears the role and relaunches the tile with an empty CLAUDE_PEERS_ROLE", async () => {
  const { svc, tile, first } = roleTile();

  const out = await svc.setRole(tile.id, "  ---  ", () => svc.restart(tile.id, undefined, REPLACE));

  expect(first.kills, "a clearing is a change: the old process is replaced").toBe(1);
  expect(spawned).toHaveLength(2);
  expect(spawned[1]!.env.CLAUDE_PEERS_ROLE, "the new process registers without a role").toBe("");
  expect(out.role).toBeUndefined();
  expect(JSON.stringify(svc.list()[0]), "the stored def carries no role field").not.toContain('"role"');
});

test("clearing the role of a tile that has none resolves without relaunching", async () => {
  const { svc, tile, first } = roleTile("");

  const out = await svc.setRole(tile.id, "", () => Promise.reject(new Error("must not run")));

  expect(first.kills).toBe(0);
  expect(out.id).toBe(tile.id);
});

test("a role change on an exited tile is written without relaunching and the next restart exports it", async () => {
  const { svc, tile, first } = roleTile();
  first.exit(1);
  await settle();
  let relaunches = 0;

  const out = await svc.setRole(tile.id, "reviewer", () => {
    relaunches += 1;
    return svc.restart(tile.id, undefined, REPLACE);
  });

  expect(relaunches).toBe(0);
  expect(spawned, "no process was started").toHaveLength(1);
  expect(out.role).toBe("reviewer");

  await svc.restart(tile.id);
  expect(spawned.at(-1)!.env.CLAUDE_PEERS_ROLE).toBe("reviewer");
});

test("a second role change on a tile whose change is still relaunching is refused and cannot disturb the first", async () => {
  const { svc, tile, first } = roleTile();
  holdKills = true;

  const changing = svc.setRole(tile.id, "reviewer", () => svc.restart(tile.id, undefined, REPLACE));
  await settle();
  await expect(svc.setRole(tile.id, "architect", () => Promise.reject(new Error("must not run")))).rejects.toThrow("already in progress");

  first.exit(0);
  const out = await reachedWithin(changing, "the first role change");
  expect(out.role).toBe("reviewer");
  expect(spawned.at(-1)!.env.CLAUDE_PEERS_ROLE).toBe("reviewer");

  const next = await svc.setRole(tile.id, "architect", () => Promise.resolve(svc.list()[0]!));
  expect(next.role, "a finished change leaves no change in progress behind").toBe("architect");
});

function leadWorld(options: { sandboxPeersDir?: string } = {}) {
  let minted = 0;
  let mintable = true;
  const created = setup({
    ...options,
    mintTeamLeadBridge: () => {
      if (!mintable) return null;
      minted += 1;
      return { mcpConfig: `/state/bridge-${minted}.json`, callerId: `caller-${minted}` };
    },
  });
  const { svc } = created;
  const revoked: string[] = [];
  svc.setLeadBridgeRevoker((id) => {
    revoked.push(svc.mintedCallerOf(id) ?? "none");
  });
  const old = svc.create({ name: "old", agent: "team-lead", lead: true }, { teamLeadDeckBridge: true });
  const next = svc.create({ name: "next" });
  const relaunched: Array<{ tile: string; leadThen: string | undefined }> = [];
  const hooks = {
    relaunch: (tile: string) => {
      relaunched.push({ tile, leadThen: svc.getLead()?.id });
      return svc.restart(tile, undefined, REPLACE);
    },
  };
  const bridgeOf = (id: string) => svc.captureSessions().find((d) => d.id === id)!.mcpConfig;
  return { ...created, old, next, hooks, relaunched, revoked, bridgeOf, mints: () => minted, stopMinting: () => (mintable = false) };
}

test("a lead move relaunches the winner with a fresh bridge while the crown is still on the old lead, then strips and relaunches the old lead", async () => {
  const w = leadWorld();
  const { svc, old, next } = w;
  expect(spawned, "precondition: both tiles run").toHaveLength(2);

  const out = await svc.setLead(next.id, w.hooks);

  expect(out.id).toBe(next.id);
  expect(svc.getLead()!.id).toBe(next.id);
  expect(w.relaunched, "the winner is relaunched before the crown moves, the old lead after").toEqual([
    { tile: next.id, leadThen: old.id },
    { tile: old.id, leadThen: next.id },
  ]);
  expect(spawned, "each tile was replaced once").toHaveLength(4);
  expect(spawned[2]!.args.join(" "), "the winner's new process carries its new bridge").toContain("/state/bridge-2.json");
  expect(spawned[3]!.args.join(" "), "the old lead's new process carries no bridge").not.toContain("--mcp-config");
  expect(svc.hasDeckLeadTools(next.id)).toBe(true);
  expect(svc.mintedCallerOf(next.id)).toBe("caller-2");
  expect(w.bridgeOf(next.id)).toBe("/state/bridge-2.json");
  expect(svc.hasDeckLeadTools(old.id), "the old lead loses the plugin").toBe(false);
  expect(svc.mintedCallerOf(old.id), "the old lead keeps no caller id").toBeNull();
  expect(w.bridgeOf(old.id), "the old lead keeps no bridge config").toBeUndefined();
  expect(w.revoked, "the old lead's caller is revoked while the runtime still names it").toEqual(["caller-1"]);
});

test("a role change on the lead tile relaunches it and keeps the laurel and its bridge", async () => {
  const w = leadWorld();
  const { svc, old } = w;
  const first = spawned[0]!;
  expect(spawned, "precondition: both tiles run").toHaveLength(2);

  const out = await svc.setRole(old.id, "Reviewer", () => svc.restart(old.id, undefined, REPLACE));

  expect(first.kills, "the old process is replaced once").toBe(1);
  expect(spawned, "one new process, for the lead only").toHaveLength(3);
  expect(spawned[2]!.env.CLAUDE_PEERS_ROLE, "the new process registers with the new role").toBe("reviewer");
  expect(spawned[2]!.args.join(" "), "the new process carries the same bridge").toContain("/state/bridge-1.json");
  expect(out.role).toBe("reviewer");
  expect(svc.getLead()!.id, "the crown stays on the tile").toBe(old.id);
  expect(svc.hasDeckLeadTools(old.id)).toBe(true);
  expect(svc.mintedCallerOf(old.id), "the minted caller is the one the bridge was minted for").toBe("caller-1");
  expect(w.bridgeOf(old.id)).toBe("/state/bridge-1.json");
  expect(w.mints(), "no second bridge was minted").toBe(1);
  expect(w.revoked, "no caller was revoked").toEqual([]);
});

test("a winner whose relaunch is refused leaves the crown, the old lead's bridge and the lock as they were", async () => {
  const w = leadWorld();
  const { svc, old, next } = w;

  await expect(svc.setLead(next.id, { relaunch: () => Promise.reject(new Error("relaunch refused")) })).rejects.toThrow("relaunch refused");

  expect(svc.getLead()!.id).toBe(old.id);
  expect(svc.hasDeckLeadTools(old.id)).toBe(true);
  expect(svc.mintedCallerOf(old.id)).toBe("caller-1");
  expect(w.bridgeOf(old.id)).toBe("/state/bridge-1.json");
  expect(svc.hasDeckLeadTools(next.id), "the winner's preparation is undone").toBe(false);
  expect(svc.mintedCallerOf(next.id)).toBeNull();
  expect(w.bridgeOf(next.id)).toBeUndefined();
  expect(w.revoked, "the caller minted for the winner is revoked").toEqual(["caller-2"]);
  expect(spawned, "the old lead was not touched").toHaveLength(2);

  await svc.setLead(next.id, w.hooks);
  expect(svc.getLead()!.id, "a failed move leaves no move in progress behind").toBe(next.id);
});

test("a winner closed during its relaunch is not crowned and the old lead keeps the crown", async () => {
  const w = leadWorld();
  const { svc, old, next } = w;

  await expect(
    svc.setLead(next.id, {
      relaunch: async () => {
        await svc.remove(next.id);
        return svc.list()[0]!;
      },
    })
  ).rejects.toThrow('session "next" was removed');

  expect(svc.getLead()!.id).toBe(old.id);
  expect(svc.hasDeckLeadTools(old.id)).toBe(true);
  expect(svc.mintedCallerOf(old.id)).toBe("caller-1");
});

test("an old lead whose relaunch is refused stays stripped and the crown stays on the winner", async () => {
  const w = leadWorld();
  const { svc, old, next } = w;
  const hooks = {
    relaunch: (tile: string) => (tile === old.id ? Promise.reject(new Error("boom")) : svc.restart(tile, undefined, REPLACE)),
  };

  await expect(svc.setLead(next.id, hooks)).rejects.toThrow('the lead moved to "next" but "old" was not relaunched: boom');

  expect(svc.getLead()!.id).toBe(next.id);
  expect(svc.hasDeckLeadTools(next.id)).toBe(true);
  expect(svc.hasDeckLeadTools(old.id)).toBe(false);
  expect(svc.mintedCallerOf(old.id)).toBeNull();
  expect(w.bridgeOf(old.id)).toBeUndefined();
  expect(w.revoked).toEqual(["caller-1"]);
  expect(withdrawnOf(svc, old.id), "the old lead stays marked although its relaunch failed").toBe(true);

  const restored = restoreRoundTrip(svc);
  const oldAfter = restored("old");
  expect(oldAfter.tools, "a restore does not give the tools back to an old lead whose relaunch failed").toBe(false);
  expect(oldAfter.line).not.toContain("--mcp-config");

  await svc.setLead(oldAfter.id, w.hooks);
  expect(svc.getLead()!.id, "a move whose second relaunch failed leaves no move in progress behind").toBe(oldAfter.id);
});

test("an exited winner gets the crown and the bridge without a relaunch and its next restart carries the bridge", async () => {
  const w = leadWorld();
  const { svc, old, next } = w;
  spawned[1]!.exit(1);
  await settle();

  await svc.setLead(next.id, w.hooks);

  expect(w.relaunched.map((r) => r.tile), "only the live old lead is relaunched").toEqual([old.id]);
  expect(svc.getLead()!.id).toBe(next.id);
  expect(svc.mintedCallerOf(next.id)).toBe("caller-2");
  expect(svc.hasDeckLeadTools(next.id)).toBe(true);

  await svc.restart(next.id);
  expect(spawned.at(-1)!.args.join(" ")).toContain("/state/bridge-2.json");

  expect(withdrawnOf(svc, old.id), "precondition: the old lead is marked").toBe(true);
  spawned[2]!.exit(1);
  await settle();
  w.relaunched.length = 0;

  await svc.setLead(old.id, w.hooks);

  expect(w.relaunched.map((r) => r.tile), "the marked winner is exited and not relaunched, the live holder is").toEqual([next.id]);
  expect(withdrawnOf(svc, old.id), "an exited winner gets its marker cleared too").toBeUndefined();
  expect(withdrawnOf(svc, next.id)).toBe(true);
  const restored = restoreRoundTrip(svc);
  expect(restored("old").tools, "the exited winner holds its tools after a restore").toBe(true);
  expect(restored("old").line).toContain("--mcp-config");
});

test("an exited old lead is stripped, marked and its caller revoked without a relaunch", async () => {
  const w = leadWorld();
  const { svc, old, next } = w;
  spawned[0]!.exit(1);
  await settle();

  await svc.setLead(next.id, w.hooks);

  expect(w.relaunched.map((r) => r.tile)).toEqual([next.id]);
  expect(svc.getLead()!.id).toBe(next.id);
  expect(svc.hasDeckLeadTools(old.id)).toBe(false);
  expect(w.bridgeOf(old.id)).toBeUndefined();
  expect(w.revoked).toEqual(["caller-1"]);
  expect(withdrawnOf(svc, old.id), "an exited old lead is marked").toBe(true);

  const restored = restoreRoundTrip(svc);
  expect(restored("old").tools, "a restore does not give an exited old lead its tools back").toBe(false);
  expect(restored("old").line).not.toContain("--mcp-config");
});

test("a lead move onto a tile that already holds the bridge mints nothing and undoes nothing on failure", async () => {
  const w = leadWorld();
  const { svc, old, next } = w;
  await svc.setLead(next.id, w.hooks);
  expect(w.mints()).toBe(2);
  w.revoked.length = 0;

  await expect(svc.setLead(old.id, { relaunch: () => Promise.reject(new Error("refused")) })).rejects.toThrow("refused");

  expect(svc.getLead()!.id).toBe(next.id);
  expect(w.mints()).toBe(3);
  expect(w.revoked, "only the preparation of the winner just minted is undone").toEqual(["caller-3"]);
  expect(svc.mintedCallerOf(next.id)).toBe("caller-2");
  expect(svc.hasDeckLeadTools(next.id)).toBe(true);
});

test("a lead move is refused before any write for an unknown tile, the supervisor, a non-Claude tile, a tile with its own MCP config and an unmintable bridge", async () => {
  const w = leadWorld();
  const { svc, old, next } = w;
  const supervisor = svc.create({ supervisor: true });
  const shell = svc.create({ name: "shell", command: "bash" });
  const own = svc.create({ name: "own", mcpConfig: "/own.json" });
  const before = spawned.length;

  await expect(svc.setLead("no-such-tile", w.hooks)).rejects.toThrow("unknown session");
  await expect(svc.setLead(supervisor.id, w.hooks)).rejects.toThrow("supervisor");
  await expect(svc.setLead(shell.id, w.hooks)).rejects.toThrow("does not run Claude Code");
  await expect(svc.setLead(own.id, w.hooks)).rejects.toThrow("own MCP config");
  w.stopMinting();
  await expect(svc.setLead(next.id, w.hooks)).rejects.toThrow("cannot be minted");

  expect(w.relaunched).toEqual([]);
  expect(w.mints()).toBe(1);
  expect(svc.getLead()!.id).toBe(old.id);
  expect(w.bridgeOf(own.id), "the operator's own config is untouched").toBe("/own.json");
  expect(w.bridgeOf(next.id)).toBeUndefined();
  expect(spawned).toHaveLength(before);
});

test("a tile that runs in the sandbox never receives the crown", async () => {
  const sbx = mkdtempSync(join(tmpdir(), "kory-sbx-peers-"));
  tmpDirs.push(sbx);
  const w = leadWorld({ sandboxPeersDir: sbx });
  const sandboxed = w.svc.create({ name: "boxed" });

  await expect(w.svc.setLead(sandboxed.id, w.hooks)).rejects.toThrow("sandbox");

  expect(w.relaunched).toEqual([]);
  expect(w.svc.getLead()?.id).not.toBe(sandboxed.id);
  expect(w.svc.hasDeckLeadTools(sandboxed.id)).toBe(false);
});

test("the tile that already is the lead resolves untouched", async () => {
  const w = leadWorld();

  const out = await w.svc.setLead(w.old.id, w.hooks);

  expect(out.id).toBe(w.old.id);
  expect(w.relaunched).toEqual([]);
  expect(w.mints()).toBe(1);
  expect(spawned).toHaveLength(2);
});

test("with no current lead only the winner is prepared, relaunched and crowned", async () => {
  const solo = setup({ mintTeamLeadBridge: () => ({ mcpConfig: "/state/solo.json", callerId: "solo-1" }) });
  const a = solo.svc.create({ name: "a" });
  const relaunched: string[] = [];

  const out = await solo.svc.setLead(a.id, {
    relaunch: (tile) => {
      relaunched.push(tile);
      return solo.svc.restart(tile, undefined, REPLACE);
    },
  });

  expect(out.id).toBe(a.id);
  expect(relaunched).toEqual([a.id]);
  expect(solo.svc.getLead()!.id).toBe(a.id);
  expect(solo.svc.mintedCallerOf(a.id)).toBe("solo-1");
});

test("the preflight sees the winner and the old lead before anything is written and can refuse the move", async () => {
  const w = leadWorld();
  const { svc, old, next } = w;
  const seen: Array<{ ids: string[]; lead: string | undefined; mints: number; spawns: number }> = [];

  await expect(
    svc.setLead(next.id, {
      ...w.hooks,
      preflight: (ids) => {
        seen.push({ ids, lead: svc.getLead()?.id, mints: w.mints(), spawns: spawned.length });
        return Promise.reject(new Error("tile is busy"));
      },
    })
  ).rejects.toThrow("tile is busy");

  expect(seen).toEqual([{ ids: [next.id, old.id], lead: old.id, mints: 1, spawns: 2 }]);
  expect(w.relaunched).toEqual([]);
  expect(svc.hasDeckLeadTools(next.id)).toBe(false);

  await svc.setLead(next.id, w.hooks);
  expect(svc.getLead()!.id, "a refused preflight leaves no move in progress behind").toBe(next.id);
});

test("a lead move and a role change on one of its tiles exclude each other", async () => {
  const w = leadWorld();
  const { svc, old, next } = w;
  const third = svc.create({ name: "third" });
  holdKills = true;

  const moving = svc.setLead(next.id, w.hooks);
  await settle();
  await expect(svc.setLead(third.id, w.hooks)).rejects.toThrow("already in progress");
  await expect(svc.setRole(old.id, "reviewer", () => Promise.reject(new Error("must not run")))).rejects.toThrow("lead move is in progress");
  await expect(svc.setRole(next.id, "reviewer", () => Promise.reject(new Error("must not run")))).rejects.toThrow("lead move is in progress");

  spawned[1]!.exit(0);
  await settle();
  spawned[0]!.exit(0);
  const out = await reachedWithin(moving, "the lead move");
  expect(out.id).toBe(next.id);

  const role = await svc.setRole(old.id, "reviewer", () => Promise.resolve(svc.list()[0]!));
  expect(role.role, "a finished move leaves no move in progress behind").toBe("reviewer");
});

test("a lead move is refused on a tile whose role change is still relaunching", async () => {
  const w = leadWorld();
  const { svc, next } = w;
  holdKills = true;

  const changing = svc.setRole(next.id, "reviewer", () => svc.restart(next.id, undefined, REPLACE));
  await settle();
  await expect(svc.setLead(next.id, w.hooks)).rejects.toThrow("role change is in progress");

  spawned[1]!.exit(0);
  await reachedWithin(changing, "the role change");
  expect(w.mints()).toBe(1);
});

test("a lead move is refused before any write while a restart is in flight on the winner or on the old lead", async () => {
  for (const [label, busy] of [["winner", 1], ["old lead", 0]] as const) {
    const w = leadWorld();
    const { svc, old, next } = w;
    const [oldProc, nextProc] = spawned.slice(-2);
    holdKills = true;

    const restarting = svc.restart(busy === 1 ? next.id : old.id, undefined, REPLACE);
    await settle();
    await expect(svc.setLead(next.id, w.hooks), label).rejects.toThrow("a restart is in progress");

    expect(w.mints(), label).toBe(1);
    expect(w.relaunched, label).toEqual([]);
    expect(svc.getLead()!.id, label).toBe(old.id);

    (busy === 1 ? nextProc : oldProc)!.exit(0);
    await reachedWithin(restarting, `the restart of the ${label}`);
    holdKills = false;
    await svc.setLead(next.id, w.hooks);
    expect(svc.getLead()!.id, `${label}: a finished restart no longer blocks the move`).toBe(next.id);
  }
});

test("a role change is refused before any write while a restart is in flight on the tile", async () => {
  const { svc, tile, first } = roleTile();
  holdKills = true;

  const restarting = svc.restart(tile.id, undefined, REPLACE);
  await settle();
  await expect(svc.setRole(tile.id, "reviewer", () => Promise.reject(new Error("must not run")))).rejects.toThrow("a restart is in progress");
  expect(svc.list()[0]!.role).toBe("developer");

  first.exit(0);
  await reachedWithin(restarting, "the restart");
  const out = await svc.setRole(tile.id, "reviewer", () => Promise.resolve(svc.list()[0]!));
  expect(out.role, "a finished restart no longer blocks the role change").toBe("reviewer");
});

function leaseWorld() {
  const events: string[] = [];
  let issued = 0;
  const created = setup();
  (created.svc as unknown as { permissionLeases: unknown }).permissionLeases = {
    createLease: (tileId: string) => {
      events.push("create");
      return { tileId, n: issued++ };
    },
    descriptor: () => "lease",
    revoke: (handle: { n: number }) => events.push("revoke:" + handle.n),
    revokeAll: () => events.push("revokeAll"),
  };
  const tile = created.svc.create({});
  makeResumable(created.home, created.cwd, tile.sessionId);
  const first = spawned.at(-1)! as unknown as { kill: () => void; kills: number };
  const realKill = first.kill;
  first.kill = () => {
    events.push("kill");
    realKill();
  };
  return { ...created, tile, first, events };
}

test("a replacement revokes the tile's lease before it kills the old process", async () => {
  const { svc, tile, events } = leaseWorld();
  expect(events, "precondition: the first launch issued a lease").toEqual(["create"]);

  await svc.restart(tile.id, undefined, REPLACE);

  expect(events).toEqual(["create", "revoke:0", "kill", "create"]);
});

test("a restart refused because the tile is live revokes no lease and kills nothing", async () => {
  const { svc, tile, first, events } = leaseWorld();

  await expect(svc.restart(tile.id)).rejects.toThrow("is live");

  expect(events, "the live tile keeps its lease").toEqual(["create"]);
  expect(first.kills).toBe(0);
});

function withdrawnOf(svc: SessionService, id: string): true | undefined {
  return svc.captureSessions().find((d) => d.id === id)!.leadToolsWithdrawn;
}

function restoreRoundTrip(svc: SessionService, edit?: (captured: ReturnType<SessionService["captureSessions"]>) => void) {
  const captured = svc.captureSessions();
  edit?.(captured);
  const restored = fromWorkspaceSessions(toWorkspaceSessions(captured));
  svc.restoreFrom(restored);
  return (name: string) => {
    const def = restored.find((d) => d.name === name)!;
    const index = restored.indexOf(def);
    const line = spawned[spawned.length - restored.length + index]!.args.join(" ");
    return { id: def.id, tools: svc.hasDeckLeadTools(def.id), bridge: svc.captureSessions().find((d) => d.id === def.id)!.mcpConfig, line };
  };
}

test("a demoted lead is not given its bridge back by a workspace round trip, while a never-crowned team-lead tile keeps its own", async () => {
  const w = leadWorld();
  const { svc, old, next } = w;
  svc.create({ name: "sub", agent: "team-lead" }, { teamLeadDeckBridge: true });
  await svc.setLead(next.id, w.hooks);
  expect(withdrawnOf(svc, old.id), "precondition: the demoted lead is marked").toBe(true);
  const minted = w.mints();
  const reports: string[] = [];
  onDeckError((_scope, text) => reports.push(text));

  let restored: ReturnType<typeof restoreRoundTrip>;
  try {
    restored = restoreRoundTrip(svc);
  } finally {
    onDeckError(() => {});
  }

  expect(reports.filter((text) => text.includes("bridge refused")), "a withdrawn tile is not a refused bridge").toEqual([]);
  const demoted = restored("old");
  expect(demoted.tools, "the demoted lead gets no lead tools back").toBe(false);
  expect(demoted.bridge).toBeUndefined();
  expect(demoted.line, "its process starts without the bridge").not.toContain("--mcp-config");
  const sub = restored("sub");
  expect(sub.tools, "a never-crowned team-lead profile keeps its tools").toBe(true);
  expect(sub.line).toContain("--mcp-config");
  expect(restored("next").tools, "the tile holding the crown is given its bridge without any team-lead profile").toBe(true);
  expect(w.mints() - minted, "the never-crowned team-lead tile and the crowned tile were minted, the demoted one was not").toBe(2);
});

test("a tile holding the crown is given its bridge at restore even when a stale marker sits on it", () => {
  const w = leadWorld();
  const { svc, old } = w;

  const restored = restoreRoundTrip(svc, (captured) => {
    captured.find((d) => d.id === old.id)!.leadToolsWithdrawn = true;
  });

  expect(restored("old").tools, "the crown outranks the marker").toBe(true);
  expect(restored("old").line).toContain("--mcp-config");
});

test("a lead move marks the demoted tile and clears the marker of the tile that gets the crown back", async () => {
  const w = leadWorld();
  const { svc, old, next } = w;
  expect(withdrawnOf(svc, old.id), "nobody is marked before a move").toBeUndefined();

  await svc.setLead(next.id, w.hooks);
  expect(withdrawnOf(svc, old.id), "the demoted lead is marked").toBe(true);
  expect(withdrawnOf(svc, next.id), "the new lead is not").toBeUndefined();

  await svc.setLead(old.id, w.hooks);
  expect(withdrawnOf(svc, old.id), "the crown coming back clears the marker").toBeUndefined();
  expect(withdrawnOf(svc, next.id), "the tile that lost it is marked").toBe(true);

  const restored = restoreRoundTrip(svc);
  expect(restored("old").tools, "the returned lead keeps its bridge across a restore").toBe(true);
  expect(restored("next").tools).toBe(false);
});

test("a lead move whose winner relaunch is refused marks nobody", async () => {
  const w = leadWorld();
  const { svc, old, next } = w;

  await expect(svc.setLead(next.id, { relaunch: () => Promise.reject(new Error("relaunch refused")) })).rejects.toThrow("relaunch refused");

  expect(withdrawnOf(svc, old.id), "the old lead was not demoted").toBeUndefined();
  expect(withdrawnOf(svc, next.id)).toBeUndefined();
  expect(restoreRoundTrip(svc)("old").tools, "so a restore still gives it its bridge").toBe(true);
});

function reportsDuring<T>(run: () => T): { out: T; reports: string[] } {
  const reports: string[] = [];
  onDeckError((_scope, text) => reports.push(text));
  try {
    return { out: run(), reports };
  } finally {
    onDeckError(() => {});
  }
}

/** A PATH directory holding claude.exe and the tile launcher, keyed as the Deck env keys PATH so it replaces it. */
function launcherWorld(shell: string) {
  const bin = mkdtempSync(join(tmpdir(), "kory-launcher-"));
  tmpDirs.push(bin);
  writeFileSync(join(bin, "claude.exe"), "");
  const launcher = join(bin, "kory-tile-launcher.exe");
  writeFileSync(launcher, "");
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const world = setup({ platform: "win32", shell, scopeEnv: { [pathKey]: bin } });
  return { ...world, bin, launcher };
}

test.skipIf(process.platform !== "win32")("a Windows claude tile starts through the tile launcher with the Deck pid and the Deck settings last (Windows only)", () => {
  const { svc, bin, launcher } = launcherWorld("");
  svc.setTileLauncher(() => launcher);

  svc.create({});
  const proc = spawned.at(-1)!;
  const line = proc.args as unknown as string;

  expect(proc.file).toBe(launcher);
  expect(typeof line, "node-pty receives one command line").toBe("string");
  expect(line.startsWith(`--deck-pid ${process.pid} -- ${join(bin, "claude.exe")} `), line).toBe(true);
  expect(line, "Claude keeps the last --settings it sees").toMatch(/ --settings (?:[^\s"]+|"[^"]+")$/);
  expect(proc.env.KORY_JOB_PS).toBeUndefined();
});

test.skipIf(process.platform !== "win32")("a Windows claude tile stays on the operator's shell when one is configured (Windows only)", () => {
  const { svc, launcher } = launcherWorld("powershell.exe");
  svc.setTileLauncher(() => launcher);

  svc.create({});

  expect(spawned.at(-1)!.file).toBe("powershell.exe");
});

test.skipIf(process.platform !== "win32")("a missing tile launcher sends Claude tiles to the shell and is reported once while it stays missing (Windows only)", () => {
  const { svc, bin } = launcherWorld("");
  svc.setTileLauncher(() => join(bin, "absent-launcher.exe"));

  const { out: first, reports } = reportsDuring(() => {
    const tile = svc.create({});
    svc.create({});
    return tile;
  });

  expect(spawned.map((proc) => proc.file)).toEqual(["powershell.exe", "powershell.exe"]);
  expect(reports.filter((text) => text.startsWith("kory-launch:"))).toEqual([
    `kory-launch: the tile launcher is missing; Claude tiles start through the shell: tile ${first.id}`
  ]);
});

test.skipIf(process.platform !== "win32")("a sandboxed Claude tile keeps its wrapped shell line and never asks for the tile launcher (Windows only)", () => {
  const { svc, launcher } = launcherWorld("");
  let consulted = false;
  svc.setTileLauncher(() => ((consulted = true), launcher));
  svc.setSandboxProvider(
    () => ({ engine: "docker", containerId: "kory-sbx", wrap: () => "docker exec kory-sbx claude", cleanup: () => Promise.resolve() }) as never,
    undefined,
    () => "/sandbox-peers"
  );

  svc.create({});
  const proc = spawned.at(-1)!;

  expect(proc.file).toBe("powershell.exe");
  expect(proc.args.at(-1)).toEndWith("docker exec kory-sbx claude");
  expect(consulted, "a sandboxed tile never reaches the launcher decision").toBe(false);
});

test.skipIf(process.platform !== "win32")("a tile whose program is not Claude stays on the shell and never asks for the tile launcher (Windows only)", () => {
  const { svc, launcher } = launcherWorld("");
  let consulted = false;
  svc.setTileLauncher(() => ((consulted = true), launcher));

  svc.create({ command: "node" });
  const proc = spawned.at(-1)!;

  expect(proc.file).toBe("powershell.exe");
  expect(proc.args.at(-1), "the shell runs the tile's own command").toContain("node");
  expect(consulted, "only a Claude argv launch asks whether the launcher exists").toBe(false);
});

/** A patched claude.exe, a private clodex home whose manifest the test writes, and no CLODEX_CLAUDE_PATH inherited from the runner. */
function clodexWorld(opts: { shell?: string; scopeEnv?: Record<string, string>; platform?: NodeJS.Platform } = {}) {
  const bin = mkdtempSync(join(tmpdir(), "kory-clodex-bin-"));
  tmpDirs.push(bin);
  const exe = join(bin, "claude.exe");
  writeFileSync(exe, "");
  const clodexHome = mkdtempSync(join(tmpdir(), "kory-clodex-home-"));
  tmpDirs.push(clodexHome);
  const inherited = Object.keys(process.env).find((key) => key.toUpperCase() === "CLODEX_CLAUDE_PATH");
  const world = setup({
    platform: opts.platform ?? "win32",
    shell: opts.shell ?? "",
    scopeEnv: { [inherited ?? "CLODEX_CLAUDE_PATH"]: undefined as unknown as string, ...opts.scopeEnv }
  });
  const reads: string[] = [];
  world.svc.setClodexManifest({ readFile: (path) => (reads.push(path), readFileIfExists(path)), env: { CLODEX_HOME: clodexHome } });
  const manifest = (body: string | null): void => {
    const path = join(clodexHome, "patch-state.json");
    if (body === null) rmSync(path, { force: true });
    else writeFileSync(path, body);
  };
  manifest(JSON.stringify({ binaryPath: exe, claudeVersion: "2.1.266" }));
  return { ...world, exe, bin, reads, manifest };
}

function clodexKeys(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => key.toUpperCase() === "CLODEX_CLAUDE_PATH" && value !== undefined));
}

test.skipIf(process.platform !== "win32")("a Windows clodex tile hands the wrapper the claude.exe its patch manifest names, on the default shell, an explicit shell, the launcher and a resume (Windows only)", async () => {
  const shellWorld = clodexWorld({ shell: "powershell.exe" });
  shellWorld.svc.create({ command: "clodex-claude" });
  expect(clodexKeys(spawned.at(-1)!.env), "explicit shell").toEqual({ CLODEX_CLAUDE_PATH: shellWorld.exe });

  const launched = clodexWorld();
  const launcher = join(launched.bin, "kory-tile-launcher.exe");
  writeFileSync(launcher, "");
  launched.svc.setTileLauncher(() => launcher);
  launched.svc.create({ command: "clodex-claude" });
  expect(clodexKeys(spawned.at(-1)!.env), "launcher offered").toEqual({ CLODEX_CLAUDE_PATH: launched.exe });

  const { svc, home, exe } = clodexWorld();
  const tile = svc.create({ command: "clodex-claude" });
  expect(clodexKeys(spawned.at(-1)!.env), "default shell, fresh").toEqual({ CLODEX_CLAUDE_PATH: exe });

  const [runtime] = svc.list();
  const projects = join(home, ".claude", "projects", encodeProjectDir(runtime!.cwd));
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, `${runtime!.sessionId}.jsonl`), "{}\n", "utf-8");
  spawned.at(-1)!.exit(1);
  await svc.restart(tile.id);
  expect(lastLine(), "the path under test is the resume").toContain("--resume");
  expect(clodexKeys(spawned.at(-1)!.env), "resume").toEqual({ CLODEX_CLAUDE_PATH: exe });
});

test.skipIf(process.platform !== "win32")("a clodex tile keeps a CLODEX_CLAUDE_PATH the env already holds under any spelling (Windows only)", () => {
  const { svc } = clodexWorld({ scopeEnv: { Clodex_Claude_Path: "D:\\mine\\claude.exe" } });
  svc.create({ command: "clodex-claude" });
  expect(clodexKeys(spawned.at(-1)!.env)).toEqual({ Clodex_Claude_Path: "D:\\mine\\claude.exe" });
});

test.skipIf(process.platform !== "win32")("a clodex tile replaces a blank CLODEX_CLAUDE_PATH and leaves a single spelling (Windows only)", () => {
  const { svc, exe } = clodexWorld({ scopeEnv: { clodex_claude_path: "  " } });
  svc.create({ command: "clodex-claude" });
  expect(clodexKeys(spawned.at(-1)!.env)).toEqual({ CLODEX_CLAUDE_PATH: exe });
});

test.skipIf(process.platform !== "win32")("a clodex tile sets nothing when the env spells CLODEX_CLAUDE_PATH twice, since the child's value is then unknown (Windows only)", () => {
  const { svc } = clodexWorld({ scopeEnv: { CLODEX_CLAUDE_PATH: "", Clodex_Claude_Path: "" } });
  svc.create({ command: "clodex-claude" });
  expect(clodexKeys(spawned.at(-1)!.env)).toEqual({ CLODEX_CLAUDE_PATH: "", Clodex_Claude_Path: "" });
});

test.skipIf(process.platform !== "win32")("a clodex tile sets nothing when the patched claude.exe is gone at spawn time (Windows only)", () => {
  const { svc, exe } = clodexWorld();
  rmSync(exe);
  svc.create({ command: "clodex-claude" });
  expect(clodexKeys(spawned.at(-1)!.env)).toEqual({});
});

test.skipIf(process.platform !== "win32")("a plain claude tile and a sandboxed clodex tile never read the clodex manifest (Windows only)", () => {
  const { svc, reads } = clodexWorld();
  svc.create({});
  expect(clodexKeys(spawned.at(-1)!.env)).toEqual({});
  svc.setSandboxProvider(
    () => ({ engine: "docker", containerId: "kory-sbx", wrap: () => "docker exec kory-sbx claude", cleanup: () => Promise.resolve() }) as never,
    undefined,
    () => "/sandbox-peers"
  );
  svc.create({ command: "clodex-claude" });
  expect(reads).toEqual([]);
});

test("a clodex tile on a host other than Windows never reads the clodex manifest, whatever runs the test", () => {
  const { svc, reads } = clodexWorld({ platform: "linux", shell: "/bin/sh" });
  svc.create({ command: "clodex-claude" });
  expect(reads).toEqual([]);
});

test("launching a clodex tile reports a stale proxy once per server, and no other tile asks about it", async () => {
  const { svc, home } = clodexWorld({ platform: "linux", shell: "/bin/sh" });
  let stale: string | null = "11:1";
  let checks = 0;
  svc.setClodexStaleCheck(() => (checks++, stale));
  const kinds = (reports: string[]) => reports.filter((text) => text.startsWith("the clodex proxy started before"));

  expect(kinds(reportsDuring(() => svc.create({})).reports)).toEqual([]);
  expect(checks, "a plain claude tile does not go through the proxy").toBe(0);

  const first = reportsDuring(() => {
    svc.create({ command: "clodex-claude" });
    svc.create({ command: "clodex-claude" });
  });
  expect(kinds(first.reports), "two launches against one server").toHaveLength(1);

  stale = null;
  expect(kinds(reportsDuring(() => svc.create({ command: "clodex-claude" })).reports)).toEqual([]);
  stale = "12:2";
  expect(kinds(reportsDuring(() => svc.create({ command: "clodex-claude" })).reports), "the next server").toHaveLength(1);

  const tile = svc.list().at(-1)!;
  const projects = join(home, ".claude", "projects", encodeProjectDir(tile.cwd));
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, `${tile.sessionId}.jsonl`), "{}\n", "utf-8");
  spawned.at(-1)!.exit(1);
  stale = "13:3";
  const reports: string[] = [];
  onDeckError((_scope, text) => reports.push(text));
  try {
    await svc.restart(tile.id);
  } finally {
    onDeckError(() => {});
  }
  expect(lastLine(), "the path under test is the resume").toContain("--resume");
  expect(kinds(reports), "a resumed tile").toHaveLength(1);
});

test("the shared check carries what a catalog read saw over to the tile launch", async () => {
  const clodexHome = mkdtempSync(join(tmpdir(), "kory-clodex-home-"));
  tmpDirs.push(clodexHome);
  const startedAt = new Date("2026-02-03T04:05:06.000Z");
  const config = join(clodexHome, "config.json");
  const write = (body: object, secondsAfterStart: number) => {
    writeFileSync(config, JSON.stringify(body));
    const at = new Date(startedAt.getTime() + secondsAfterStart * 1000);
    utimesSync(config, at, at);
  };
  const record = { mode: "proxy", port: 17645, pid: process.pid, caPath: "ca.pem", startedAt: startedAt.toISOString() };
  writeFileSync(join(clodexHome, "server-runtime.json"), JSON.stringify([record]));
  const before = process.env.CLODEX_HOME;
  process.env.CLODEX_HOME = clodexHome;
  try {
    write({ modelAliases: [], lastModel: "a" }, -10);
    await detectClis("", { probe: async () => false });
    await getCatalogs([], "", {
      clodexProbe: async () => ({ state: { installed: true, serverUp: true, patch: "not-needed" }, models: [] })
    });

    const { svc } = setup({ platform: "linux", shell: "/bin/sh", realClodexStale: true });
    const launch = () =>
      reportsDuring(() => svc.create({ command: "clodex-claude" })).reports.filter((text) => text.startsWith("the clodex proxy started before"));
    write({ modelAliases: [], lastModel: "b" }, 10);
    expect(launch(), "a rewrite that routes nothing new").toEqual([]);
    write({ modelAliases: [{ name: "sol" }], lastModel: "b" }, 20);
    expect(launch()).toHaveLength(1);
  } finally {
    resetDetectCache();
    if (before === undefined) delete process.env.CLODEX_HOME;
    else process.env.CLODEX_HOME = before;
  }
});

test.skipIf(process.platform !== "win32")("a clodex tile reports no missing patch manifest on a claude clodex cannot patch, and spawns the same way (Windows only)", () => {
  const { svc, manifest, exe } = clodexWorld();
  const kinds = (reports: string[]) => reports.filter((text) => text.startsWith("the clodex patch manifest"));
  let version: string | null = "2.1.339";
  svc.setHostClaudeVersionProvider(() => version);
  const launch = () => kinds(reportsDuring(() => svc.create({ command: "clodex-claude" })).reports);

  manifest("");
  expect(launch(), "a present manifest that does not parse is still reported").toHaveLength(1);
  manifest(JSON.stringify({ binaryPath: exe }));
  launch();
  manifest(null);
  expect(launch()).toEqual([]);
  expect(clodexKeys(spawned.at(-1)!.env)).toEqual({});
  version = "2.1.338";
  expect(launch(), "a claude clodex can still patch").toHaveLength(1);
});

test.skipIf(process.platform !== "win32")("a missing patch manifest is judged once the startup version probe settles (Windows only)", async () => {
  const run = async (resolved: string | null, probeFails = false) => {
    const { svc, manifest } = clodexWorld();
    manifest(null);
    let version: string | null = null;
    const probe = Promise.withResolvers<void>();
    svc.setHostClaudeVersionProvider(() => version, () => probe.promise);
    const reports: string[] = [];
    const count = () => reports.filter((text) => text.startsWith("the clodex patch manifest")).length;
    onDeckError((_scope, text) => reports.push(text));
    try {
      svc.create({ command: "clodex-claude" });
      svc.create({ command: "clodex-claude" });
      const atSpawn = count();
      version = resolved;
      if (probeFails) probe.reject(new Error("probe"));
      else probe.resolve();
      await Promise.allSettled([probe.promise]);
      return { atSpawn, settled: count() };
    } finally {
      onDeckError(() => {});
    }
  };

  expect(await run("2.1.351"), "a build clodex cannot patch").toEqual({ atSpawn: 0, settled: 0 });
  expect(await run("2.1.338"), "one report for the two tiles").toEqual({ atSpawn: 0, settled: 1 });
  expect(await run(null), "the probe read no version").toEqual({ atSpawn: 0, settled: 1 });
  expect(await run(null, true), "the probe rejected").toEqual({ atSpawn: 0, settled: 1 });
});

test.skipIf(process.platform !== "win32")("a clodex manifest that names no usable claude.exe is reported once per episode and sets nothing (Windows only)", () => {
  const { svc, manifest, exe } = clodexWorld();
  const kinds = (reports: string[]) => reports.filter((text) => text.startsWith("the clodex patch manifest"));

  manifest(JSON.stringify({ binaryPath: "C:\\npm\\claude.cmd" }));
  const first = reportsDuring(() => {
    svc.create({ command: "clodex-claude" });
    svc.create({ command: "clodex-claude" });
  });
  expect(kinds(first.reports), "two spawns of one episode").toHaveLength(1);
  expect(kinds(first.reports)[0]).toContain("invalid");
  expect(clodexKeys(spawned.at(-1)!.env)).toEqual({});

  manifest(JSON.stringify({ binaryPath: exe }));
  const healed = reportsDuring(() => svc.create({ command: "clodex-claude" }));
  expect(kinds(healed.reports)).toEqual([]);
  expect(clodexKeys(spawned.at(-1)!.env)).toEqual({ CLODEX_CLAUDE_PATH: exe });

  manifest("{not json");
  const second = reportsDuring(() => svc.create({ command: "clodex-claude" }));
  expect(kinds(second.reports), "a new episode reports again").toHaveLength(1);
});

test("a create that takes the crown mints the bridge for the new tile and strips, marks and revokes the old holder", () => {
  const w = leadWorld();
  const { svc, old } = w;

  const third = svc.create({ name: "third", lead: true });

  expect(svc.getLead()!.id).toBe(third.id);
  expect(svc.hasDeckLeadTools(third.id), "the crowned tile holds the lead tools without any team-lead profile").toBe(true);
  expect(svc.mintedCallerOf(third.id)).toBe("caller-2");
  expect(w.bridgeOf(third.id)).toBe("/state/bridge-2.json");
  expect(spawned.at(-1)!.args.join(" ")).toContain("/state/bridge-2.json");
  expect(withdrawnOf(svc, third.id)).toBeUndefined();
  expect(svc.hasDeckLeadTools(old.id), "the old holder loses the lead tools").toBe(false);
  expect(w.bridgeOf(old.id)).toBeUndefined();
  expect(svc.mintedCallerOf(old.id)).toBeNull();
  expect(withdrawnOf(svc, old.id), "and is marked so a restore keeps them off").toBe(true);
  expect(w.revoked, "its caller is revoked while the runtime still names it").toEqual(["caller-1"]);

  const restored = restoreRoundTrip(svc);
  expect(restored("third").tools).toBe(true);
  expect(restored("old").tools).toBe(false);
});

test("a restore does not mint the bridge for a crowned tile that does not run Claude Code", () => {
  const w = leadWorld();
  const { svc, old } = w;
  const minted = w.mints();
  const defs = svc.captureSessions();
  const crowned = defs.find((d) => d.id === old.id)!;
  crowned.command = "bash";
  crowned.args = "";

  svc.restoreFrom(defs);

  expect(svc.hasDeckLeadTools(old.id)).toBe(false);
  expect(w.mints(), "nothing was minted").toBe(minted);
});

test("a create that takes the crown from an exited holder writes its state and relaunches nothing", async () => {
  const w = leadWorld();
  const { svc, old } = w;
  spawned[0]!.exit(1);
  await settle();

  const third = svc.create({ name: "third", lead: true });

  expect(svc.getLead()!.id).toBe(third.id);
  expect(svc.hasDeckLeadTools(old.id)).toBe(false);
  expect(withdrawnOf(svc, old.id)).toBe(true);
  expect(w.revoked).toEqual(["caller-1"]);
  expect(spawned, "the exited tile was not relaunched by the create").toHaveLength(3);
});

test("a create with the lead flag on a window with no lead crowns and mints", () => {
  let minted = 0;
  const solo = setup({ mintTeamLeadBridge: () => ({ mcpConfig: `/state/solo-${++minted}.json`, callerId: `solo-${minted}` }) });

  const tile = solo.svc.create({ name: "alone", lead: true });

  expect(solo.svc.getLead()!.id).toBe(tile.id);
  expect(solo.svc.mintedCallerOf(tile.id)).toBe("solo-1");
  expect(minted).toBe(1);
});

test("a create without the lead flag leaves the crown, the bridges and the markers alone", () => {
  const w = leadWorld();
  const { svc, old } = w;

  svc.create({ name: "plain" });

  expect(svc.getLead()!.id).toBe(old.id);
  expect(svc.hasDeckLeadTools(old.id)).toBe(true);
  expect(withdrawnOf(svc, old.id)).toBeUndefined();
  expect(w.mints()).toBe(1);
});

test.each([
  ["a tile in the sandbox", { name: "boxed", lead: true }, { sandbox: true }, "sandbox"],
  ["a tile that does not run Claude Code", { name: "shell", lead: true, command: "bash" }, {}, "Claude Code"],
  ["a tile with its own MCP config", { name: "own", lead: true, mcpConfig: "/own.json" }, {}, "own MCP config"]
] as const)("a create asking for the crown on %s is created without it, reported, and the old holder keeps crown and bridge", (_label, input, flags, cause) => {
  const w = leadWorld();
  const { svc, old } = w;
  if ("sandbox" in flags) svc.setSandboxProvider(() => null, undefined, () => "/peers");

  const { out: tile, reports } = reportsDuring(() => svc.create({ ...input }));

  expect(svc.list().some((s) => s.id === tile.id), "the tile is created").toBe(true);
  expect(tile.lead, "without the crown").toBeFalsy();
  expect(svc.getLead()!.id).toBe(old.id);
  expect(svc.hasDeckLeadTools(old.id)).toBe(true);
  expect(withdrawnOf(svc, old.id)).toBeUndefined();
  expect(w.mints(), "nothing was minted for the refused crown").toBe(1);
  expect(reports.some((text) => text.includes("the crown was refused for a new tile") && text.includes(cause)), "the refusal and its cause are traced").toBe(true);
});

test("a create asking for the crown is refused before any write while a lead move is in progress", async () => {
  const w = leadWorld();
  const { svc, old, next } = w;
  holdKills = true;
  const moving = svc.setLead(next.id, w.hooks);
  await settle();
  const tiles = svc.list().length;

  expect(() => svc.create({ name: "late", lead: true })).toThrow("a lead move is already in progress");
  expect(svc.list(), "no tile was created").toHaveLength(tiles);
  expect(w.mints(), "nothing was minted").toBe(2);

  spawned[1]!.exit(0);
  await settle();
  spawned[0]!.exit(0);
  await reachedWithin(moving, "the lead move");
  expect(svc.getLead()!.id).toBe(next.id);
  expect(svc.create({ name: "after", lead: true }).id, "a finished move no longer blocks the create").toBe(svc.getLead()!.id);
  expect(old.id).not.toBe(svc.getLead()!.id);
});

test("a create asking for the crown is refused while the current holder is restarting or changing role, and a plain create is not", async () => {
  for (const [label, start] of [
    ["restart", (svc: ReturnType<typeof leadWorld>["svc"], id: string) => svc.restart(id, undefined, REPLACE)],
    ["role change", (svc: ReturnType<typeof leadWorld>["svc"], id: string) => svc.setRole(id, "reviewer", () => svc.restart(id, undefined, REPLACE))]
  ] as const) {
    const w = leadWorld();
    const { svc, old } = w;
    const [oldProc] = spawned.slice(-2);
    holdKills = true;
    const busy = start(svc, old.id);
    await settle();

    expect(() => svc.create({ name: "late", lead: true }), label).toThrow(label === "restart" ? "a restart is in progress" : "a role change is in progress");
    expect(() => svc.create({ name: "plain" }), `${label}: a create without the flag goes through`).not.toThrow();
    expect(svc.getLead()!.id, label).toBe(old.id);

    oldProc!.exit(0);
    await reachedWithin(busy, `the ${label}`);
    holdKills = false;
  }
});

test.each([
  ["a paired companion applies a template asking for the crown in replace", true],
  ["the operator applies the same template", false]
] as const)("%s: the tiles open and the crown is taken only by the operator", async (_label, remote) => {
  const w = leadWorld();
  const { svc } = w;
  svc.closeAll();
  const before = w.mints();
  const reports: string[] = [];
  onDeckError((_scope, text) => reports.push(text));
  const apply = async () => {
    await settle();
    return [svc.create({ name: "boss", lead: true }), svc.create({ name: "worker" })];
  };

  let tiles: Awaited<ReturnType<typeof apply>>;
  try {
    tiles = remote ? await runAsRemoteCall(apply) : await apply();
  } finally {
    onDeckError(() => {});
  }

  expect(svc.list().map((s) => s.name), "the template is applied either way").toEqual(["boss", "worker"]);
  expect(svc.getLead()?.id ?? null, "the crown").toBe(remote ? null : tiles[0]!.id);
  expect(w.mints() - before, "the bridge is minted for the crown only").toBe(remote ? 0 : 1);
  expect(reports.some((text) => text.includes("the crown was refused for a paired companion")), "the refusal is traced").toBe(remote);
});

test.each([
  ["a paired companion restores a workspace", true],
  ["the operator restores the same workspace", false]
] as const)("%s: the saved lead keeps its crown and its bridge only for the operator", async (_label, remote) => {
  const w = leadWorld();
  const { svc, next } = w;
  await svc.setLead(next.id, w.hooks);
  const reports: string[] = [];
  onDeckError((_scope, text) => reports.push(text));

  let tileOf: ReturnType<typeof restoreRoundTrip>;
  try {
    tileOf = remote ? runAsRemoteCall(() => restoreRoundTrip(svc)) : restoreRoundTrip(svc);
  } finally {
    onDeckError(() => {});
  }

  expect(svc.getLead()?.name ?? null, "the crown").toBe(remote ? null : "next");
  expect(tileOf("next").tools, "the bridge").toBe(!remote);
  expect(reports.some((text) => text.includes("the crown was refused for a paired companion")), "the refusal is traced").toBe(remote);
});

test("a restored lead that cannot hold the crown loses it before the uniqueness pass, so a valid second lead keeps it", () => {
  const w = leadWorld();
  const { svc, old, next } = w;
  const reports: string[] = [];
  onDeckError((_scope, text) => reports.push(text));

  const captured = svc.captureSessions();
  captured.find((d) => d.id === old.id)!.command = "bash";
  captured.find((d) => d.id === next.id)!.lead = true;
  try {
    svc.restoreFrom(captured);
  } finally {
    onDeckError(() => {});
  }

  expect(svc.getLead()?.id, "the second lead is the one left").toBe(next.id);
  expect(svc.captureSessions().filter((d) => d.lead), "one lead only").toHaveLength(1);
  expect(reports.some((text) => text.includes("the crown was refused for a restored tile") && text.includes("Claude Code")), "the refusal and its cause are traced").toBe(true);
});

/** Launches a tile, gives it a transcript, crashes it and restarts it. */
async function crashAndResume(
  svc: InstanceType<typeof SessionService>,
  home: string,
  input: Parameters<InstanceType<typeof SessionService>["create"]>[0]
): Promise<void> {
  const tile = svc.create(input);
  const [runtime] = svc.list();
  const projects = join(home, ".claude", "projects", encodeProjectDir(runtime!.cwd));
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, `${runtime!.sessionId}.jsonl`), "{}\n", "utf-8");
  spawned.at(-1)!.exit(1);
  await svc.restart(tile.id);
}

test("a resumed clodex tile is given its stored model again, which the transcript would otherwise override", async () => {
  const { svc, home } = setup({ platform: "linux" });
  await crashAndResume(svc, home, { model: "sol", bridge: "clodex" });
  expect(lastLine(), "the path under test is the resume").toContain("--resume");
  expect(lastLine()).toContain("clodex-claude");
  expect(lastLine()).toContain('--model "sol"');
});

test("a resumed tile without the bridge leaves the model to the transcript", async () => {
  const { svc, home } = setup({ platform: "linux" });
  await crashAndResume(svc, home, { model: "opus" });
  expect(lastLine(), "the path under test is the resume").toContain("--resume");
  expect(lastLine()).not.toContain("--model");
});

test("a resumed clodex tile whose stored model the flag allow-list refuses says so instead of dropping it silently", async () => {
  const { svc, home } = setup({ platform: "linux" });
  const reports: string[] = [];
  onDeckError((_scope, text) => reports.push(text));
  try {
    await crashAndResume(svc, home, { args: '--model "x y"', bridge: "clodex" });
  } finally {
    onDeckError(() => {});
  }
  expect(lastLine(), "the path under test is the resume").toContain("--resume");
  expect(lastLine()).not.toContain("--model");
  expect(reports.some((text) => text.includes("resume model value refused by the flag allow-list"))).toBe(true);
});

test("a resumed clodex tile whose args no longer parse is not launched, and the refusal is traced", () => {
  const { svc, home } = setup({ platform: "linux" });
  svc.create({ model: "sol", bridge: "clodex" });
  const saved = svc.captureSessions();
  const [runtime] = svc.list();
  const projects = join(home, ".claude", "projects", encodeProjectDir(runtime!.cwd));
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, `${saved[0]!.sessionId}.jsonl`), "{}\n", "utf-8");
  saved[0]!.args = '--model "sol';
  const reports: string[] = [];
  onDeckError((_scope, text) => reports.push(text));
  spawned.length = 0;
  try {
    svc.restoreFrom(saved);
  } finally {
    onDeckError(() => {});
  }
  expect(spawned).toHaveLength(0);
  expect(reports.some((text) => text.includes("contains an unterminated quote"))).toBe(true);
});

test("a resumed tile without the bridge keeps the transcript model even when its command is the clodex wrapper", async () => {
  const { svc, home } = setup({ platform: "linux" });
  await crashAndResume(svc, home, { model: "sol", command: "clodex-claude" });
  expect(lastLine(), "the path under test is the resume").toContain("--resume");
  expect(lastLine()).toContain("clodex-claude");
  expect(lastLine()).not.toContain("--model");
});

test("a resumed bridged tile whose command has no claude binary to wrap is given no bridged model", async () => {
  const { svc, home } = setup({ platform: "linux" });
  await crashAndResume(svc, home, { model: "sol", bridge: "clodex", command: "my-launcher" });
  expect(lastLine(), "the path under test is the resume").toContain("--resume");
  expect(lastLine()).toContain("my-launcher");
  expect(lastLine()).not.toContain("--model");
});

test("a resumed bridged tile under the sandbox, where the bridge is ignored, is given no bridged model", async () => {
  const sbx = mkdtempSync(join(tmpdir(), "kory-sbx-peers-"));
  tmpDirs.push(sbx);
  const { svc, home } = setup({ sandboxPeersDir: sbx, platform: "linux" });
  const commands: string[] = [];
  svc.setSandboxProvider(
    () => ({
      engine: "docker",
      containerId: "sandbox",
      wrap: (_tileId: string, _sessionId: string, command: string) => {
        commands.push(command);
        return command;
      },
      cleanup: () => Promise.resolve()
    }) as never,
    undefined,
    () => sbx
  );
  await crashAndResume(svc, home, { model: "sol", bridge: "clodex" });
  expect(commands.at(-1), "the path under test is the resume").toContain("--resume");
  expect(commands.at(-1)).not.toContain("--model");
});
