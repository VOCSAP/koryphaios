import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractBracedBody } from "./_braced-body";
import { reachedWithin } from "./_bounded-await";
import type { TileHold } from "../desktop/src/main/tile-injector.ts";
import { validPtyDimensions } from "../desktop/src/main/pty-manager.ts";
import { deskSessionFileName, startSlotToken } from "../desktop/src/main/desk-session.ts";
import { initDeckLog, onDeckError } from "../desktop/src/main/log.ts";
import { fromWorkspaceSessions, toWorkspaceSessions } from "../desktop/src/main/workspace-session-map.ts";
import { LaunchAttemptRegistry } from "../desktop/src/main/mod-launch-plan.ts";
import { screenMayBecomeReadable } from "../desktop/src/main/startup-ack.ts";
import { parseTemplate, toTemplate, templateToInputs } from "../desktop/src/shared/template.ts";
import { effectiveAgent, isTeamLeadAgent } from "../desktop/src/main/team-lead-bridge.ts";
import { createContextAlertWatcher } from "../desktop/src/main/context-alert.ts";
import { ADD_DIR_LINES, COMPOSER_LINES, UD_COLS, UD_ROWS } from "./_unknown-dialog-fixture.ts";

const SESSION_SERVICE_PATH = join(import.meta.dir, "..", "desktop", "src", "main", "session-service.ts");
const SHARED = join(import.meta.dir, "..", "desktop", "src", "shared");

for (const name of ["session-status", "palette", "role", "reorder", "workflow", "announce", "types"]) {
  mock.module(`@shared/${name}`, () => require(join(SHARED, `${name}.ts`)));
}

type SessionDataListener = (data: string) => void;
type SessionExitListener = (event: { exitCode: number }) => void;

interface SessionFakePty {
  pid: number;
  env: Record<string, string>;
  args: string[];
  killCalls: number;
  writes: string[];
  output(data: string): void;
  exit(code?: number): void;
}

const sessionPtys: SessionFakePty[] = [];
let nextSessionPid = 40_000;

mock.module("node-pty", () => ({
  spawn(_file?: string, _args?: unknown, options?: { env?: Record<string, string> }) {
    let onData: SessionDataListener | null = null;
    let onExit: SessionExitListener | null = null;
    const proc: SessionFakePty & Record<string, unknown> = {
      pid: nextSessionPid++,
      env: { ...(options?.env ?? {}) },
      args: Array.isArray(_args) ? _args.map(String) : [],
      killCalls: 0,
      writes: [] as string[],
      output: (data: string) => onData?.(data),
      exit: (exitCode = 0) => onExit?.({ exitCode }),
      onData: (listener: SessionDataListener) => {
        onData = listener;
        return { dispose() {} };
      },
      onExit: (listener: SessionExitListener) => {
        onExit = listener;
        return { dispose() {} };
      },
      write(data: string) {
        this.writes.push(data);
      },
      resize() {},
      kill() {
        this.killCalls++;
      }
    };
    sessionPtys.push(proc);
    return proc;
  }
}));

mock.module(join(import.meta.dir, "..", "desktop", "src", "main", "store.ts"), () => ({
  saveSessions: () => {},
  loadConfig: () => ({}),
  saveConfig: () => {},
  DEFAULT_CONFIG: {}
}));

const { SessionService } = await import("../desktop/src/main/session-service.ts");
const { encodeProjectDir } = await import("../desktop/src/main/session-transcript.ts");

function createSessionService(
  home: string,
  cwd: string,
  config: Record<string, unknown> = {},
  getPluginDirs: (
    _lead: boolean,
    _sandboxed: boolean,
    modDirs?: readonly string[],
    modCopies?: readonly { plugin: string; hostDir: string }[],
    cwd?: string
  ) => readonly string[] = (_lead, _sandboxed, modDirs = []) => modDirs
): InstanceType<typeof SessionService> {
  const service = new SessionService(
    () => ({ projectDir: cwd, shell: "powershell.exe", interactiveShell: false, ...config }),
    () => ({}),
    "claude",
    getPluginDirs,
    home
  );
  service.setTileSettingsFileProvider(() => join(home, "tile-settings.json"));
  return service;
}

function extractBody(source: string, signature: RegExp, label: string): string {
  const matches = source.match(new RegExp(signature.source, signature.flags.includes("g") ? signature.flags : signature.flags + "g")) ?? [];
  if (matches.length !== 1) throw new Error(`${label} extraction matched ${matches.length} declarations`);
  const match = signature.exec(source);
  if (!match) throw new Error(`${label} was not found`);
  return extractBracedBody(source, match.index + match[0].length - 1, true);
}

function interrupt(id: string, mode: "pause" | "hard", self: object): string {
  const source = readFileSync(SESSION_SERVICE_PATH, "utf-8");
  const body = extractBody(
    source,
    /interrupt\(id: string, mode: 'pause' \| 'hard'\): 'interrupted' \| 'no-terminal' \| InjectRefusal \{/,
    "interrupt()"
  );
  const run = new Function("id", "mode", "logInfo", body) as (this: object, id: string, mode: "pause" | "hard", logInfo: () => void) => string;
  return run.call(self, id, mode, () => {});
}

function resize(
  id: string,
  cols: number,
  rows: number,
  self: object,
  reportError: (scope: string, message: string) => void,
  validate: (cols: number, rows: number) => boolean = validPtyDimensions
): void {
  const source = readFileSync(SESSION_SERVICE_PATH, "utf-8");
  const body = extractBody(source, /resize\(id: string, cols: number, rows: number\): void \{/, "resize()");
  const run = new Function("id", "cols", "rows", "reportError", "validPtyDimensions", body) as (
    this: object,
    id: string,
    cols: number,
    rows: number,
    reportError: (scope: string, message: string) => void,
    validPtyDimensions: (cols: number, rows: number) => boolean
  ) => void;
  run.call(
    self,
    id,
    cols,
    rows,
    reportError,
    validate
  );
}

class Timers {
  private readonly callbacks = new Map<number, Array<() => void>>();

  setTimeout(callback: () => void, delay: number): { unref(): void } {
    const scheduled = this.callbacks.get(delay) ?? [];
    scheduled.push(callback);
    this.callbacks.set(delay, scheduled);
    return { unref: () => {} };
  }

  fire(delay: number): void {
    const callbacks = this.callbacks.get(delay) ?? [];
    this.callbacks.delete(delay);
    for (const callback of callbacks) callback();
  }
}

function openTypingGate(self: object): void {
  const target = self as { pty: { life?: (id: string) => object | null }; mayTypeAutomatically?: unknown };
  target.pty.life ??= () => null;
  target.mayTypeAutomatically ??= () => true;
}

function autoResume(
  id: string,
  self: object,
  timers: Timers,
  logInfo: (scope: string, message: string) => void = () => {}
): void {
  openTypingGate(self);
  const source = readFileSync(SESSION_SERVICE_PATH, "utf-8");
  const body = extractBody(source, /private autoResume\(id: string\): void \{/, "autoResume()");
  const run = new Function("id", "setTimeout", "logInfo", body) as (
    this: object,
    id: string,
    setTimeout: Timers["setTimeout"],
    logInfo: (scope: string, message: string) => void
  ) => void;
  run.call(self, id, timers.setTimeout.bind(timers), logInfo);
}

const ACK_SETTLE = 10;
const ACK_RETRY = 15;
const PROMPT_SETTLE = 20;

function startupAck(
  id: string,
  self: object,
  timers: Timers,
  maxRetries = 3,
  logWarn: (scope: string, message: string) => void = () => {},
  logInfo: (scope: string, message: string) => void = () => {}
): void {
  openTypingGate(self);
  (self as { startupAckMayRetry?: unknown }).startupAckMayRetry ??= () => false;
  (self as { startupWarningGone?: unknown }).startupWarningGone ??= () => false;
  const source = readFileSync(SESSION_SERVICE_PATH, "utf-8");
  const body = extractBody(
    source,
    /this\.startupAckDetector\.on\('ack', \(\{ id \}: StartupAckEvent\) => \{/,
    "startup ack handler"
  );
  const run = new Function(
    "id",
    "setTimeout",
    "STARTUP_ACK_SETTLE_MS",
    "STARTUP_ACK_RETRY_MS",
    "STARTUP_ACK_MAX_RETRIES",
    "PROMPT_INJECT_SETTLE_MS",
    "encodeInitialPromptKeystrokes",
    "logWarn",
    "logInfo",
    body
  ) as (
    this: object,
    id: string,
    setTimeout: Timers["setTimeout"],
    startupDelay: number,
    retryDelay: number,
    maxRetries: number,
    promptDelay: number,
    encodePrompt: (prompt: string) => string,
    logWarn: (scope: string, message: string) => void,
    logInfo: (scope: string, message: string) => void
  ) => void;
  run.call(self, id, timers.setTimeout.bind(timers), ACK_SETTLE, ACK_RETRY, maxRetries, PROMPT_SETTLE, (prompt) => `<${prompt}>`, logWarn, logInfo);
}

test("interrupt reports no-terminal when a live PTY rejects Escape", () => {
  const self = {
    pty: { isAlive: () => true, write: () => false },
    screenGuard: { read: () => ({ status: "ready" }) },
    runtime: new Map()
  };

  expect(interrupt("tile", "hard", self)).toBe("no-terminal");
});

test("resize rejects every invalid dimension before resizing the screen or PTY", () => {
  const validations: Array<[number, number]> = [];
  const reports: Array<[string, string]> = [];
  let screenResizes = 0;
  let ptyResizes = 0;
  const self = {
    screenGuard: {
      resize: () => screenResizes++,
      invalidate: () => {}
    },
    pty: { resize: () => (ptyResizes++, true) }
  };
  const invalid: Array<[number, number]> = [
    [Number.NaN, 24],
    [80, Number.NaN],
    [0, 24],
    [80, 0],
    [1025, 1024]
  ];
  const validate = (cols: number, rows: number): boolean => {
    validations.push([cols, rows]);
    return validPtyDimensions(cols, rows);
  };

  for (const [cols, rows] of invalid) resize("tile", cols, rows, self, (scope, message) => reports.push([scope, message]), validate);

  expect(validations).toEqual(invalid);
  expect(screenResizes).toBe(0);
  expect(ptyResizes).toBe(0);
  expect(reports).toEqual(invalid.map(() => ["session", 'ignored invalid terminal dimensions for tile "tile"']));
});

test("SessionService.write treats a rejected write as the terminal authority", () => {
  const source = readFileSync(SESSION_SERVICE_PATH, "utf-8");
  const body = extractBody(source, /write\(id: string, data: string\): void \{/, "write()");
  const run = new Function("id", "data", "reportError", body) as (
    this: object,
    id: string,
    data: string,
    reportError: (_scope: string, message: string) => void
  ) => void;
  const reports: string[] = [];
  const self = {
    pty: { write: () => false, isAlive: () => true },
    deadWriteReported: new Set<string>(),
    defs: [{ id: "tile", name: "Tile" }]
  };

  run.call(self, "tile", "input", (_scope, message) => reports.push(message));

  expect(reports).toEqual(['input dropped: session "Tile" has no live terminal']);
  expect(self.deadWriteReported.has("tile")).toBe(true);
});

test("SessionService.write reports a rejected write after the PTY has exited", () => {
  const source = readFileSync(SESSION_SERVICE_PATH, "utf-8");
  const body = extractBody(source, /write\(id: string, data: string\): void \{/, "write()");
  const run = new Function("id", "data", "reportError", body) as (
    this: object,
    id: string,
    data: string,
    reportError: (_scope: string, message: string) => void
  ) => void;
  const reports: string[] = [];
  const self = {
    pty: { write: () => false, isAlive: () => false },
    deadWriteReported: new Set<string>(),
    defs: [{ id: "tile", name: "Tile" }]
  };

  run.call(self, "tile", "input", (_scope, message) => reports.push(message));

  expect(reports).toEqual(['input dropped: session "Tile" has no live terminal']);
  expect(self.deadWriteReported.has("tile")).toBe(true);
});

test("autoResume emits no resumed event when any required write is rejected", () => {
  const cases = [
    { outcomes: [false], writes: ["\x1b"] },
    { outcomes: [true, false], writes: ["\x1b", "continue"] },
    { outcomes: [true, true, false], writes: ["\x1b", "continue", "\r"] }
  ];

  for (const { outcomes, writes: expectedWrites } of cases) {
    const timers = new Timers();
    const events: unknown[] = [];
    const writes: string[] = [];
    const self = {
      defs: [{ id: "tile", autoResume: true }],
      runtime: new Map([["tile", { rateLimited: true, resumeAt: 42 }]]),
      quotaGateActive: () => false,
      quotaDetector: { hasNativeResume: () => false },
      getConfig: () => ({ autoResumeQuota: true }),
      pty: {
        isAlive: () => true,
        write: (_id: string, data: string) => {
          writes.push(data);
          return outcomes.shift() ?? false;
        }
      },
      emit: (_event: string, payload: unknown) => events.push(payload)
    };

    autoResume("tile", self, timers);
    expect(events).toEqual([]);
    timers.fire(100);
    expect(writes).toEqual(expectedWrites);
    expect(events).toEqual([]);
  }
});

test("autoResume publishes resumed after Escape, continue and Return are accepted", () => {
  const timers = new Timers();
  const events: unknown[] = [];
  const self = {
    defs: [{ id: "tile", autoResume: true }],
    runtime: new Map([["tile", { rateLimited: true, resumeAt: 42 }]]),
    quotaGateActive: () => false,
    quotaDetector: { hasNativeResume: () => false },
    getConfig: () => ({ autoResumeQuota: true }),
    pty: { isAlive: () => true, write: () => true },
    emit: (_event: string, payload: unknown) => events.push(payload)
  };

  autoResume("tile", self, timers);
  expect(events).toEqual([]);
  timers.fire(100);
  expect(events).toEqual([{ id: "tile", limited: true, resetAt: 42, resumed: true }]);
});

// Mutants: the `hasNativeResume` return removed from autoResume() (Escape cancels the CLI's own resume); the `quotaGateActive` return removed (a default claude tile starts typing).
test("autoResume types nothing while the CLI resumes the episode itself, traces why, and nothing while the default gate is active", () => {
  const attempt = (over: { gate: boolean; native: boolean }) => {
    const timers = new Timers();
    const writes: string[] = [];
    const traces: string[] = [];
    const self = {
      defs: [{ id: "tile", autoResume: true }],
      runtime: new Map([["tile", { rateLimited: true, resumeAt: 42 }]]),
      quotaGateActive: () => over.gate,
      quotaDetector: { hasNativeResume: (id: string) => over.native && id === "tile" },
      getConfig: () => ({ autoResumeQuota: true }),
      pty: { isAlive: () => true, write: (_id: string, data: string) => (writes.push(data), true) },
      emit: () => {}
    };
    autoResume("tile", self, timers, (scope, message) => traces.push(`${scope}: ${message}`));
    timers.fire(100);
    return { writes, traces };
  };

  const native = attempt({ gate: false, native: true });
  expect(native.writes).toEqual([]);
  expect(native.traces).toHaveLength(1);
  expect(native.traces[0]).toContain("tile");
  expect(attempt({ gate: true, native: false }).writes).toEqual([]);
  expect(attempt({ gate: false, native: false }).writes, "control: the same tile types when the CLI does not resume").toEqual([
    "\x1b",
    "continue",
    "\r"
  ]);
});

test("a quota auto-resume types into the live PTY and prepares nothing, neither a launch nor a mod plan", async () => {
  const home = mkdtempSync(join(tmpdir(), "kory-pty-autoresume-no-prep-"));
  const cwd = join(home, "project");
  let pluginDirReads = 0;
  const service = createSessionService(home, cwd, {}, (_lead, _sandboxed, modDirs = []) => {
    pluginDirReads++;
    return modDirs;
  });
  const registryCalls: string[] = [];
  service.setLaunchAttemptRegistry(
    new Proxy({}, { get: (_target, method) => (..._args: unknown[]) => (registryCalls.push(String(method)), true) }) as never
  );
  let verifications = 0;
  service.setModWorkingCopyVerifier(() => (verifications++, { ok: true }));

  try {
    const { id } = service.create({});
    const pty = sessionPtys.at(-1)!;
    service.setAutoResume(id, true);
    (service as unknown as { runtime: Map<string, { rateLimited: boolean }> }).runtime.get(id)!.rateLimited = true;
    const spawned = sessionPtys.length;
    const reads = pluginDirReads;
    registryCalls.length = 0;
    const expectNothingPrepared = (when: string): void => {
      expect(sessionPtys.length, `${when}: a second PTY was spawned`).toBe(spawned);
      expect(pluginDirReads, `${when}: the plugin directories were composed again`).toBe(reads);
      expect(registryCalls, `${when}: a launch attempt was touched`).toEqual([]);
      expect(verifications, `${when}: a mod working copy was verified`).toBe(0);
    };

    (service as unknown as { autoResume(tileId: string): void }).autoResume(id);
    expect(pty.writes, "Escape is typed first").toEqual(["\x1b"]);
    expectNothingPrepared("right after Escape");

    const deadline = Date.now() + 2000;
    while (pty.writes.length < 3 && Date.now() < deadline) await Bun.sleep(5);
    expect(pty.writes, "the continuation is typed into the same PTY").toEqual(["\x1b", "continue", "\r"]);
    expectNothingPrepared("after the continuation");
  } finally {
    service.closeAll();
    for (const pty of sessionPtys.splice(0)) pty.exit();
    rmSync(home, { recursive: true, force: true });
  }
});

test("startup acknowledgement leaves a pending prompt when Return is rejected", () => {
  const timers = new Timers();
  const events: unknown[] = [];
  const pendingPrompt = new Map([["tile", "hello"]]);
  const self = {
    attentionDetector: { purgeScreenMemory: () => {} },
    runtime: new Map([["tile", { status: "running" }]]),
    pty: { write: () => false },
    defs: [{ id: "tile", name: "Tile" }],
    emit: (_event: string, payload: unknown) => events.push(payload),
    pendingPrompt
  };

  startupAck("tile", self, timers);
  timers.fire(10);

  expect(events).toEqual([]);
  expect(pendingPrompt.get("tile")).toBe("hello");
});

test("startup acknowledgement retains a pending prompt after its deferred write is rejected", () => {
  const timers = new Timers();
  const events: unknown[] = [];
  const pendingPrompt = new Map([["tile", "hello"]]);
  let writes = 0;
  const self = {
    attentionDetector: { purgeScreenMemory: () => {} },
    runtime: new Map([["tile", { status: "running" }]]),
    pty: { write: () => ++writes === 1 },
    defs: [{ id: "tile", name: "Tile" }],
    emit: (_event: string, payload: unknown) => events.push(payload),
    pendingPrompt
  };

  startupAck("tile", self, timers);
  timers.fire(10);
  expect(events).toEqual([{ id: "tile", name: "Tile" }]);
  expect(pendingPrompt.get("tile")).toBe("hello");
  timers.fire(20);

  expect(pendingPrompt.get("tile")).toBe("hello");
});

test("startup acknowledgement deletes a pending prompt after its deferred write is accepted", () => {
  const timers = new Timers();
  const pendingPrompt = new Map([["tile", "hello"]]);
  const self = {
    attentionDetector: { purgeScreenMemory: () => {} },
    runtime: new Map([["tile", { status: "running" }]]),
    pty: { write: () => true },
    defs: [{ id: "tile", name: "Tile" }],
    emit: () => {},
    pendingPrompt
  };

  startupAck("tile", self, timers);
  timers.fire(10);
  expect(pendingPrompt.get("tile")).toBe("hello");
  timers.fire(20);

  expect(pendingPrompt.has("tile")).toBe(false);
});

function retryingAckTile(refusals: number, mayRetry: () => boolean, warningGone: () => boolean = () => false) {
  const pendingPrompt = new Map([["tile", "hello"]]);
  const writes: string[] = [];
  const events: unknown[] = [];
  const quietFlags: Array<boolean | undefined> = [];
  let decisions = 0;
  let warningChecks = 0;
  const self = {
    attentionDetector: { purgeScreenMemory: () => {} },
    runtime: new Map([["tile", { status: "running" }]]),
    pty: { write: (_id: string, data: string) => (writes.push(data), true) },
    defs: [{ id: "tile", name: "Tile" }],
    emit: (_event: string, payload: unknown) => events.push(payload),
    pendingPrompt,
    mayTypeAutomatically: (_id: string, _life: unknown, _sequence: string, quiet?: boolean) => (quietFlags.push(quiet), ++decisions > refusals),
    startupAckMayRetry: mayRetry,
    startupWarningGone: () => (warningChecks++, warningGone())
  };
  return { self, writes, events, pendingPrompt, quietFlags, decisions: () => decisions, warningChecks: () => warningChecks };
}

test("startup acknowledgement is retried while the screen only lags, then types Return and the pending prompt once", () => {
  const timers = new Timers();
  const tile = retryingAckTile(2, () => true);

  startupAck("tile", tile.self, timers);
  timers.fire(ACK_SETTLE);
  expect(tile.writes, "the first refusal types nothing").toEqual([]);
  timers.fire(ACK_RETRY);
  expect(tile.writes, "the second refusal types nothing").toEqual([]);
  timers.fire(ACK_RETRY);
  expect(tile.writes).toEqual(["\r"]);
  expect(tile.events).toEqual([{ id: "tile", name: "Tile" }]);
  timers.fire(PROMPT_SETTLE);
  expect(tile.writes).toEqual(["\r", "<hello>"]);
  timers.fire(ACK_RETRY);
  expect(tile.decisions(), "no retry stays scheduled once the ack is typed").toBe(4);
});

test("startup acknowledgement stops after its retry budget and logs the abandon", () => {
  const timers = new Timers();
  const warnings: Array<[string, string]> = [];
  const tile = retryingAckTile(Infinity, () => true);

  startupAck("tile", tile.self, timers, 2, (scope, message) => warnings.push([scope, message]));
  timers.fire(ACK_SETTLE);
  timers.fire(ACK_RETRY);
  expect(warnings, "the budget is not spent yet").toEqual([]);
  timers.fire(ACK_RETRY);
  timers.fire(ACK_RETRY);

  expect(tile.decisions(), "one first attempt and two retries").toBe(3);
  expect(tile.writes).toEqual([]);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]![0]).toBe("attention");
  expect(warnings[0]![1]).toContain("startup acknowledgement abandoned for tile");
  expect(tile.pendingPrompt.get("tile"), "the prompt stays pending for manual typing").toBe("hello");
});

test("startup acknowledgement refused for a reason that cannot recover is final: no retry, no abandon log", () => {
  const timers = new Timers();
  const warnings: Array<[string, string]> = [];
  const tile = retryingAckTile(Infinity, () => false);

  startupAck("tile", tile.self, timers, 3, (scope, message) => warnings.push([scope, message]));
  timers.fire(ACK_SETTLE);
  timers.fire(ACK_RETRY);
  timers.fire(ACK_RETRY);

  expect(tile.decisions()).toBe(1);
  expect(tile.writes).toEqual([]);
  expect(warnings).toEqual([]);
});

test("startup acknowledgement retry ends silently when the tile exits meanwhile", () => {
  const timers = new Timers();
  const warnings: Array<[string, string]> = [];
  const tile = retryingAckTile(Infinity, () => true);

  startupAck("tile", tile.self, timers, 3, (scope, message) => warnings.push([scope, message]));
  timers.fire(ACK_SETTLE);
  tile.self.runtime.set("tile", { status: "exited" });
  timers.fire(ACK_RETRY);
  timers.fire(ACK_RETRY);

  expect(tile.decisions()).toBe(1);
  expect(warnings).toEqual([]);
});

test("a retry types nothing and keeps the prompt when the warning was answered by hand meanwhile", () => {
  const timers = new Timers();
  const infos: Array<[string, string]> = [];
  const tile = retryingAckTile(1, () => true, () => true);

  startupAck("tile", tile.self, timers, 3, undefined, (scope, message) => infos.push([scope, message]));
  timers.fire(ACK_SETTLE);
  timers.fire(ACK_RETRY);
  timers.fire(PROMPT_SETTLE);

  expect(tile.warningChecks()).toBe(1);
  expect(tile.writes).toEqual([]);
  expect(tile.events).toEqual([]);
  expect(tile.pendingPrompt.get("tile")).toBe("hello");
  expect(infos).toEqual([["attention", "startup acknowledgement not typed into tile: the warning is no longer on screen"]]);
});

test("the first attempt types Return without asking whether the warning is still on screen", () => {
  const timers = new Timers();
  const tile = retryingAckTile(0, () => true, () => true);

  startupAck("tile", tile.self, timers);
  timers.fire(ACK_SETTLE);

  expect(tile.warningChecks()).toBe(0);
  expect(tile.writes).toEqual(["\r"]);
});

test("only the first refusal and a final refusal on a retry are loud, the retries in between are quiet", () => {
  const timers = new Timers();
  let mayRetryCalls = 0;
  const tile = retryingAckTile(Infinity, () => ++mayRetryCalls < 3);

  startupAck("tile", tile.self, timers, 5);
  timers.fire(ACK_SETTLE);
  timers.fire(ACK_RETRY);
  timers.fire(ACK_RETRY);

  expect(tile.quietFlags.map(Boolean), "first attempt loud, one quiet retry, then a quiet retry that turned final and is re-asked loud").toEqual([false, true, true, false]);
  expect(tile.decisions()).toBe(4);
});

test("SessionService rejects a refused launch mod plan before spawning a PTY (mutation: ignore refused plan)", () => {
  const home = mkdtempSync(join(tmpdir(), "kory-pty-refused-mod-plan-"));
  const cwd = join(home, "project");
  const service = createSessionService(home, cwd);

  try {
    service.create({}, { modPlan: { refused: "sandbox namespace unavailable" } } as never);
    expect(sessionPtys).toHaveLength(0);
    expect(service.list()[0]?.status).toBe("exited");
  } finally {
    service.closeAll();
    for (const pty of sessionPtys.splice(0)) pty.exit();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a mod directory does not count as the deck telemetry plugin (mutation: use the first plugin dir)", () => {
  const home = mkdtempSync(join(tmpdir(), "kory-pty-telemetry-plugin-"));
  const cwd = join(home, "project");
  const service = createSessionService(home, cwd, {}, () => ["/mods/prosopon/fingerprint"]);
  let written = "";
  service.setHostTelemetryProvider(() => true);
  service.setStatusLineSettingsProvider(() => '{"statusLine":{"type":"command","command":"status"}}');
  service.setTileSettingsFileProvider((settings) => { written = settings; return join(home, "tile-settings.json"); });

  try {
    service.create({});
    expect(written).toContain('"statusLine"');
    expect(sessionPtys).toHaveLength(1);
  } finally {
    service.closeAll();
    for (const pty of sessionPtys.splice(0)) pty.exit();
    rmSync(home, { recursive: true, force: true });
  }
});

test("SessionService passes launch mod directories to the PTY command (mutation: ignore plan)", () => {
  const home = mkdtempSync(join(tmpdir(), "kory-pty-mod-plan-"));
  const cwd = join(home, "project");
  const service = createSessionService(home, cwd, {}, (_lead, _sandboxed, modDirs = []) => ["/deck-plugin", ...modDirs]);

  try {
    service.create({}, { modPlan: { attemptId: "a", mode: "host", modDirs: ["/mods/prosopon"], diagnostics: [] } } as never);
    expect(sessionPtys.at(-1)?.args.join(" ")).toContain('--plugin-dir "/mods/prosopon"');
  } finally {
    service.closeAll();
    for (const pty of sessionPtys.splice(0)) pty.exit();
    rmSync(home, { recursive: true, force: true });
  }
});

test("SessionService rejects active mods without a launch plan (mutation: permit distribution fallback)", () => {
  const home = mkdtempSync(join(tmpdir(), "kory-pty-missing-mod-plan-"));
  const cwd = join(home, "project");
  const service = createSessionService(home, cwd, { enabledMods: { prosopon: true } });

  try {
    service.create({});
    expect(sessionPtys).toHaveLength(0);
    expect(service.list()[0]?.status).toBe("exited");
  } finally {
    service.closeAll();
    for (const pty of sessionPtys.splice(0)) pty.exit();
    rmSync(home, { recursive: true, force: true });
  }
});

test.each([
  ["null", null, 1],
  ["an array holding true", [true], 1],
  ["a number", 7, 1],
  ["a string", "true", 1],
  ["a record whose entries are not the boolean true", { prosopon: false, other: "true", third: 1 }, 1],
  ["a record holding true", { prosopon: true }, 0]
] as Array<[string, unknown, number]>)("a tile created with no launch plan while enabledMods holds %s", (_label, enabledMods, spawned) => {
  const home = mkdtempSync(join(tmpdir(), "kory-pty-enabled-mods-domain-"));
  const cwd = join(home, "project");
  const service = createSessionService(home, cwd, { enabledMods });

  try {
    service.create({});
    expect(sessionPtys, `enabledMods=${JSON.stringify(enabledMods)}: only a record holding the boolean true makes a launch plan mandatory`).toHaveLength(spawned);
  } finally {
    service.closeAll();
    for (const pty of sessionPtys.splice(0)) pty.exit();
    rmSync(home, { recursive: true, force: true });
  }
});

test("SessionService rejects a sandbox plugin-dir before spawning a PTY (mutation: omit sandbox guard at consumption)", () => {
  const home = mkdtempSync(join(tmpdir(), "kory-pty-sandbox-plugin-dir-"));
  const cwd = join(home, "project");
  const service = createSessionService(home, cwd);
  service.setSandboxProvider(() => ({ wrap: () => "wrapped", cleanup: async () => {} }), undefined, () => "/sandbox/peers");

  try {
    service.create({ args: "--plugin-dir=/user-plugin" });
    expect(sessionPtys).toHaveLength(0);
  } finally {
    service.closeAll();
    for (const pty of sessionPtys.splice(0)) pty.exit();
    rmSync(home, { recursive: true, force: true });
  }
});

test.each([
  ["a bare flag", "--plugin-dir"],
  ["a single-quoted flag", "'--plugin-dir' /user-plugin"],
  ["double quotes splitting the flag", '--plug"in-dir" /user-plugin']
])("a sandboxed tile is not launched with a user plugin-dir spelled as %s, fresh or resumed, from its args or its base command", (_name, spelling) => {
  const home = mkdtempSync(join(tmpdir(), "kory-pty-sandbox-spelling-"));
  const cwd = join(home, "project");
  const service = createSessionService(home, cwd);
  service.setSandboxProvider(
    () => ({ wrap: (_tileId: string, _sessionId: string, command: string) => command, cleanup: async () => {} }),
    undefined,
    () => "/sandbox/peers"
  );

  try {
    service.create({});
    const [def] = service.captureSessions();
    if (!def?.sessionId) throw new Error("the clean sandboxed tile has no session id to resume");
    const projects = join(home, ".claude", "projects", encodeProjectDir(def.cwd));
    mkdirSync(projects, { recursive: true });
    writeFileSync(join(projects, `${def.sessionId}.jsonl`), "{}\n", "utf-8");
    const spawned = sessionPtys.length;

    service.create({ args: spelling });
    service.create({ command: `claude ${spelling}` });
    expect(sessionPtys.length - spawned, "a fresh launch must not start a PTY for a user plugin-dir").toBe(0);

    service.restoreFrom([{ ...def, args: spelling }]);
    expect(sessionPtys.length - spawned, "a resumed launch must not start a PTY for a user plugin-dir in the args").toBe(0);
    service.restoreFrom([{ ...def, command: `claude ${spelling}` }]);
    expect(sessionPtys.length - spawned, "a resumed launch must not start a PTY for a user plugin-dir in the base command").toBe(0);

    service.restoreFrom([{ ...def }]);
    expect(sessionPtys.length - spawned, "control: the same resume without the flag does start a PTY").toBe(1);
    expect(sessionPtys.at(-1)?.args.join(" "), "control: that PTY is a real resume").toContain("--resume");
  } finally {
    service.closeAll();
    for (const pty of sessionPtys.splice(0)) pty.exit();
    rmSync(home, { recursive: true, force: true });
  }
});

test.each([
  ["a backslash inside the flag", String.raw`--plugin\-dir /user-plugin`],
  ["a caret inside the flag", "--plugin^-dir /user-plugin"]
])("a sandboxed tile takes a plugin-dir spelled as %s as a literal value in its args and refuses it in its base command", (_name, spelling) => {
  const home = mkdtempSync(join(tmpdir(), "kory-pty-sandbox-literal-"));
  const cwd = join(home, "project");
  const service = createSessionService(home, cwd);
  service.setSandboxProvider(
    () => ({ wrap: (_tileId: string, _sessionId: string, command: string) => command, cleanup: async () => {} }),
    undefined,
    () => "/sandbox/peers"
  );

  try {
    const before = sessionPtys.length;
    service.create({ command: `claude ${spelling}` });
    expect(sessionPtys.length - before, "the base command is shell syntax the Deck does not read").toBe(0);
    service.create({ args: spelling });
    expect(sessionPtys.length - before, "the args are literal values, not the flag").toBe(1);
    expect(sessionPtys.at(-1)?.args.join(" "), "the spelling reaches the container as one quoted literal").toContain(`'${spelling.split(" ")[0]}'`);
  } finally {
    service.closeAll();
    for (const pty of sessionPtys.splice(0)) pty.exit();
    rmSync(home, { recursive: true, force: true });
  }
});

test("SessionService restart refuses a live PTY", async () => {
  const home = mkdtempSync(join(tmpdir(), "kory-pty-restart-"));
  const cwd = join(home, "project");
  const service = createSessionService(home, cwd);

  try {
    const initial = service.create({});
    const first = sessionPtys.at(-1)!;
    await expect(service.restart(initial.id)).rejects.toThrow("is live");

    expect(sessionPtys).toHaveLength(1);
    expect(service.list().find((runtime) => runtime.id === initial.id)!.pid).toBe(first.pid);
  } finally {
    service.closeAll();
    for (const pty of sessionPtys.splice(0)) pty.exit();
    rmSync(home, { recursive: true, force: true });
  }
});

async function openServiceHold(service: InstanceType<typeof SessionService>, id: string) {
  let release!: () => void;
  const finished = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: (hold: TileHold) => void;
  const ready = new Promise<TileHold>((resolve) => {
    started = resolve;
  });
  const held = service.holdTile(id, async (hold) => {
    started(hold);
    await finished;
  });
  return { hold: await reachedWithin(ready, "the hold start"), release, held };
}

describe("a hold on a tile ends with its terminal", () => {
  const withTile = async (run: (service: InstanceType<typeof SessionService>, id: string, pty: SessionFakePty) => Promise<void>) => {
    const home = mkdtempSync(join(tmpdir(), "kory-pty-hold-"));
    const service = createSessionService(home, join(home, "project"));
    try {
      const { id } = service.create({});
      await run(service, id, sessionPtys.at(-1)!);
    } finally {
      service.closeAll();
      for (const pty of sessionPtys.splice(0)) pty.exit();
      rmSync(home, { recursive: true, force: true });
    }
  };

  test("revokeHold ends the running hold and says so", () =>
    withTile(async (service, id) => {
      const { hold, release, held } = await openServiceHold(service, id);
      expect(service.revokeHold(id, "operator typed")).toBe(true);
      expect(hold.isCurrent()).toBe(false);
      expect(service.revokeHold(id, "again")).toBe(false);
      release();
      await held;
    }));

  test("the operator's out-of-turn stop ends the running hold", () =>
    withTile(async (service, id) => {
      const { hold, release, held } = await openServiceHold(service, id);
      const stop = service.injectCommandOutOfTurn(id, "/stop", 0);
      expect(hold.isCurrent()).toBe(false);
      expect(await reachedWithin(hold.revoked, "the revocation")).toBe("operator stop");
      await reachedWithin(stop, "the stop");
      release();
      await held;
    }));

  test("the operator's out-of-turn stop types its text, with a running hold and without one", () =>
    withTile(async (service, id, pty) => {
      const rule = String.fromCodePoint(0x2500).repeat(120);
      const lines = Array<string>(40).fill("");
      lines[0] = rule;
      lines[1] = String.fromCodePoint(0x276f);
      lines[2] = rule;
      const clearComposer = { status: "ready", snapshot: { cols: 120, rows: 40, lines, cursor: { x: 0, y: 1 }, revision: 1 } };
      (service as unknown as { screenGuard: { read: () => unknown } }).screenGuard.read = () => clearComposer;

      expect(await reachedWithin(service.injectCommandOutOfTurn(id, "/stop-one", 0), "the stop without a hold")).toBe("written");
      expect(pty.writes.join("")).toContain("/stop-one");

      const { hold, release, held } = await openServiceHold(service, id);
      expect(await reachedWithin(service.injectCommandOutOfTurn(id, "/stop-two", 0), "the stop with a hold")).toBe("written");
      expect(hold.isCurrent()).toBe(false);
      expect(pty.writes.join("")).toContain("/stop-two");
      release();
      await held;
    }));

  test("a spontaneous exit of the PTY, clean or not, revokes it", () =>
    withTile(async (service, id, pty) => {
      const { hold, release, held } = await openServiceHold(service, id);
      pty.exit(1);
      expect(hold.isCurrent()).toBe(false);
      expect(await reachedWithin(hold.revoked, "the revocation")).toBe("pty exited");
      release();
      await held;
    }));

  test("closing the tile revokes it before the escalation starts", () =>
    withTile(async (service, id) => {
      const { hold, release, held } = await openServiceHold(service, id);
      await service.remove(id);
      expect(hold.isCurrent()).toBe(false);
      expect(await reachedWithin(hold.revoked, "the revocation")).toBe("session closing");
      release();
      await held;
    }));

  test("closing every session revokes it", () =>
    withTile(async (service, id) => {
      const { hold, release, held } = await openServiceHold(service, id);
      service.closeAll();
      expect(hold.isCurrent()).toBe(false);
      expect(await reachedWithin(hold.revoked, "the revocation")).toBe("sessions closed");
      release();
      await held;
    }));

  test("restoring a workspace revokes it, the killed PTY emitting no exit", () =>
    withTile(async (service, id) => {
      const { hold, release, held } = await openServiceHold(service, id);
      service.restoreFrom([]);
      expect(hold.isCurrent()).toBe(false);
      expect(await reachedWithin(hold.revoked, "the revocation")).toBe("workspace restored");
      release();
      await held;
    }));
});

test("a launched tile exports its supervisor bit as 1 or 0 whatever the Deck's own environment holds", async () => {
  const home = mkdtempSync(join(tmpdir(), "kory-pty-supervisor-bit-"));
  const cwd = join(home, "project");
  const service = createSessionService(home, cwd);
  const inherited = process.env.CLAUDE_PEERS_SUPERVISOR;
  process.env.CLAUDE_PEERS_SUPERVISOR = "1";

  try {
    service.create({});
    expect(sessionPtys.at(-1)!.env.CLAUDE_PEERS_SUPERVISOR).toBe("0");
    service.create({ supervisor: true });
    expect(sessionPtys.at(-1)!.env.CLAUDE_PEERS_SUPERVISOR).toBe("1");
    service.create({ lead: true });
    expect(sessionPtys.at(-1)!.env.CLAUDE_PEERS_SUPERVISOR).toBe("0");
  } finally {
    if (inherited === undefined) delete process.env.CLAUDE_PEERS_SUPERVISOR;
    else process.env.CLAUDE_PEERS_SUPERVISOR = inherited;
    service.closeAll();
    for (const pty of sessionPtys.splice(0)) pty.exit();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a launched tile exports its own cwd as its identity cwd whatever the Deck's own environment holds", async () => {
  const home = mkdtempSync(join(tmpdir(), "kory-pty-tile-cwd-"));
  const cwd = join(home, "project");
  const worktree = join(home, "project", ".worktrees", "fix");
  const service = createSessionService(home, cwd);
  const inherited = process.env.CLAUDE_PEERS_DESK_TILE_CWD;
  process.env.CLAUDE_PEERS_DESK_TILE_CWD = join(home, "another-tile");

  try {
    service.create({});
    expect(sessionPtys.at(-1)!.env.CLAUDE_PEERS_DESK_TILE_CWD).toBe(cwd);
    service.create({ cwd: worktree });
    expect(sessionPtys.at(-1)!.env.CLAUDE_PEERS_DESK_TILE_CWD).toBe(worktree);
  } finally {
    if (inherited === undefined) delete process.env.CLAUDE_PEERS_DESK_TILE_CWD;
    else process.env.CLAUDE_PEERS_DESK_TILE_CWD = inherited;
    service.closeAll();
    for (const pty of sessionPtys.splice(0)) pty.exit();
    rmSync(home, { recursive: true, force: true });
  }
});

const THALPOS_USABLE = { usable: true as const, maxHours: 12 };
const THALPOS_UNUSABLE = { usable: false as const, reason: "disabled" as const };

type ThalposSetup = {
  config: Record<string, unknown>;
  detector: (() => typeof THALPOS_USABLE | typeof THALPOS_UNUSABLE) | null;
  sandboxed: boolean;
  create: Record<string, unknown>;
};
const THALPOS_BASE: ThalposSetup = { config: { thalposAutostart: true }, detector: () => THALPOS_USABLE, sandboxed: false, create: {} };

function thalposTile(
  setup: ThalposSetup,
  spawn: "fresh" | "resume",
  observe?: (service: InstanceType<typeof SessionService>, tileId: string) => void
): string | undefined {
  const home = mkdtempSync(join(tmpdir(), "kory-pty-thalpos-"));
  const cwd = join(home, "project");
  const service = createSessionService(home, cwd, setup.config);
  if (setup.detector) service.setThalposDetector(setup.detector);
  if (setup.sandboxed) {
    service.setSandboxProvider(
      () => ({ wrap: (_tileId: string, _sessionId: string, command: string) => command, cleanup: async () => {} }),
      undefined,
      () => "/sandbox/peers"
    );
  }
  const inherited = process.env.THALPOS_AUTOSTART;
  process.env.THALPOS_AUTOSTART = "1";
  try {
    service.create(setup.create);
    if (spawn === "resume") {
      const [def] = service.captureSessions();
      if (!def?.sessionId) throw new Error("the tile has no session id to resume");
      const projects = join(home, ".claude", "projects", encodeProjectDir(def.cwd));
      mkdirSync(projects, { recursive: true });
      writeFileSync(join(projects, `${def.sessionId}.jsonl`), "{}\n", "utf-8");
      const spawned = sessionPtys.length;
      service.restoreFrom([{ ...def }]);
      expect(sessionPtys.length - spawned, "control: the resume starts a PTY").toBe(1);
      expect(sessionPtys.at(-1)?.args.join(" "), "control: that PTY is a real resume").toContain("--resume");
    }
    const exported = sessionPtys.at(-1)!.env.THALPOS_AUTOSTART;
    observe?.(service, service.captureSessions()[0]!.id);
    return exported;
  } finally {
    if (inherited === undefined) delete process.env.THALPOS_AUTOSTART;
    else process.env.THALPOS_AUTOSTART = inherited;
    service.closeAll();
    for (const pty of sessionPtys.splice(0)) pty.exit();
    rmSync(home, { recursive: true, force: true });
  }
}

test.each(["fresh", "resume"] as const)("a %s Claude tile exports THALPOS_AUTOSTART=1 when the box is checked and thalpos is usable", (spawn) => {
  expect(thalposTile(THALPOS_BASE, spawn)).toBe("1");
});

test.each([
  ["the box is unchecked", { ...THALPOS_BASE, config: { thalposAutostart: false } }],
  ["the box is absent from the config", { ...THALPOS_BASE, config: {} }],
  ["the box holds a string", { ...THALPOS_BASE, config: { thalposAutostart: "true" } }],
  ["thalpos is not usable", { ...THALPOS_BASE, detector: () => THALPOS_UNUSABLE }],
  ["no detector is wired", { ...THALPOS_BASE, detector: null }],
  ["the tile runs in the sandbox", { ...THALPOS_BASE, sandboxed: true }],
  ["the tile is not a Claude launch", { ...THALPOS_BASE, create: { command: "codex" } }]
] as [string, ThalposSetup][])("a tile never exports THALPOS_AUTOSTART, nor inherits the Deck's value, when %s", (_name, setup) => {
  for (const spawn of ["fresh", "resume"] as const) {
    const marked: boolean[] = [];
    expect(thalposTile(setup, spawn, (service, id) => marked.push(service.hasThalposAutostart(id))) || "", `${spawn} spawn`).toBe("");
    expect(marked, `${spawn} mark`).toEqual([false]);
  }
});

test.each(["fresh", "resume"] as const)("a %s tile that exported THALPOS_AUTOSTART is marked until a respawn that does not export it", (spawn) => {
  const setup: ThalposSetup = { ...THALPOS_BASE, config: { thalposAutostart: true } };
  const marked: boolean[] = [];
  thalposTile(setup, spawn, (service, id) => {
    marked.push(service.hasThalposAutostart(id));
    setup.config.thalposAutostart = false;
    service.restoreFrom(service.captureSessions().map((def) => ({ ...def })));
    marked.push(service.hasThalposAutostart(id));
  });
  expect(marked).toEqual([true, false]);
});

test("closing a tile drops its THALPOS_AUTOSTART mark", async () => {
  const home = mkdtempSync(join(tmpdir(), "kory-pty-thalpos-close-"));
  const service = createSessionService(home, join(home, "project"), { thalposAutostart: true });
  service.setThalposDetector(() => THALPOS_USABLE);
  try {
    const tile = service.create({});
    expect(service.hasThalposAutostart(tile.id)).toBe(true);
    (service as unknown as { runtime: Map<string, { needsAttention: boolean }> }).runtime.get(tile.id)!.needsAttention = true;
    await service.remove(tile.id);
    expect(service.hasThalposAutostart(tile.id)).toBe(false);
  } finally {
    service.closeAll();
    for (const pty of sessionPtys.splice(0)) pty.exit();
    rmSync(home, { recursive: true, force: true });
  }
});

describe("the thalpos observer of a Claude process", () => {
  const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  function withService(
    run: (kit: {
      service: InstanceType<typeof SessionService>;
      removed: string[];
      say: (observerId: string, sid: string, source: string) => void;
      slot: (observerId: string) => string;
      register: (tileId: string, sid: string) => void;
      poll: () => void;
    }) => void
  ): void {
    const home = mkdtempSync(join(tmpdir(), "kory-pty-observer-"));
    const service = createSessionService(home, join(home, "project"));
    const removed: string[] = [];
    service.setObserverRemover((observerId) => removed.push(observerId));
    const peers = join(home, ".claude", "peers");
    mkdirSync(peers, { recursive: true });
    const write = (token: string, sid: string, source: string) =>
      writeFileSync(join(peers, deskSessionFileName(token)), JSON.stringify({ sid, source }), "utf-8");
    try {
      run({
        service,
        removed,
        // The slot the SessionStart hook of one process writes, and the one any claude-peers register overwrites.
        say: (observerId, sid, source) => write(startSlotToken(observerId), sid, source),
        slot: (observerId) => join(peers, deskSessionFileName(startSlotToken(observerId))),
        register: (tileId, sid) => write(tileId, sid, "register"),
        // The service's own timer callback.
        poll: () => (service as unknown as { pollPeerIds(): void }).pollPeerIds()
      });
    } finally {
      service.closeAll();
      for (const pty of sessionPtys.splice(0)) pty.exit();
      rmSync(home, { recursive: true, force: true });
    }
  }

  const exported = (): string | undefined => sessionPtys.at(-1)!.env.THALPOS_OBSERVER_ID;

  test("every host Claude spawn exports its own observer id, any other spawn exports none", () => {
    const inherited = process.env.THALPOS_OBSERVER_ID;
    process.env.THALPOS_OBSERVER_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
    try {
      withService(({ service }) => {
        service.create({});
        const first = exported();
        service.create({});
        const second = exported();
        service.restoreFrom(service.captureSessions().map((def) => ({ ...def })));
        const respawned = sessionPtys.slice(-2).map((pty) => pty.env.THALPOS_OBSERVER_ID);
        const ids = [first, second, ...respawned];
        for (const id of ids) expect(id).toMatch(UUID_V4);
        expect(new Set([...ids, process.env.THALPOS_OBSERVER_ID]).size).toBe(5);
        service.create({ command: "codex" });
        expect(exported() || "").toBe("");
        service.setSandboxProvider(
          () => ({ wrap: (_tile: string, _session: string, command: string) => command, cleanup: async () => {} }) as never,
          undefined,
          () => "/sandbox/peers"
        );
        service.create({});
        expect(exported() || "").toBe("");
      });
    } finally {
      if (inherited === undefined) delete process.env.THALPOS_OBSERVER_ID;
      else process.env.THALPOS_OBSERVER_ID = inherited;
    }
  });

  test("a register from a child claude never associates a conversation, before or after the tile's own record", () => {
    withService(({ service, say, register, poll }) => {
      const { id } = service.create({});
      register(id, "child");
      poll();
      expect(service.observedIds(id), "a register alone").toBeNull();
      register(id, "child");
      say(exported()!, "parent", "startup");
      poll();
      expect(service.observedIds(id)?.sessionId).toBe("parent");
      register(id, "child");
      poll();
      expect(service.observedIds(id)?.sessionId).toBe("parent");
    });
  });

  test("a process is followed from its first write, then through /clear and compaction only, and /resume loses it", () => {
    withService(({ service, say, poll }) => {
      const { id } = service.create({});
      const observerId = exported()!;
      const followed = () => {
        poll();
        return service.observedIds(id);
      };
      expect(followed()).toBeNull();
      say(observerId, "first", "startup");
      expect(followed()).toEqual({ observerId, sessionId: "first" });
      say(observerId, "child", "startup");
      expect(followed()?.sessionId, "a later startup is no rotation").toBe("first");
      say(observerId, "first", "resume");
      expect(followed()?.sessionId, "resuming the conversation already followed").toBe("first");
      say(observerId, "other", "resume");
      expect(followed(), "/resume into another conversation").toBeNull();
      expect(followed(), "the same record read again").toBeNull();
      say(observerId, "third", "startup");
      expect(followed(), "a later write that is no rotation").toBeNull();
      say(observerId, "cleared", "clear");
      expect(followed()?.sessionId).toBe("cleared");
      say(observerId, "compacted", "compact");
      expect(followed()).toEqual({ observerId, sessionId: "compacted" });
    });
  });

  test("a late write of the previous process never reaches the one that replaced it", () => {
    withService(({ service, say, poll }) => {
      const { id } = service.create({});
      const oldId = exported()!;
      say(oldId, "old", "startup");
      poll();
      service.restoreFrom(service.captureSessions().map((def) => ({ ...def })));
      say(oldId, "old", "compact");
      poll();
      expect(service.observedIds(id)).toBeNull();
      say(exported()!, "new", "startup");
      poll();
      expect(service.observedIds(id)).toEqual({ observerId: exported()!, sessionId: "new" });
    });
  });

  test("a replaced process vouches for nothing, and its folder is handed over once its kill is acknowledged", () => {
    withService(({ service, removed, say, slot, poll }) => {
      const { id } = service.create({});
      const oldId = exported()!;
      const oldPty = sessionPtys.at(-1)!;
      say(oldId, "first", "startup");
      poll();
      service.restoreFrom(service.captureSessions().map((def) => ({ ...def })));
      expect(service.observedIds(id), "before the new process wrote anything").toBeNull();
      poll();
      expect(removed, "the old process has not exited yet").toEqual([]);
      oldPty.exit();
      poll();
      poll();
      expect(removed).toEqual([oldId]);
      expect(existsSync(slot(oldId)), "its slot goes with its folder").toBe(false);

      const newId = exported()!;
      say(newId, "second", "startup");
      poll();
      expect(service.observedIds(id)).toEqual({ observerId: newId, sessionId: "second" });
      sessionPtys.at(-1)!.exit(1);
      expect(service.observedIds(id), "an exited process").toBeNull();
      expect(removed).toEqual([oldId]);
      poll();
      expect(removed).toEqual([oldId, newId]);
    });
  });

  test("stopping hands over every minted folder, each one already disowned", () => {
    withService(({ service, say, slot, poll }) => {
      const tiles = [service.create({}).id, service.create({}).id];
      const minted = sessionPtys.slice(-2).map((pty) => pty.env.THALPOS_OBSERVER_ID!);
      for (const observerId of minted) say(observerId, "first", "startup");
      poll();
      const seen: string[] = [];
      service.setObserverRemover((observerId) => {
        seen.push(observerId);
        // A second sweep from inside the cleanup finds nothing left to hand over.
        (service as unknown as { releaseObservers(): void }).releaseObservers();
      });
      service.stop();
      expect(seen).toEqual(minted);
      expect(tiles.map((id) => service.observedIds(id))).toEqual([null, null]);
      expect(minted.map((observerId) => existsSync(slot(observerId)))).toEqual([false, false]);
    });
  });
});

test("SessionService.closeAll retries a retired PTY after its final definition is removed", async () => {
  const home = mkdtempSync(join(tmpdir(), "kory-pty-close-all-"));
  const cwd = join(home, "project");
  const service = createSessionService(home, cwd);

  try {
    const initial = service.create({});
    const first = sessionPtys.at(-1)!;
    const runtime = (service as unknown as { runtime: Map<string, { needsAttention: boolean }> }).runtime.get(initial.id)!;
    runtime.needsAttention = true;

    await service.remove(initial.id);
    expect(service.list()).toHaveLength(0);
    expect(first.killCalls).toBe(1);

    service.closeAll();
    expect(first.killCalls).toBe(2);
  } finally {
    for (const pty of sessionPtys.splice(0)) pty.exit();
    rmSync(home, { recursive: true, force: true });
  }
});

type ModPlanService = InstanceType<typeof SessionService>;

async function withModService(
  config: Record<string, unknown>,
  getPluginDirs: Parameters<typeof createSessionService>[3],
  body: (service: ModPlanService) => void | Promise<void>
): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "kory-pty-mod-plan-case-"));
  const service = createSessionService(home, join(home, "project"), config, getPluginDirs);
  const reports: Array<[string, string]> = [];
  onDeckError((scope, text) => reports.push([scope, text]));
  (service as unknown as { reports: typeof reports }).reports = reports;
  try {
    await body(service);
  } finally {
    onDeckError(() => {});
    service.closeAll();
    for (const pty of sessionPtys.splice(0)) pty.exit();
    rmSync(home, { recursive: true, force: true });
  }
}

const reportsOf = (service: ModPlanService): Array<[string, string]> => (service as unknown as { reports: Array<[string, string]> }).reports;
const withDeckPlugin = (_lead: boolean, _sandboxed: boolean, modDirs: readonly string[] = []): readonly string[] => ["/deck-plugin", ...modDirs];
const hostPlan = (...modDirs: string[]) => ({ attemptId: "a", mode: "host" as const, modDirs, diagnostics: [] });
const sandboxPlan = (...modDirs: string[]) => ({ attemptId: "a", mode: "sandbox" as const, modDirs, diagnostics: [] });
const restoredDef = (id: string, name: string) => ({ id, name, cwd: "", command: "", args: "", sessionId: "", color: "#4488ff", createdAt: 1 });

test("a refused launch mod plan leaves a trace naming its reason", async () => {
  await withModService({}, withDeckPlugin, (service) => {
    service.create({}, { modPlan: { refused: "sandbox namespace unavailable" } } as never);
    expect(reportsOf(service).some(([scope, text]) => scope === "session" && text.includes("sandbox namespace unavailable"))).toBe(true);
  });
});

test("refused plans retain their reason when restart and restore consume them", async () => {
  await withModService({}, withDeckPlugin, async (service) => {
    const initial = service.create({});
    service.stop();
    sessionPtys.at(-1)?.exit();
    const def = (service as unknown as { defs: Array<{ id: string; sessionId: string }> }).defs.find((candidate) => candidate.id === initial.id);
    if (!def) throw new Error("restart definition missing");
    def.sessionId = "";
    const registry = new LaunchAttemptRegistry();
    service.setLaunchAttemptRegistry(registry);
    const restartAttempt = registry.begin(initial.id);

    await expect(service.restart(initial.id, { attemptId: restartAttempt.attemptId, refused: "restart preparation refused" })).rejects.toThrow("was not restarted");

    const restoreAttempt = registry.begin("restored-tile");
    service.restoreFrom(
      [restoredDef("restored-tile", "restored")],
      new Map([["restored-tile", { attemptId: restoreAttempt.attemptId, refused: "restore preparation refused" }]])
    );

    const messages = reportsOf(service).map(([, text]) => text);
    expect(messages.some((text) => text.includes("restart preparation refused"))).toBe(true);
    expect(messages.some((text) => text.includes("restore preparation refused"))).toBe(true);
    expect(messages.some((text) => text.includes("mod launch superseded"))).toBe(false);
  });
});

test("omitted mods of a plan are reported one by one and the tile still launches", async () => {
  await withModService({}, withDeckPlugin, (service) => {
    service.create({}, { modPlan: { attemptId: "a", mode: "host", modDirs: ["/mods/a"], diagnostics: [{ plugin: "beta", reason: "drifted" }, { plugin: "gamma", reason: "collision" }] } } as never);
    expect(sessionPtys).toHaveLength(1);
    const reported = reportsOf(service).map(([, text]) => text);
    expect(reported.some((text) => text.includes("beta") && text.includes("drifted"))).toBe(true);
    expect(reported.some((text) => text.includes("gamma") && text.includes("collision"))).toBe(true);
  });
});

test.each([
  ["no mod setting at all", undefined],
  ["an empty mod setting", {}],
  ["every mod switched off", { prosopon: false, mitos: false }],
  ["a truthy value that is not true", { prosopon: 1 }],
])("a tile launches without any plan when the mods are off: %s", async (_name, enabledMods) => {
  const seen: Array<readonly string[]> = [];
  await withModService(enabledMods === undefined ? {} : { enabledMods }, (lead, sandboxed, modDirs = []) => { seen.push(modDirs); return withDeckPlugin(lead, sandboxed, modDirs); }, (service) => {
    service.create({});
    expect(sessionPtys, "a plan is required only when a mod is switched on").toHaveLength(1);
    expect(service.list()[0]?.status).toBe("running");
    expect(seen).toEqual([[]]);
  });
});

test("a host mod plan passes its copies and tile cwd to the plugin directory resolver", async () => {
  const calls: Array<{ copies: readonly { plugin: string; hostDir: string }[]; cwd: string | undefined }> = [];
  const copies = [{ plugin: "prosopon", fingerprint: "a".repeat(64), hostDir: "/mods/prosopon" }];
  await withModService(
    { enabledMods: { prosopon: true } },
    (_lead, _sandboxed, modDirs = [], seenCopies = [], cwd) => {
      calls.push({ copies: seenCopies, cwd });
      return modDirs;
    },
    (service) => {
      service.create(
        { cwd: "/tile/project" },
        { modPlan: { attemptId: "a", mode: "host", modDirs: ["/mods/prosopon"], copies, diagnostics: [] } } as never
      );
      expect(calls).toEqual([{ copies, cwd: "/tile/project" }]);
    }
  );
});

test("a restored workspace gives each tile its own mod plan", async () => {
  await withModService({ enabledMods: { prosopon: true } }, withDeckPlugin, (service) => {
    service.restoreFrom(
      [restoredDef("tile-one", "one"), restoredDef("tile-two", "two")],
      new Map([["tile-one", hostPlan("/mods/for-one")], ["tile-two", hostPlan("/mods/for-two")]])
    );
    expect(sessionPtys).toHaveLength(2);
    const [one, two] = sessionPtys.map((pty) => pty.args.join(" "));
    expect(one).toContain('--plugin-dir "/mods/for-one"');
    expect(one).not.toContain("/mods/for-two");
    expect(two).toContain('--plugin-dir "/mods/for-two"');
    expect(two).not.toContain("/mods/for-one");
  });
});

test("a restored workspace exits only the tile whose plan was refused", async () => {
  await withModService({ enabledMods: { prosopon: true } }, withDeckPlugin, (service) => {
    service.restoreFrom(
      [restoredDef("tile-one", "one"), restoredDef("tile-two", "two")],
      new Map([["tile-one", { refused: "namespace invalid" }], ["tile-two", hostPlan("/mods/for-two")]])
    );
    expect(sessionPtys, "the refused tile must not spawn").toHaveLength(1);
    expect(sessionPtys[0]!.args.join(" ")).toContain("/mods/for-two");
    const statuses = Object.fromEntries(service.list().map((runtime) => [runtime.id, runtime.status]));
    expect(statuses["tile-one"]).toBe("exited");
    expect(statuses["tile-two"]).toBe("running");
    expect(service.list().find((runtime) => runtime.id === "tile-one")?.exitCode, "a refused tile reads as failed, not as never started").toBe(-1);
  });
});

test("a restored tile missing from the plan map is refused while mods are on", async () => {
  await withModService({ enabledMods: { prosopon: true } }, withDeckPlugin, (service) => {
    service.restoreFrom([restoredDef("tile-one", "one"), restoredDef("tile-two", "two")], new Map([["tile-two", hostPlan("/mods/for-two")]]));
    expect(sessionPtys).toHaveLength(1);
    expect(service.list().find((runtime) => runtime.id === "tile-one")?.status).toBe("exited");
  });
});

test("a restored workspace without plans still launches its tiles when the mods are off", async () => {
  await withModService({}, withDeckPlugin, (service) => {
    service.restoreFrom([restoredDef("tile-one", "one"), restoredDef("tile-two", "two")]);
    expect(sessionPtys).toHaveLength(2);
  });
});

test("a restart carries the plan prepared for it", async () => {
  await withModService({ enabledMods: { prosopon: true } }, withDeckPlugin, async (service) => {
    const tile = service.create({}, { modPlan: { refused: "namespace invalid" } } as never);
    expect(sessionPtys).toHaveLength(0);

    await service.restart(tile.id, hostPlan("/mods/after-restart"));

    expect(sessionPtys).toHaveLength(1);
    expect(sessionPtys[0]!.args.join(" ")).toContain('--plugin-dir "/mods/after-restart"');
  });
});

test("a sandboxed tile hands the container mod directories of its plan to the wrapped command", async () => {
  const calls: Array<{ lead: boolean; sandboxed: boolean; modDirs: readonly string[] }> = [];
  const commands: string[] = [];
  await withModService(
    { enabledMods: { prosopon: true } },
    (lead, sandboxed, modDirs = []) => { calls.push({ lead, sandboxed, modDirs }); return [sandboxed ? "/home/kory/.claude/deck-plugin" : "/deck-plugin", ...modDirs]; },
    (service) => {
      service.setSandboxProvider(() => ({ engine: "docker", containerId: CONTAINER_A, wrap: (_tile, _session, command) => { commands.push(command); return "wrapped"; }, cleanup: async () => {} }) as never, undefined, () => "/sandbox/peers");
      service.create({}, { modPlan: pinnedSandboxPlan("docker", CONTAINER_A, "/opt/kory-mods/prosopon/fp") } as never);

      expect(calls.at(-1)).toEqual({ lead: false, sandboxed: true, modDirs: ["/opt/kory-mods/prosopon/fp"] });
      expect(commands).toHaveLength(1);
      expect(commands[0]).toContain('--plugin-dir "/opt/kory-mods/prosopon/fp"');
    }
  );
});

test("a sandboxed tile launches with an empty sandbox plan that has no target", async () => {
  await withModService({ enabledMods: { prosopon: true } }, withDeckPlugin, (service) => {
    service.setSandboxProvider(() => ({ wrap: (_tile, _session, command) => command, cleanup: async () => {} }) as never, undefined, () => "/sandbox/peers");
    service.create({}, { modPlan: sandboxPlan() } as never);

    expect(sessionPtys).toHaveLength(1);
    expect(service.list()[0]?.status).toBe("running");
  });
});

test.each([
  ["a host plan on a sandboxed tile", "/mods/host-copy/prosopon", hostPlan, true],
  ["a sandbox plan on a host tile", "/opt/kory-mods/prosopon/fp", sandboxPlan, false],
] as const)("%s is refused before any spawn", async (_name, modDir, plan, sandboxedTile) => {
  const commands: string[] = [];
  await withModService({ enabledMods: { prosopon: true } }, withDeckPlugin, (service) => {
    if (sandboxedTile) {
      service.setSandboxProvider(() => ({ wrap: (_tile, _session, command) => { commands.push(command); return "wrapped"; }, cleanup: async () => {} }) as never, undefined, () => "/sandbox/peers");
    }
    service.create({}, { modPlan: plan(modDir) } as never);

    expect(sessionPtys, "directories prepared for the other side must never reach this tile's command").toHaveLength(0);
    expect(commands).toEqual([]);
    expect(service.list()[0]?.status).toBe("exited");
  });
});

const CONTAINER_A = "a".repeat(64);
const CONTAINER_B = "b".repeat(64);
const pinnedSandboxPlan = (engine: string, containerId: string | undefined, ...modDirs: string[]) => ({ attemptId: "a", mode: "sandbox" as const, engine, containerId, modDirs, diagnostics: [] });

function useSandboxWrapper(service: ModPlanService, commands: string[], engine = "docker", containerId = CONTAINER_A): void {
  service.setSandboxProvider(() => ({ engine, containerId, wrap: (_tile: string, _session: string, command: string) => { commands.push(command); return "wrapped"; }, cleanup: async () => {} }) as never, undefined, () => "/sandbox/peers");
}

test("a sandbox plan prepared on the container the tile will exec into launches the tile", async () => {
  const commands: string[] = [];
  await withModService({ enabledMods: { prosopon: true } }, withDeckPlugin, (service) => {
    useSandboxWrapper(service, commands);
    service.create({}, { modPlan: pinnedSandboxPlan("docker", CONTAINER_A, "/opt/kory-mods/prosopon/fp") } as never);

    expect(sessionPtys, "the matching container is the only case that may spawn").toHaveLength(1);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain('--plugin-dir "/opt/kory-mods/prosopon/fp"');
  });
});

test.each([
  ["another container id", "docker", CONTAINER_B],
  ["another engine", "podman", CONTAINER_A],
  ["no container id", "docker", undefined],
  ["no engine", undefined, CONTAINER_A],
] as const)("a sandbox plan prepared with %s is refused before the command is wrapped", async (_name, engine, containerId) => {
  const commands: string[] = [];
  await withModService({ enabledMods: { prosopon: true } }, withDeckPlugin, (service) => {
    useSandboxWrapper(service, commands);
    service.create({}, { modPlan: pinnedSandboxPlan(engine as string, containerId, "/opt/kory-mods/prosopon/fp") } as never);

    expect(sessionPtys, "mod directories published in one container must never be handed to a tile exec'd into another").toHaveLength(0);
    expect(commands, "the command must not even be wrapped for the wrong container").toEqual([]);
    const runtime = service.list()[0];
    expect(runtime?.status).toBe("exited");
    expect(runtime?.exitCode).toBe(-1);
    expect(reportsOf(service).some(([scope, text]) => scope === "session" && text.includes("container does not match"))).toBe(true);
  });
});

const hostPlanOf = (...plugins: string[]) => ({
  attemptId: "a",
  mode: "host" as const,
  modDirs: plugins.map((plugin) => `/mods/${plugin}`),
  copies: plugins.map((plugin) => ({ plugin, fingerprint: "f".repeat(64), hostDir: `/mods/${plugin}` })),
  diagnostics: []
});

test("host copies are revalidated at spawn: a failing copy is omitted with a trace and the tile still starts with the others", async () => {
  await withModService({ enabledMods: { prosopon: true } }, withDeckPlugin, (service) => {
    const checked: string[] = [];
    service.setModWorkingCopyVerifier((copy) => {
      checked.push(copy.plugin);
      return copy.plugin === "beta" ? { ok: false, reason: "copy drifted since preparation" } : { ok: true };
    });

    service.create({}, { modPlan: hostPlanOf("alpha", "beta", "gamma") } as never);

    expect(checked, "every host copy is checked again at the spawn, not only when the plan was built").toEqual(["alpha", "beta", "gamma"]);
    expect(sessionPtys, "a drifted copy costs the mod, never the tile").toHaveLength(1);
    const command = sessionPtys[0]!.args.join(" ");
    expect(command).toContain('--plugin-dir "/mods/alpha"');
    expect(command).toContain('--plugin-dir "/mods/gamma"');
    expect(command, "a copy that failed revalidation must not reach the command").not.toContain("/mods/beta");
    expect(reportsOf(service).some(([scope, text]) => scope === "session" && text.includes("beta") && text.includes("copy drifted since preparation"))).toBe(true);
  });
});

test("a tile whose every host copy fails revalidation still starts without any mod directory", async () => {
  await withModService({ enabledMods: { prosopon: true } }, withDeckPlugin, (service) => {
    service.setModWorkingCopyVerifier(() => ({ ok: false, reason: "copy drifted since preparation" }));

    service.create({}, { modPlan: hostPlanOf("alpha", "beta") } as never);

    expect(sessionPtys).toHaveLength(1);
    const command = sessionPtys[0]!.args.join(" ");
    expect(command).toContain('--plugin-dir "/deck-plugin"');
    expect(command).not.toContain("/mods/");
  });
});

test("a restart revalidates host copies against their state at that spawn", async () => {
  await withModService({ enabledMods: { prosopon: true } }, withDeckPlugin, async (service) => {
    let drifted = false;
    service.setModWorkingCopyVerifier(() => (drifted ? { ok: false, reason: "copy drifted since preparation" } : { ok: true }));
    const tile = service.create({}, { modPlan: { refused: "namespace invalid" } } as never);
    drifted = true;

    await service.restart(tile.id, hostPlanOf("alpha") as never);

    expect(sessionPtys).toHaveLength(1);
    expect(sessionPtys[0]!.args.join(" ")).not.toContain("/mods/alpha");
  });
});

const BRIDGE_FILE = "/state/team-lead-mcp-aaaaaaaaaaaa-caller-1.json";

async function withBridgeService(
  sandboxed: boolean,
  body: (service: ModPlanService, probe: { mints: number; commands: string[]; home: string }) => void | Promise<void>
): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "kory-pty-sandbox-bridge-"));
  const probe = { mints: 0, commands: [] as string[], home };
  const service = new SessionService(
    () => ({ projectDir: join(home, "project"), shell: "powershell.exe", interactiveShell: false }),
    () => ({}),
    "claude",
    withDeckPlugin,
    home,
    () => {
      probe.mints++;
      return { mcpConfig: BRIDGE_FILE, callerId: "caller-1" };
    }
  );
  service.setTileSettingsFileProvider(() => join(home, "tile-settings.json"));
  if (sandboxed) {
    service.setSandboxProvider(
      () => ({ wrap: (_tile: string, _session: string, command: string) => { probe.commands.push(command); return "wrapped"; }, cleanup: async () => {} }) as never,
      undefined,
      () => "/sandbox/peers"
    );
  }
  const reports: Array<[string, string]> = [];
  onDeckError((scope, text) => reports.push([scope, text]));
  (service as unknown as { reports: typeof reports }).reports = reports;
  try {
    await body(service, probe);
  } finally {
    onDeckError(() => {});
    service.closeAll();
    for (const pty of sessionPtys.splice(0)) pty.exit();
    rmSync(home, { recursive: true, force: true });
  }
}

const bridgeRefusals = (service: ModPlanService): string[] =>
  reportsOf(service).filter(([scope, text]) => scope === "session" && text.includes("deck-control bridge refused")).map(([, text]) => text);
const mcpConfigOf = (service: ModPlanService): string | undefined => service.captureSessions()[0]?.mcpConfig;

test.each([
  ["a lead opened by the operator or deck_spawn_session or a template (agent field plus trusted marker)", { agent: "team-lead" }, { teamLeadDeckBridge: true }],
  ["an embedded lead of deck_spawn_team (explicit config plus deck lead tools)", { mcpConfig: BRIDGE_FILE }, { hasDeckLeadTools: true }]
] as const)("a sandboxed tile never receives the lead bridge: %s", async (_route, input, opts) => {
  await withBridgeService(true, (service, probe) => {
    service.create({ name: "lead", ...input }, opts as never);

    expect(probe.mints, "the bridge must not even be minted for a container that cannot reach it").toBe(0);
    expect(mcpConfigOf(service), "no mcpConfig may be stored for a sandboxed lead").toBeUndefined();
    expect(probe.commands.join(" "), "the container command carries no --mcp-config").not.toContain("--mcp-config");
    expect(bridgeRefusals(service).some((text) => text.includes("sandbox"))).toBe(true);
  });
});

test.each([
  ["a lead opened by the operator", { agent: "team-lead" }, { teamLeadDeckBridge: true }, 1],
  ["an embedded lead of deck_spawn_team", { mcpConfig: BRIDGE_FILE }, { hasDeckLeadTools: true }, 0]
] as const)("a host tile keeps the lead bridge: %s", async (_route, input, opts, mints) => {
  await withBridgeService(false, (service, probe) => {
    service.create({ name: "lead", ...input }, opts as never);

    expect(probe.mints).toBe(mints);
    expect(mcpConfigOf(service)).toBe(BRIDGE_FILE);
    expect(bridgeRefusals(service)).toEqual([]);
  });
});

test("a count climbing under unchanged displayed values reaches an embedded lead of deck_spawn_team, with nothing broadcast", async () => {
  await withBridgeService(false, async (service) => {
    service.setStatusLineSettingsProvider(() => JSON.stringify({ statusLine: { type: "command", command: "x" } }));
    const leadTile = service.create({ name: "lead", mcpConfig: BRIDGE_FILE }, { hasDeckLeadTools: true } as never);
    const worker = service.create({ name: "worker" });
    expect(service.mintedCallerOf(leadTile.id), "its caller id is minted by deck-control, not here").toBeNull();
    // No broker here: the peer ids and the lead role are laid over the runtime state the poll fills.
    const peers = (id: string) => (id === leadTile.id ? { peerId: "peer-lead", role: "team-lead" } : { peerId: "peer-worker" });
    const told: string[] = [];
    const watcher = createContextAlertWatcher({
      sessions: Object.assign(Object.create(service) as typeof service, {
        list: () => service.list().map((s) => ({ ...s, ...peers(s.id) }))
      }),
      thresholds: () => ({ warn: 400_000, high: 700_000, critical: 850_000 }),
      scope: () => ({ groupId: "group-1", secret: "secret-1" }),
      endpoint: () => ({ url: "http://127.0.0.1:1", token: null }),
      sendAnnounce: async (params) => {
        told.push(`${params.toPeerId}: ${params.text.split("\n")[0]!.split(" Sent ")[0]}`);
        return { sent: 1 };
      },
      notifyOperator: () => undefined,
      journal: () => undefined,
      reportRefusal: () => undefined,
      now: () => new Date(0)
    });
    const peersDir = (service as unknown as { peersDir(): string }).peersDir();
    const first = Date.now() + 1000;
    const report = (tokens: number, at: number): void => {
      mkdirSync(peersDir, { recursive: true });
      writeFileSync(
        join(peersDir, `desk-status-${worker.id}.json`),
        JSON.stringify({ v: 1, model_id: "claude-opus-x", model: "Opus", pct: 40, size: 1_000_000, tokens, at })
      );
      (service as unknown as { pollPeerIds(): void }).pollPeerIds();
    };
    let broadcasts = 0;
    report(399_000, first);
    service.on("changed", () => broadcasts++);
    await watcher.tick();
    expect(told).toEqual([]);

    report(401_000, first + 4000);
    await watcher.tick();

    expect(broadcasts, "only the count moved").toBe(0);
    expect(told).toEqual(['peer-lead: Context alert (warn): peer "peer-worker" holds 401000 tokens, past the warn threshold of 400000.']);
  });
});

test("a sandboxed tile that is not a lead leaves no bridge trace, and an operator mcpConfig without the lead marker is untouched", async () => {
  await withBridgeService(true, (service, probe) => {
    service.create({ name: "worker" });
    service.create({ name: "operator-config", mcpConfig: "/ops/own.json" });

    expect(probe.mints).toBe(0);
    expect(bridgeRefusals(service)).toEqual([]);
    expect(service.captureSessions().map((d) => d.mcpConfig)).toEqual([undefined, "/ops/own.json"]);
  });
});

test("a sandboxed tile created with the lead flag is born without the crown and without a bridge, and the refusal is traced", async () => {
  await withBridgeService(true, (service, probe) => {
    service.create({ name: "lead", lead: true });

    expect(probe.mints, "the bridge must not even be minted for the crown").toBe(0);
    expect(service.captureSessions()[0]?.lead, "the sandbox never receives the crown").toBeUndefined();
    expect(reportsOf(service).some(([scope, text]) => scope === "session" && text.includes("the crown was refused for a new tile"))).toBe(true);
  });
});

test("the supervisor is never sandboxed, so it keeps its bridge when the sandbox is on", async () => {
  await withBridgeService(true, (service, probe) => {
    service.create({ name: "supervisor", agent: "team-lead", supervisor: true }, { teamLeadDeckBridge: true } as never);

    expect(probe.mints).toBe(1);
    expect(bridgeRefusals(service)).toEqual([]);
  });
});

test.each([
  [true, 0, undefined],
  [false, 1, BRIDGE_FILE]
] as const)("a restored lead tile under sandbox=%s mints %i bridge(s)", async (sandboxed, mints, mcpConfig) => {
  await withBridgeService(sandboxed, (service, probe) => {
    service.restoreFrom([{ ...restoredDef("restored-lead", "lead"), args: "--agent team-lead" }]);

    expect(probe.mints).toBe(mints);
    expect(mcpConfigOf(service)).toBe(mcpConfig);
    expect(bridgeRefusals(service).length > 0).toBe(sandboxed);
  });
});

test.each([
  [true, null],
  [false, "restored-lead"]
] as const)("a restored lead tile under sandbox=%s leaves the crown on getLead() = %s", async (sandboxed, leadId) => {
  await withBridgeService(sandboxed, (service) => {
    service.restoreFrom([{ ...restoredDef("restored-lead", "lead"), lead: true }]);

    expect(service.getLead()?.id ?? null).toBe(leadId);
    expect(service.captureSessions()[0]?.lead === true).toBe(!sandboxed);
    expect(
      reportsOf(service).some(([scope, text]) => scope === "session" && text.includes("the crown was refused for a restored tile")),
      "the refusal is traced"
    ).toBe(sandboxed);
  });
});

test.each([
  ["fresh", false],
  ["resumed", true]
] as const)("a lead tile created on the host and %s after the sandbox was enabled launches without the bridge", async (_mode, withTranscript) => {
  await withBridgeService(false, async (service, probe) => {
    const tile = service.create({ name: "lead", agent: "team-lead" }, { teamLeadDeckBridge: true } as never);
    const [def] = service.captureSessions();
    expect(def?.mcpConfig, "control: created on the host, the tile holds the bridge").toBe(BRIDGE_FILE);
    if (withTranscript) {
      const projects = join(probe.home, ".claude", "projects", encodeProjectDir(def!.cwd));
      mkdirSync(projects, { recursive: true });
      writeFileSync(join(projects, `${def!.sessionId}.jsonl`), "{}\n", "utf-8");
    }
    sessionPtys.at(-1)!.exit(1);
    service.setSandboxProvider(
      () => ({ wrap: (_tile: string, _session: string, command: string) => { probe.commands.push(command); return "wrapped"; }, cleanup: async () => {} }) as never,
      undefined,
      () => "/sandbox/peers"
    );

    await service.restart(tile.id);

    expect(probe.commands, "the restart reached the sandbox wrapper").toHaveLength(1);
    expect(probe.commands[0]!.includes("--resume"), "the path under test is the one named by the case").toBe(withTranscript);
    expect(probe.commands[0], "the container command carries no --mcp-config").not.toContain("--mcp-config");
    expect(probe.mints, "a restart never mints").toBe(1);
    expect(bridgeRefusals(service).some((text) => text.includes("sandbox"))).toBe(true);
  });
});

test.each([
  ["fresh", false],
  ["resumed", true]
] as const)("a strict-MCP tile reaches its terminal with --strict-mcp-config when %s", async (_mode, resumed) => {
  await withBridgeService(false, async (service, probe) => {
    const tile = service.create({ name: "demo", strictMcpConfig: true, mcpConfig: "/state/demo-mcp-ab12.json" });
    expect(sessionPtys.at(-1)!.args.join(" "), "control: the first launch is fresh").not.toContain("--resume");
    if (resumed) {
      const [runtime] = service.list();
      const projects = join(probe.home, ".claude", "projects", encodeProjectDir(runtime!.cwd));
      mkdirSync(projects, { recursive: true });
      writeFileSync(join(projects, `${runtime!.sessionId}.jsonl`), "{}\n", "utf-8");
      sessionPtys.at(-1)!.exit(1);
      await service.restart(tile.id);
      expect(sessionPtys.at(-1)!.args.join(" "), "the path under test is the resume").toContain("--resume");
    }
    const command = sessionPtys.at(-1)!.args.join(" ");
    expect(command).toContain('--mcp-config "/state/demo-mcp-ab12.json" --strict-mcp-config');
  });
});

test("a strict-MCP tile is left out of a workspace or template capture, a plain tile is kept", async () => {
  await withBridgeService(false, (service) => {
    service.create({ name: "demo", strictMcpConfig: true, mcpConfig: "/state/demo-mcp-ab12.json" });
    service.create({ name: "plain" });

    expect(service.captureSessions().map((d) => d.name)).toEqual(["plain"]);
  });
});

test("create refuses a tool denial holding a name outside the allow-list and spawns nothing", async () => {
  await withBridgeService(false, (service) => {
    expect(() => service.create({ name: "bad", disallowedTools: ["Write", "$(id)"] })).toThrow("allow-list");
    expect(sessionPtys).toHaveLength(0);
    expect(service.list()).toHaveLength(0);
  });
});

test.each([
  ["fresh", false],
  ["resumed", true]
] as const)("a tile with a tool denial launches with --disallowedTools exactly once when %s", async (_mode, resumed) => {
  await withBridgeService(false, async (service, probe) => {
    const tile = service.create({ name: "reviewer", args: "--agent reviewer", disallowedTools: ["Write", "Edit"] });
    if (resumed) {
      const [runtime] = service.list();
      const projects = join(probe.home, ".claude", "projects", encodeProjectDir(runtime!.cwd));
      mkdirSync(projects, { recursive: true });
      writeFileSync(join(projects, `${runtime!.sessionId}.jsonl`), "{}\n", "utf-8");
      sessionPtys.at(-1)!.exit(1);
      await service.restart(tile.id);
      expect(sessionPtys.at(-1)!.args.join(" "), "the path under test is the resume").toContain("--resume");
    }
    const command = sessionPtys.at(-1)!.args.join(" ");
    expect(command.split('--disallowedTools "Write,Edit"').length - 1).toBe(1);
  });
});

test("a read-only tile saved into a workspace comes back resumed with its denial", async () => {
  await withBridgeService(false, (service, probe) => {
    service.create({ name: "reviewer", disallowedTools: ["Write", "Edit", "NotebookEdit"] });
    const [captured] = service.captureSessions();
    expect(captured!.disallowedTools, "control: the live tile holds the denial").toEqual(["Write", "Edit", "NotebookEdit"]);
    const projects = join(probe.home, ".claude", "projects", encodeProjectDir(captured!.cwd));
    mkdirSync(projects, { recursive: true });
    writeFileSync(join(projects, `${captured!.sessionId}.jsonl`), "{}\n", "utf-8");

    service.restoreFrom(fromWorkspaceSessions(toWorkspaceSessions(service.captureSessions())));

    const command = sessionPtys.at(-1)!.args.join(" ");
    expect(command, "the path under test is the resume").toContain("--resume");
    expect(command).toContain('--disallowedTools "Write,Edit,NotebookEdit"');
  });
});

test("a workspace saved before the structured denial restores resumed with the denial re-passed", async () => {
  await withBridgeService(false, (service, probe) => {
    const cwd = join(probe.home, "project");
    const projects = join(probe.home, ".claude", "projects", encodeProjectDir(cwd));
    mkdirSync(projects, { recursive: true });
    writeFileSync(join(projects, "sid-legacy.jsonl"), "{}\n", "utf-8");

    service.restoreFrom(
      fromWorkspaceSessions([
        { claudeSessionId: "sid-legacy", name: "reviewer", cwd, args: ["--disallowedTools", '"Write,Edit,NotebookEdit"'], color: "#111", position: 0 }
      ])
    );

    const command = sessionPtys.at(-1)!.args.join(" ");
    expect(command, "the path under test is the resume").toContain("--resume");
    expect(command.split("--disallowedTools").length - 1, "re-passed once, from the field").toBe(1);
    expect(command).toContain('--disallowedTools "Write,Edit,NotebookEdit"');
    expect(service.captureSessions()[0]!.args, "the saved args stop carrying the pair").toBe("");
  });
});

test("only the exact boolean closes a tile: a truthy string in a create request does nothing", async () => {
  await withBridgeService(false, (service) => {
    service.create({ name: "claimed", strictMcpConfig: "true" as never });

    expect(sessionPtys.at(-1)!.args.join(" ")).not.toContain("--strict-mcp-config");
    expect(service.captureSessions().map((d) => d.name)).toEqual(["claimed"]);
  });
});

describe("a captured session re-exported through a template relaunches with the same effective args", () => {
  const cases: Array<[string, { agent?: string; model?: string }]> = [
    ["agent only", { agent: "developer" }],
    ["model only", { model: "opus" }],
    ["agent and model", { agent: "developer", model: "sonnet" }],
    ["1M-context model", { model: "claude-opus-4-8[1m]" }],
    ["clodex model", { model: "clodex:gpt-5.1" }],
    ["team-lead", { agent: "team-lead", model: "opus" }]
  ];

  test.each(cases)("%s", async (_label, fields) => {
    await withBridgeService(false, (service, probe) => {
      const lead = fields.agent === "team-lead";
      const opts = { teamLeadDeckBridge: lead };
      service.create({ name: "orig", ...fields }, opts as never);
      const original = service.captureSessions()[0]!;
      const input = templateToInputs(toTemplate([original]))[0]!;
      expect(input.agent).toBe(fields.agent);
      expect(input.model).toBe(fields.model);
      const reopened = isTeamLeadAgent(effectiveAgent(input.agent, input.args).agent);
      service.create({ name: "again", ...input }, { teamLeadDeckBridge: reopened } as never);
      const again = service.captureSessions()[1]!;
      expect(again.args).toBe(original.args);
      expect(Boolean(again.mcpConfig)).toBe(Boolean(original.mcpConfig));
      expect(probe.mints).toBe(lead ? 2 : 0);
    });
  });

  test.each([
    ["duplicate model", `--model "a" --model "b"`],
    ["duplicate agent", `--agent "a" --agent "b"`],
    ["single quotes", `--model 'x'`],
    ["equals form", `--model=x`],
    ["short flag", `-m x`],
    ["invalid value", `--model "a;b"`],
    ["flag after other args", `--verbose --model "x"`]
  ])("%s stays byte for byte in args", async (_label, args) => {
    await withBridgeService(false, (service) => {
      service.create({ name: "orig", args });
      const original = service.captureSessions()[0]!;
      const tpl = toTemplate([original]);
      expect(tpl.sessions[0]!.args).toBe(original.args);
      expect(tpl.sessions[0]!.model).toBeUndefined();
      const input = templateToInputs(tpl)[0]!;
      service.create({ name: "again", ...input });
      expect(service.captureSessions()[1]!.args).toBe(original.args);
    });
  });

  test("a leading model lifted ahead of a later agent relaunches with the same args", async () => {
    await withBridgeService(false, (service) => {
      service.create({ name: "orig", args: `--model "x" --agent "y"` });
      const original = service.captureSessions()[0]!;
      const input = templateToInputs(toTemplate([original]))[0]!;
      expect(input.model).toBe("x");
      service.create({ name: "again", ...input });
      expect(service.captureSessions()[1]!.args).toBe(original.args);
    });
  });

  test("an edited template replaces the old model, and returning to default leaves no residual flag", async () => {
    await withBridgeService(false, (service) => {
      service.create({ name: "orig", agent: "developer", model: "opus", args: "--verbose" });
      const session = toTemplate([service.captureSessions()[0]!]).sessions[0]!;
      expect(session).toMatchObject({ agent: "developer", model: "opus", args: "--verbose" });

      const replaced = templateToInputs({ type: "claude-peers-template", version: 1, sessions: [{ ...session, model: "sonnet" }] })[0]!;
      service.create({ name: "replaced", ...replaced });
      const replacedArgs = service.captureSessions()[1]!.args;
      expect(replacedArgs).toBe(`--agent "developer" --model "sonnet" --verbose`);

      const cleared = templateToInputs({ type: "claude-peers-template", version: 1, sessions: [{ ...session, model: undefined }] })[0]!;
      service.create({ name: "cleared", ...cleared });
      const clearedArgs = service.captureSessions()[2]!.args;
      expect(clearedArgs).toBe(`--agent "developer" --verbose`);
      expect(clearedArgs).not.toContain("--model");
    });
  });
});

describe("clodexContextTokens reaches the spawned child env", () => {
  const VAR = "CLAUDE_CODE_MAX_CONTEXT_TOKENS";

  test("two clodex tiles get their own values, an explicit one beats an inherited one, absent means 200000, the Deck env is untouched", async () => {
    const before = process.env[VAR];
    process.env[VAR] = "872000";
    try {
      await withBridgeService(false, (service) => {
        service.create({ name: "a", bridge: "clodex", clodexContextTokens: 300_000 });
        service.create({ name: "b", bridge: "clodex", clodexContextTokens: 531_000 });
        service.create({ name: "c", bridge: "clodex" });
        const [a, b, c] = sessionPtys.slice(-3);
        expect(a!.env[VAR]).toBe("300000");
        expect(b!.env[VAR]).toBe("531000");
        expect(c!.env[VAR]).toBe("200000");
        expect(process.env[VAR]).toBe("872000");
      });
    } finally {
      if (before === undefined) delete process.env[VAR];
      else process.env[VAR] = before;
    }
  });

  test("the value survives capture, template, JSON, parse and a second create down to the PTY env", async () => {
    await withBridgeService(false, (service) => {
      service.create({ name: "orig", bridge: "clodex", clodexContextTokens: 531_000 });
      const json = JSON.stringify(toTemplate(service.captureSessions(), "t"));
      const input = templateToInputs(parseTemplate(JSON.parse(json))!.template)[0]!;
      service.create({ name: "again", ...input });
      expect(sessionPtys.at(-1)!.env[VAR]).toBe("531000");
    });
  });

  test("a restart relaunches with the stored value", async () => {
    await withBridgeService(false, async (service) => {
      const tile = service.create({ name: "r", bridge: "clodex", clodexContextTokens: 410_000 });
      const first = sessionPtys.at(-1)!;
      first.exit(1);
      const before = sessionPtys.length;
      (service as unknown as { defs: Array<{ id: string; clodexContextTokens?: number }> }).defs.find((d) => d.id === tile.id)!.clodexContextTokens = 777_000;
      await service.restart(tile.id);
      expect(sessionPtys, "the restart started one new process").toHaveLength(before + 1);
      expect(sessionPtys.at(-1), "the process read is the new one").not.toBe(first);
      expect(sessionPtys.at(-1)!.env[VAR], "the new process takes the stored value at its own spawn").toBe("777000");
    });
  });

  test("a tile without the bridge gets nothing from the field", async () => {
    const before = process.env[VAR];
    delete process.env[VAR];
    try {
      await withBridgeService(false, (service) => {
        service.create({ name: "plain", clodexContextTokens: 300_000 });
        expect(sessionPtys.at(-1)!.env[VAR]).toBeUndefined();
        expect(service.captureSessions()[0]!.clodexContextTokens).toBeUndefined();
      });
    } finally {
      if (before !== undefined) process.env[VAR] = before;
    }
  });

  test("a sandboxed bridged tile loses the wrapper and gets no injection", async () => {
    const before = process.env[VAR];
    delete process.env[VAR];
    try {
      await withBridgeService(true, (service) => {
        service.create({ name: "box", bridge: "clodex", clodexContextTokens: 300_000 });
        expect(sessionPtys.at(-1)!.env[VAR]).toBeUndefined();
      });
    } finally {
      if (before !== undefined) process.env[VAR] = before;
    }
  });

  test.each([199_999, 872_001, 1.5, NaN, Infinity, "300000", null])("create refuses %p before storing a tile", async (bad) => {
    await withBridgeService(false, (service) => {
      expect(() => service.create({ name: "x", bridge: "clodex", clodexContextTokens: bad as never })).toThrow(/between 200000 and 872000/);
      expect(service.captureSessions()).toEqual([]);
    });
  });
});

describe("unknown-dialog attention in the real service", () => {
  const DIALOG = { title: "Adding a new directory:", text: "Adding a new directory:\nNo, exit\nYes, add it", truncated: false };
  const unknownRaise = (id: string, episodeId: string) => ({ id, waiting: true, source: "unknown-dialog", episodeId, dialog: DIALOG });
  const unknownFall = (id: string, episodeId: string) => ({ id, waiting: false, source: "unknown-dialog", episodeId });
  const LOGS_DIR = mkdtempSync(join(tmpdir(), "kory-ack-log-"));
  const MAIN_LOG = join(LOGS_DIR, "main.log");
  beforeAll(() => {
    initDeckLog(LOGS_DIR);
  });
  afterAll(() => rmSync(LOGS_DIR, { recursive: true, force: true }));

  async function withTile(body: (ctx: {
    service: InstanceType<typeof SessionService>;
    id: string;
    pty: SessionFakePty;
    detector: { emit(event: string, payload: unknown): void };
    emitted: Array<Record<string, unknown>>;
  }) => Promise<void>, createOptions: Record<string, unknown> = {}): Promise<void> {
    const home = mkdtempSync(join(tmpdir(), "kory-unknown-dialog-"));
    const service = createSessionService(home, join(home, "project"));
    try {
      const { id } = service.create(createOptions);
      const pty = sessionPtys.at(-1)!;
      const emitted: Array<Record<string, unknown>> = [];
      service.on("attention", (event: Record<string, unknown>) => emitted.push(event));
      const detector = (service as unknown as { attentionDetector: { emit(event: string, payload: unknown): void } }).attentionDetector;
      await body({ service, id, pty, detector, emitted });
    } finally {
      service.closeAll();
      for (const pty of sessionPtys.splice(0)) pty.exit();
      rmSync(home, { recursive: true, force: true });
    }
  }

  test("an unknown source replacing a known one at the same boolean still reaches the listeners, once per episode", async () => {
    await withTile(async ({ service, id, detector, emitted }) => {
      detector.emit("attention", { id, waiting: true });
      detector.emit("attention", unknownRaise(id, "ep-1"));
      detector.emit("attention", unknownRaise(id, "ep-1"));
      expect(emitted.map((e) => [e.source ?? "known", e.episodeId ?? null])).toEqual([
        ["known", null],
        ["unknown-dialog", "ep-1"]
      ]);
      expect(service.attentionSourceOf(id)).toBe("unknown-dialog");
      detector.emit("attention", unknownRaise(id, "ep-2"));
      expect(emitted, "a second signature is a second episode, the badge being up already").toHaveLength(3);
      expect(service.list().find((s) => s.id === id)?.needsAttention).toBe(true);
    });
  });

  test("a known raise replaces an open unknown episode and a stale fall cannot close the new one", async () => {
    await withTile(async ({ service, id, detector, emitted }) => {
      detector.emit("attention", unknownRaise(id, "ep-1"));
      detector.emit("attention", { id, waiting: true });
      expect(service.attentionSourceOf(id)).toBe("known");
      detector.emit("attention", unknownFall(id, "ep-1"));
      expect(service.list().find((s) => s.id === id)?.needsAttention, "the old episode id is refused").toBe(true);
      expect(emitted).toHaveLength(2);
    });
  });

  test("the fall of an unknown episode lowers the flag and clears the source", async () => {
    await withTile(async ({ service, id, detector, emitted }) => {
      detector.emit("attention", unknownRaise(id, "ep-1"));
      detector.emit("attention", unknownFall(id, "ep-1"));
      expect(service.attentionSourceOf(id)).toBeNull();
      expect(service.list().find((s) => s.id === id)?.needsAttention).toBe(false);
      expect(emitted[1]).toMatchObject({ waiting: false, source: "unknown-dialog", episodeId: "ep-1" });
    });
  });

  test("a known fall cannot lower an open unknown episode", async () => {
    await withTile(async ({ service, id, detector }) => {
      detector.emit("attention", unknownRaise(id, "ep-1"));
      detector.emit("attention", { id, waiting: false });
      expect(service.attentionSourceOf(id)).toBe("unknown-dialog");
      expect(service.list().find((s) => s.id === id)?.needsAttention).toBe(true);
    });
  });

  test("a restarted tile does not inherit the source of the previous process", async () => {
    await withTile(async ({ service, id, pty, detector }) => {
      detector.emit("attention", unknownRaise(id, "ep-1"));
      pty.exit(1);
      await service.restart(id);
      expect(service.attentionSourceOf(id)).toBeNull();
      expect(service.list().find((s) => s.id === id)?.needsAttention).toBe(false);
      detector.emit("attention", unknownFall(id, "ep-1"));
      expect(service.attentionSourceOf(id), "a callback of the previous process cannot lower or raise the new one").toBeNull();
    });
  });

  test("a manual dismissal clears an unknown episode and its source", async () => {
    await withTile(async ({ service, id, detector, emitted }) => {
      detector.emit("attention", unknownRaise(id, "ep-1"));
      service.clearAttention(id);
      expect(service.attentionSourceOf(id)).toBeNull();
      expect(emitted.at(-1)).toMatchObject({ id, waiting: false, manual: true });
    });
  });

  type Tile = Parameters<Parameters<typeof withTile>[0]>[0];
  const paint = (lines: string[]): string => `\x1b[2J\x1b[H${lines.join("\r\n")}`;
  const CHANNELS_WARNING = "WARNING: Loading development channels\r\n❯ 1. I am using this for local development\r\n  2. Exit";
  const privates = (service: Tile["service"]) =>
    service as unknown as {
      autoResume(id: string): void;
      pendingPrompt: Map<string, string>;
      runtime: Map<string, { rateLimited: boolean; claudeLaunch: boolean }>;
      screenGuard: { invalidate(id: string, message: string): void };
    };
  async function until(condition: () => boolean, what: string, ms = 2000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!condition() && Date.now() < deadline) await Bun.sleep(5);
    if (!condition()) throw new Error(`timed out waiting for ${what}`);
  }
  async function show(tile: Tile, lines: string[]): Promise<void> {
    tile.pty.output(paint(lines));
    await until(() => tile.service.screenRead(tile.id).status === "ready", "a readable screen");
  }
  async function claudeTile(tile: Tile, lines: string[]): Promise<void> {
    expect(tile.service.list().find((s) => s.id === tile.id)?.claudeLaunch, "the tile under test is a claude launch").toBe(true);
    tile.service.resize(tile.id, UD_COLS, UD_ROWS);
    await show(tile, lines);
  }
  const armAutoResume = (tile: Tile): void => {
    tile.service.setAutoResume(tile.id, true);
    privates(tile.service).runtime.get(tile.id)!.rateLimited = true;
  };
  const lingering = (): Promise<void> => Bun.sleep(300);

  test("autoResume types nothing while the tile sits on an unknown-dialog source, even over a composer", async () => {
    await withTile(async (tile) => {
      await claudeTile(tile, COMPOSER_LINES);
      armAutoResume(tile);
      tile.detector.emit("attention", unknownRaise(tile.id, "ep-1"));
      privates(tile.service).autoResume(tile.id);
      await lingering();
      expect(tile.pty.writes).toEqual([]);
    });
  });

  test("autoResume types nothing when the screen shows an unknown dialog before any episode was confirmed", async () => {
    await withTile(async (tile) => {
      await claudeTile(tile, ADD_DIR_LINES);
      armAutoResume(tile);
      privates(tile.service).autoResume(tile.id);
      await lingering();
      expect(tile.pty.writes).toEqual([]);
    });
  });

  test("autoResume types nothing when the screen cannot be read", async () => {
    await withTile(async (tile) => {
      await claudeTile(tile, COMPOSER_LINES);
      armAutoResume(tile);
      privates(tile.service).screenGuard.invalidate(tile.id, "probe");
      expect(tile.service.screenRead(tile.id).status).toBe("unavailable");
      privates(tile.service).autoResume(tile.id);
      await lingering();
      expect(tile.pty.writes).toEqual([]);
    });
  });

  test("autoResume stops after Escape when an unknown dialog appears before the continuation", async () => {
    await withTile(async (tile) => {
      await claudeTile(tile, COMPOSER_LINES);
      armAutoResume(tile);
      privates(tile.service).autoResume(tile.id);
      expect(tile.pty.writes).toEqual(["\x1b"]);
      await show(tile, ADD_DIR_LINES);
      await lingering();
      expect(tile.pty.writes, "no continue and no Return into the dialog").toEqual(["\x1b"]);
    });
  });

  test("autoResume stops after Escape when the PTY was replaced meanwhile", async () => {
    await withTile(async (tile) => {
      await claudeTile(tile, COMPOSER_LINES);
      armAutoResume(tile);
      privates(tile.service).autoResume(tile.id);
      expect(tile.pty.writes).toEqual(["\x1b"]);
      tile.pty.exit(1);
      await tile.service.restart(tile.id);
      const replacement = sessionPtys.at(-1)!;
      expect(replacement).not.toBe(tile.pty);
      await lingering();
      expect(tile.pty.writes).toEqual(["\x1b"]);
      expect(replacement.writes, "the continuation is not typed into the new process").toEqual([]);
    });
  });

  test("autoResume types Escape, continue and Return into a claude tile whose screen is a readable composer", async () => {
    await withTile(async (tile) => {
      await claudeTile(tile, COMPOSER_LINES);
      armAutoResume(tile);
      privates(tile.service).autoResume(tile.id);
      await until(() => tile.pty.writes.length === 3, "the continuation");
      expect(tile.pty.writes).toEqual(["\x1b", "continue", "\r"]);
    });
  });

  test("the startup acknowledgement types nothing into an unknown dialog and keeps the pending prompt", async () => {
    await withTile(async (tile) => {
      await claudeTile(tile, COMPOSER_LINES);
      expect(privates(tile.service).pendingPrompt.get(tile.id)).toBe("hello");
      tile.pty.output(CHANNELS_WARNING);
      await show(tile, ADD_DIR_LINES);
      await Bun.sleep(650);
      expect(tile.pty.writes).toEqual([]);
      expect(privates(tile.service).pendingPrompt.get(tile.id)).toBe("hello");
    }, { prompt: "hello" });
  });

  test("an unknown dialog appearing between the acknowledgement and the deferred prompt keeps the prompt unsent", async () => {
    await withTile(async (tile) => {
      await claudeTile(tile, COMPOSER_LINES);
      tile.pty.output(CHANNELS_WARNING);
      await show(tile, COMPOSER_LINES);
      await until(() => tile.pty.writes.length === 1, "the acknowledgement");
      expect(tile.pty.writes).toEqual(["\r"]);
      await show(tile, ADD_DIR_LINES);
      await Bun.sleep(650);
      expect(tile.pty.writes, "the prompt is not typed into the dialog").toEqual(["\r"]);
      expect(privates(tile.service).pendingPrompt.get(tile.id)).toBe("hello");
    }, { prompt: "hello" });
  });

  test("a PTY replaced between the acknowledgement and the deferred prompt gets neither", async () => {
    await withTile(async (tile) => {
      await claudeTile(tile, COMPOSER_LINES);
      tile.pty.output(CHANNELS_WARNING);
      await show(tile, COMPOSER_LINES);
      await until(() => tile.pty.writes.length === 1, "the acknowledgement");
      tile.pty.exit(1);
      await tile.service.restart(tile.id);
      const replacement = sessionPtys.at(-1)!;
      expect(replacement).not.toBe(tile.pty);
      await Bun.sleep(650);
      expect(tile.pty.writes).toEqual(["\r"]);
      expect(replacement.writes, "the deferred prompt is not typed into the new process").toEqual([]);
    }, { prompt: "hello" });
  });

  test("a PTY replaced between the acknowledgement being decided and its first keystroke gets nothing", async () => {
    await withTile(async (tile) => {
      await claudeTile(tile, COMPOSER_LINES);
      tile.pty.output(CHANNELS_WARNING);
      tile.pty.exit(1);
      await tile.service.restart(tile.id);
      const replacement = sessionPtys.at(-1)!;
      expect(replacement).not.toBe(tile.pty);
      await Bun.sleep(650);
      expect(tile.pty.writes).toEqual([]);
      expect(replacement.writes, "the Return of the old process is not typed into the new one").toEqual([]);
    }, { prompt: "hello" });
  });

  test("autoResume types into a tile that is not a claude launch, whatever its screen shows", async () => {
    await withTile(async (tile) => {
      expect(tile.service.list().find((s) => s.id === tile.id)?.claudeLaunch).toBe(false);
      tile.service.resize(tile.id, UD_COLS, UD_ROWS);
      await show(tile, ADD_DIR_LINES);
      armAutoResume(tile);
      privates(tile.service).autoResume(tile.id);
      await until(() => tile.pty.writes.length === 3, "the continuation");
      expect(tile.pty.writes).toEqual(["\x1b", "continue", "\r"]);
    }, { command: "codex" });
  });

  test("the startup acknowledgement and the deferred prompt are typed when the screen is a readable composer", async () => {
    await withTile(async (tile) => {
      await claudeTile(tile, COMPOSER_LINES);
      tile.pty.output(CHANNELS_WARNING);
      await show(tile, COMPOSER_LINES);
      await until(() => tile.pty.writes.length === 2, "the acknowledgement and the prompt", 3000);
      expect(tile.pty.writes[0]).toBe("\r");
      expect(tile.pty.writes[1]).toContain("hello");
      expect(privates(tile.service).pendingPrompt.has(tile.id)).toBe(false);
    }, { prompt: "hello" });
  });

  const ackRetry = (tile: Tile, life: object | null): boolean =>
    (tile.service as unknown as { startupAckMayRetry(id: string, life: object | null): boolean }).startupAckMayRetry(tile.id, life);
  const lifeOf = (tile: Tile): object | null =>
    (tile.service as unknown as { pty: { life(id: string): object | null } }).pty.life(tile.id);
  const lagScreen = (tile: Tile, pty: SessionFakePty = tile.pty): void => {
    tile.service.resize(tile.id, UD_COLS, UD_ROWS);
    pty.output(paint(COMPOSER_LINES));
    const read = tile.service.screenRead(tile.id);
    expect(screenMayBecomeReadable(read), `the screen lags the PTY right after output, got ${JSON.stringify(read.status === "ready" ? "ready" : read)}`).toBe(true);
  };

  test("a refused startup acknowledgement is retryable while the tile's screen only lags the PTY", async () => {
    await withTile(async (tile) => {
      lagScreen(tile);
      expect(ackRetry(tile, lifeOf(tile))).toBe(true);
    });
  });

  test("a refused startup acknowledgement is final once an unknown dialog holds the tile, even with a lagging screen", async () => {
    await withTile(async (tile) => {
      lagScreen(tile);
      tile.detector.emit("attention", unknownRaise(tile.id, "ep-1"));
      expect(tile.service.attentionSourceOf(tile.id)).toBe("unknown-dialog");
      expect(ackRetry(tile, lifeOf(tile))).toBe(false);
    });
  });

  test("a refused startup acknowledgement is final once the PTY was replaced, even with a lagging screen", async () => {
    await withTile(async (tile) => {
      const before = lifeOf(tile);
      tile.pty.exit(1);
      await tile.service.restart(tile.id);
      const replacement = sessionPtys.at(-1)!;
      expect(replacement).not.toBe(tile.pty);
      lagScreen(tile, replacement);
      expect(lifeOf(tile)).not.toBe(before);
      expect(ackRetry(tile, before)).toBe(false);
    });
  });

  test("a refused startup acknowledgement is final when the screen is readable or faulted", async () => {
    await withTile(async (tile) => {
      await claudeTile(tile, ADD_DIR_LINES);
      expect(ackRetry(tile, lifeOf(tile)), "a readable screen showing a dialog is a verdict, not a lag").toBe(false);
      privates(tile.service).screenGuard.invalidate(tile.id, "probe");
      const read = tile.service.screenRead(tile.id);
      expect(read.status === "unavailable" && read.reason).toBe("screen-fault");
      expect(ackRetry(tile, lifeOf(tile))).toBe(false);
    });
  });

  const NARROW_COLS = 40;

  function logMark(): number {
    return existsSync(MAIN_LOG) ? readFileSync(MAIN_LOG).length : 0;
  }

  function logLinesSince(mark: number, needle: string): string[] {
    if (!existsSync(MAIN_LOG)) return [];
    return readFileSync(MAIN_LOG).subarray(mark).toString("utf-8").split("\n").filter((line) => line.includes(needle));
  }

  function record(tile: Tile, method: "mayTypeAutomatically" | "startupAckMayRetry" | "startupWarningGone"): boolean[] {
    const calls: boolean[] = [];
    const target = tile.service as unknown as Record<string, (...args: unknown[]) => boolean>;
    const original = target[method]!.bind(tile.service);
    target[method] = (...args: unknown[]) => {
      const verdict = original(...args);
      calls.push(verdict);
      return verdict;
    };
    return calls;
  }

  /** Acknowledgement decided while the screen lags: a resize after the warning output holds `resize-pending` until the next PTY output. */
  async function ackRefusedOnLaggingScreen(tile: Tile, cols = UD_COLS + 1): Promise<{ typed: boolean[]; retryable: boolean[]; gone: boolean[] }> {
    await claudeTile(tile, COMPOSER_LINES);
    const typed = record(tile, "mayTypeAutomatically");
    const retryable = record(tile, "startupAckMayRetry");
    const gone = record(tile, "startupWarningGone");
    tile.pty.output(CHANNELS_WARNING);
    tile.service.resize(tile.id, cols, UD_ROWS);
    await until(() => retryable.length > 0, "the first refusal");
    expect(retryable, "the first attempt was refused for a lagging screen").toEqual([true]);
    expect(tile.pty.writes).toEqual([]);
    return { typed, retryable, gone };
  }

  test("a retry types nothing once the operator answered the warning by hand and the repaint shows a composer", async () => {
    await withTile(async (tile) => {
      const mark = logMark();
      const { typed, gone } = await ackRefusedOnLaggingScreen(tile);
      tile.pty.output(paint(COMPOSER_LINES));
      await until(() => typed.includes(true), "the retry that sees a readable screen");
      expect(gone).toEqual([true]);
      expect(tile.pty.writes, "no Return and no deferred prompt into what the operator types").toEqual([]);
      expect(logLinesSince(mark, `startup acknowledgement not typed into ${tile.id}: the warning is no longer on screen`)).toHaveLength(1);
    }, { prompt: "hello" });
  });

  test("a retry types Return once when the warning is still on screen after the lag", async () => {
    await withTile(async (tile) => {
      const { typed, gone } = await ackRefusedOnLaggingScreen(tile);
      tile.pty.output(paint(CHANNELS_WARNING.split("\r\n")));
      await until(() => tile.pty.writes.length === 1, "the acknowledgement");
      expect(tile.pty.writes).toEqual(["\r"]);
      expect(gone).toEqual([false]);
      expect(typed.filter(Boolean)).toHaveLength(1);
    });
  });

  test("a retry still sees the warning when a narrow tile wraps a word of it across two rows", async () => {
    await withTile(async (tile) => {
      const { gone } = await ackRefusedOnLaggingScreen(tile, NARROW_COLS);
      tile.pty.output(paint(CHANNELS_WARNING.split("\r\n")));
      await until(() => tile.pty.writes.length === 1, "the acknowledgement typed on the wrapped warning");
      expect(tile.pty.writes).toEqual(["\r"]);
      expect(gone).toEqual([false]);
    });
  });

  test("the first refused attempt is the only refusal written to the log while the retries wait", async () => {
    await withTile(async (tile) => {
      const mark = logMark();
      const { typed } = await ackRefusedOnLaggingScreen(tile);
      await until(() => typed.length >= 3, "two retries after the first attempt", 3000);
      const refusals = logLinesSince(mark, `startup acknowledgement not typed into ${tile.id}: the screen cannot be read`);
      expect(refusals, "one line for the first attempt, none for the quiet retries").toHaveLength(1);
    });
  });

  test("a PTY replaced while a retry waits is logged once, by the final loud re-ask", async () => {
    await withTile(async (tile) => {
      const mark = logMark();
      const { typed } = await ackRefusedOnLaggingScreen(tile);
      tile.pty.exit(1);
      await tile.service.restart(tile.id);
      await until(() => typed.length >= 3, "the quiet retry and the loud re-ask");
      await Bun.sleep(300);
      expect(typed.length, "no further attempt once the life changed").toBe(3);
      const lines = logLinesSince(mark, `startup acknowledgement not typed into ${tile.id}: the session was restarted meanwhile`);
      expect(lines).toHaveLength(1);
    });
  });
});
