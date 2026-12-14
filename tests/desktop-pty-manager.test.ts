import { expect, test } from "bun:test";
import type { IPty } from "node-pty";
import { PtyManager, validPtyDimensions } from "../desktop/src/main/pty-manager.ts";
import { reachedWithin } from "./_bounded-await";

type DataListener = (data: string) => void;
type ExitListener = (event: { exitCode: number }) => void;
type SpawnArgs = Parameters<typeof import("node-pty").spawn>;

class FakePty {
  private dataListener: DataListener | null = null;
  private exitListener: ExitListener | null = null;
  readonly writes: string[] = [];
  readonly resizes: Array<[number, number]> = [];
  killCalls = 0;
  killError: unknown = null;
  resizeError: unknown = null;

  constructor(readonly pid: number, private readonly dataOnRegistration: string | null = null) {}

  onData(listener: DataListener): void {
    this.dataListener = listener;
    if (this.dataOnRegistration !== null) listener(this.dataOnRegistration);
  }

  onExit(listener: ExitListener): void {
    this.exitListener = listener;
  }

  dataRegistered(): boolean {
    return this.dataListener !== null;
  }

  exitRegistered(): boolean {
    return this.exitListener !== null;
  }

  write(data: string): void {
    this.writes.push(data);
  }

  resize(cols: number, rows: number): void {
    if (this.resizeError) throw this.resizeError;
    this.resizes.push([cols, rows]);
  }

  kill(): void {
    this.killCalls++;
    if (this.killError) throw this.killError;
  }

  emitData(data: string): void {
    this.dataListener?.(data);
  }

  emitExit(exitCode = 0): void {
    this.exitListener?.({ exitCode });
  }

  asIPty(): IPty {
    return this as unknown as IPty;
  }
}

class FakePtyAdapter {
  readonly calls: Array<{
    file: SpawnArgs[0];
    args: string[];
    rawArgs: SpawnArgs[1];
    cwd: SpawnArgs[2]["cwd"];
    env: SpawnArgs[2]["env"];
    cols: number;
    rows: number;
    proc: FakePty;
  }> = [];

  constructor(private readonly dataOnRegistration: string | null = null) {}

  spawn(...[file, args, options]: SpawnArgs): IPty {
    const proc = new FakePty(this.calls.length + 1, this.dataOnRegistration);
    this.calls.push({
      file,
      args: typeof args === "string" ? [args] : args,
      rawArgs: args,
      cwd: options.cwd,
      env: options.env,
      cols: options.cols ?? 0,
      rows: options.rows ?? 0,
      proc
    });
    return proc.asIPty();
  }
}

class FakeTimers {
  private readonly timers: Array<{ callback: () => void; delay: number; cleared: boolean }> = [];

  setTimeout(callback: () => void, delay: number): NodeJS.Timeout {
    const timer = { callback, delay, cleared: false };
    this.timers.push(timer);
    return timer as unknown as NodeJS.Timeout;
  }

  clearTimeout(timer: NodeJS.Timeout): void {
    (timer as unknown as { cleared: boolean }).cleared = true;
  }

  activeCount(delay?: number): number {
    return this.timers.filter((timer) => !timer.cleared && (delay === undefined || timer.delay === delay)).length;
  }

  fire(delay: number): void {
    for (const timer of this.timers) {
      if (!timer.cleared && timer.delay === delay) {
        timer.cleared = true;
        timer.callback();
      }
    }
  }
}

function opts(command: string, shell = "powershell.exe") {
  return { command, shell, interactive: false };
}

function createManager(adapter: FakePtyAdapter, timers = new FakeTimers()) {
  const reports: Array<[string, string, unknown]> = [];
  const scans: unknown[] = [];
  const marker = { live: true };
  let scanCount = 0;
  const manager = new PtyManager({
    pty: adapter,
    now: () => 1_000,
    setTimeout: timers.setTimeout.bind(timers),
    clearTimeout: timers.clearTimeout.bind(timers),
    reportError: (scope, message, error) => reports.push([scope, message, error]),
    scanJobStartup: ((status: unknown) => {
      scans.push(status);
      scanCount++;
      if (scanCount === 1) return { status: marker, reportFailure: false };
      if (scanCount === 2) return { status: null, reportFailure: true };
      return { status: null, reportFailure: false };
    }) as never
  });
  return { manager, reports, scans, marker, timers };
}

function retiredOf(manager: PtyManager): Map<IPty, unknown> {
  return (manager as unknown as { retired: Map<IPty, unknown> }).retired;
}

function dimensionsOf(manager: PtyManager, id: string): { cols: number; rows: number } | undefined {
  const state = (manager as unknown as { procs: Map<string, { cols: number; rows: number }> }).procs.get(id);
  return state && { cols: state.cols, rows: state.rows };
}

test("PtyManager makes a killed tile unavailable while retaining its process by identity", () => {
  const adapter = new FakePtyAdapter();
  const { manager, timers } = createManager(adapter);

  manager.spawn("tile-7", "C:/work", opts("first"));
  const first = adapter.calls[0]!.proc;
  manager.kill("tile-7");

  expect(manager.isAlive("tile-7")).toBe(false);
  expect(manager.pid("tile-7")).toBeNull();
  expect(manager.write("tile-7", "dropped")).toBe(false);
  expect(first.killCalls).toBe(1);
  expect(retiredOf(manager).has(first.asIPty())).toBe(true);
  expect(timers.activeCount(3_000)).toBe(1);
});

test("PtyManager immediately replaces a killed generation and ignores its data and exit", () => {
  const adapter = new FakePtyAdapter();
  const { manager } = createManager(adapter);
  const data: string[] = [];
  const exits: Array<{ id: string; exitCode: number }> = [];
  manager.on("data", ({ data: chunk }) => data.push(chunk));
  manager.on("exit", (event) => exits.push(event));

  expect(manager.spawn("tile-7", "C:/first", opts("first"))).toBe(1);
  const first = adapter.calls[0]!.proc;
  expect(manager.spawn("tile-7", "C:/second", opts("second"))).toBe(2);
  const second = adapter.calls[1]!.proc;

  expect(manager.isAlive("tile-7")).toBe(true);
  expect(manager.pid("tile-7")).toBe(second.pid);
  expect(retiredOf(manager).has(first.asIPty())).toBe(true);
  expect(manager.write("tile-7", "new input")).toBe(true);
  expect(second.writes).toEqual(["new input"]);

  first.emitData("old output");
  first.emitExit(9);
  second.emitData("new output");

  expect(data).toEqual(["new output"]);
  expect(exits).toEqual([]);
  expect(retiredOf(manager).size).toBe(0);
  expect(manager.pid("tile-7")).toBe(second.pid);

  second.emitExit(0);
  expect(exits).toEqual([{ id: "tile-7", exitCode: 0 }]);
});

test("PtyManager reports one unacknowledged retired process and retains it until exit", () => {
  const adapter = new FakePtyAdapter();
  const { manager, reports, timers } = createManager(adapter);

  manager.spawn("tile-7", "C:/work", opts("first"));
  const first = adapter.calls[0]!.proc;
  manager.kill("tile-7");
  timers.fire(3_000);

  expect(first.killCalls).toBe(1);
  expect(reports).toHaveLength(1);
  expect(reports[0]![0]).toBe("pty");
  expect(reports[0]![1]).toContain("tile-7");
  expect(reports[0]![1]).toContain("1");
  expect(retiredOf(manager).has(first.asIPty())).toBe(true);
  expect(timers.activeCount()).toBe(0);

  first.emitExit();
  expect(retiredOf(manager).size).toBe(0);
  expect(timers.activeCount()).toBe(0);
  expect(reports).toHaveLength(1);
});

test("PtyManager killAll reissues kill for a retained old process", () => {
  const adapter = new FakePtyAdapter();
  const { manager } = createManager(adapter);

  manager.spawn("tile-7", "C:/work", opts("first"));
  const first = adapter.calls[0]!.proc;
  manager.kill("tile-7");
  manager.killAll();

  expect(first.killCalls).toBe(2);
});

test("PtyManager reports synchronous failures while retaining the old process for a later killAll", () => {
  const adapter = new FakePtyAdapter();
  const { manager, reports } = createManager(adapter);
  const failure = new Error("access denied");

  manager.spawn("tile-7", "C:/work", opts("first"));
  const first = adapter.calls[0]!.proc;
  first.killError = failure;
  manager.kill("tile-7");

  expect(manager.isAlive("tile-7")).toBe(false);
  expect(retiredOf(manager).has(first.asIPty())).toBe(true);
  expect(reports).toHaveLength(1);
  expect(reports[0]).toEqual(["pty", expect.stringContaining("tile-7"), failure]);

  first.killError = null;
  manager.killAll();
  expect(first.killCalls).toBe(2);
});

test("PtyManager applies terminal JobStartup status updates through handleData", () => {
  const adapter = new FakePtyAdapter();
  const { manager, reports, scans, marker } = createManager(adapter);

  manager.spawn("tile-7", "C:/work", opts("first"));
  const proc = adapter.calls[0]!.proc;
  proc.emitData("first");
  proc.emitData("second");
  proc.emitData("third");

  expect(scans).toHaveLength(3);
  expect(scans[1]).toBe(marker);
  expect(scans[2]).toBeNull();
  expect(reports).toEqual([["pty", "kory-job: tree kill disabled for tile tile-7", undefined]]);
});

const LAUNCH = { launcher: "C:\\Kory\\kory-tile-launcher.exe", deckPid: 42, program: "C:\\Tools\\claude.exe", args: [] as string[] };

function launchOpts(launch?: typeof LAUNCH) {
  return { command: "claude", shell: "", interactive: false, ...(launch ? { launch } : {}) };
}

function createScanningManager(adapter: FakePtyAdapter) {
  const reports: Array<[string, string, unknown]> = [];
  const timers = new FakeTimers();
  const manager = new PtyManager({
    pty: adapter,
    now: () => 1_000,
    setTimeout: timers.setTimeout.bind(timers),
    clearTimeout: timers.clearTimeout.bind(timers),
    reportError: (scope, message, error) => reports.push([scope, message, error]),
    platform: "win32",
    launchFs: {
      existsSync: (path) => path === LAUNCH.program,
      readText: (path) => {
        throw new Error(`no fixture text for ${path}`);
      }
    }
  });
  return { manager, reports };
}

test("PtyManager spawns a launch tile through the launcher and ignores the shell's Job Object warning", () => {
  const adapter = new FakePtyAdapter();
  const { manager, reports } = createScanningManager(adapter);

  manager.spawn("tile-7", "C:/work", launchOpts(LAUNCH));
  manager.spawn("tile-8", "C:/work", launchOpts());
  expect(adapter.calls[0]!.file).toBe(LAUNCH.launcher);
  expect(adapter.calls[0]!.rawArgs).toBe("--deck-pid 42 -- C:\\Tools\\claude.exe");
  adapter.calls[0]!.proc.emitData("WARNING: kory-job: tree kill disabled: x\r\n");
  adapter.calls[1]!.proc.emitData("WARNING: kory-job: tree kill disabled: x\r\n");

  expect(reports).toEqual([["pty", "kory-job: tree kill disabled for tile tile-8", undefined]]);
});

test("PtyManager reports a launcher failure at the head of a launch tile's output once", () => {
  const adapter = new FakePtyAdapter();
  const { manager, reports } = createScanningManager(adapter);

  manager.spawn("tile-7", "C:/work", launchOpts(LAUNCH));
  const proc = adapter.calls[0]!.proc;
  proc.emitData("kory-");
  proc.emitData("launch: program is not an absolute .exe\r\n");
  proc.emitData("kory-launch: program is not an absolute .exe\r\n");

  expect(reports).toEqual([["pty", "kory-launch: the tile launcher failed", "tile tile-7"]]);
});

test("PtyManager does not report a kory-launch line that follows the launched program's own output", () => {
  const adapter = new FakePtyAdapter();
  const { manager, reports } = createScanningManager(adapter);

  manager.spawn("tile-7", "C:/work", launchOpts(LAUNCH));
  const proc = adapter.calls[0]!.proc;
  proc.emitData("\x1b[?9001h\x1b[?1004h\x1b[?25l\x1b[2J\x1b[m\x1b[HWelcome to Claude Code\r\n");
  proc.emitData("kory-launch: quoted by the program\r\n");

  expect(reports).toEqual([]);
});

test("PtyManager never reads a kory-launch line from a tile spawned through the shell", () => {
  const adapter = new FakePtyAdapter();
  const { manager, reports } = createScanningManager(adapter);

  manager.spawn("tile-7", "C:/work", launchOpts());
  adapter.calls[0]!.proc.emitData("kory-launch: printed by the program itself\r\n");

  expect(reports).toEqual([]);
});

test("PtyManager hands node-pty a launch tile's arguments as one command line string, and a shell tile's as an array", () => {
  const adapter = new FakePtyAdapter();
  const { manager } = createScanningManager(adapter);
  const launch = { ...LAUNCH, args: ["--settings", '{"a":"x y\\"}', ""] };

  manager.spawn("tile-7", "C:/work", launchOpts(launch));
  manager.spawn("tile-8", "C:/work", launchOpts());

  expect(adapter.calls[0]!.rawArgs).toBe('--deck-pid 42 -- C:\\Tools\\claude.exe --settings "{\\"a\\":\\"x y\\\\\\"}" ""');
  expect(Array.isArray(adapter.calls[1]!.rawArgs)).toBe(true);
});

test("PtyManager starts a launch whose program does not resolve through the shell, reports it, and scans it as a shell tile", () => {
  const adapter = new FakePtyAdapter();
  const { manager, reports } = createScanningManager(adapter);
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";

  manager.spawn("tile-7", "C:/work", launchOpts({ ...LAUNCH, program: "claude" }), { [pathKey]: "C:\\Empty" });
  const call = adapter.calls[0]!;
  call.proc.emitData("kory-launch: printed by the program itself\r\n");
  call.proc.emitData("WARNING: kory-job: tree kill disabled: x\r\n");

  expect(call.file).toBe("powershell.exe");
  expect(Array.isArray(call.rawArgs)).toBe(true);
  expect(reports).toEqual([
    ["pty", "kory-launch: the launch target did not resolve; tile started through the shell", "tile tile-7: not-found"],
    ["pty", "kory-job: tree kill disabled for tile tile-7", undefined]
  ]);
});

const NO_OUTPUT_REPORT: [string, string, unknown] = ["pty", "kory-launch: the tile launcher exited before any output", "tile tile-7"];

test("PtyManager reports a launch tile that exits before any visible output, and still emits its exit", () => {
  const adapter = new FakePtyAdapter();
  const { manager, reports } = createScanningManager(adapter);
  const exits: Array<{ id: string; exitCode: number }> = [];
  manager.on("exit", (event) => exits.push(event));

  manager.spawn("tile-7", "C:/work", launchOpts(LAUNCH));
  adapter.calls[0]!.proc.emitData("\x1b[?9001h\x1b[?1004h");
  adapter.calls[0]!.proc.emitExit(3221225781);

  expect(reports).toEqual([NO_OUTPUT_REPORT]);
  expect(exits).toEqual([{ id: "tile-7", exitCode: 3221225781 }]);
});

test("PtyManager does not report a launch tile's exit after visible output or after a launcher failure report", () => {
  const adapter = new FakePtyAdapter();
  const { manager, reports } = createScanningManager(adapter);

  manager.spawn("tile-7", "C:/work", launchOpts(LAUNCH));
  adapter.calls[0]!.proc.emitData("Welcome to Claude Code\r\n");
  adapter.calls[0]!.proc.emitExit(0);
  expect(reports).toEqual([]);

  manager.spawn("tile-7", "C:/work", launchOpts(LAUNCH));
  adapter.calls[1]!.proc.emitData("kory-launch: CreateProcessW failed (os error 3)\r\n");
  adapter.calls[1]!.proc.emitExit(125);
  expect(reports).toEqual([["pty", "kory-launch: the tile launcher failed", "tile tile-7"]]);
});

test("PtyManager does not report a silent exit of a killed or replaced launch tile, nor of a shell tile", () => {
  const adapter = new FakePtyAdapter();
  const { manager, reports } = createScanningManager(adapter);

  manager.spawn("tile-7", "C:/work", launchOpts(LAUNCH));
  manager.kill("tile-7");
  adapter.calls[0]!.proc.emitExit(1);
  manager.spawn("tile-7", "C:/work", launchOpts(LAUNCH));
  manager.spawn("tile-7", "C:/work", launchOpts(LAUNCH));
  adapter.calls[1]!.proc.emitExit(1);
  manager.spawn("tile-9", "C:/work", launchOpts());
  adapter.calls[3]!.proc.emitExit(1);

  expect(reports).toEqual([]);
});

test("PtyManager gives a replacement PTY a distinct life identity", () => {
  const adapter = new FakePtyAdapter();
  const { manager } = createManager(adapter);

  manager.spawn("tile-7", "C:/first", opts("first"));
  const firstLife = manager.life("tile-7");
  expect(manager.life("tile-7")).toBe(firstLife);
  manager.spawn("tile-7", "C:/second", opts("second"));
  const secondLife = manager.life("tile-7");

  expect(firstLife).not.toBeNull();
  expect(secondLife).not.toBeNull();
  expect(secondLife).not.toBe(firstLife);
});

test("PtyManager announces a live terminal's initial dimensions", () => {
  const adapter = new FakePtyAdapter();
  const { manager } = createManager(adapter);
  const starts: Array<{ id: string; cols: number; rows: number; life: object | null }> = [];

  manager.spawn("tile-7", "C:/work", opts("claude"), undefined, ({ id, cols, rows }: { id: string; cols: number; rows: number }) => {
    starts.push({ id, cols, rows, life: manager.life(id) });
  });

  expect(starts).toEqual([{ id: "tile-7", cols: 80, rows: 24, life: expect.any(Object) }]);
});

test("PtyManager registers terminal data after its start callback", () => {
  const adapter = new FakePtyAdapter("initial output");
  const { manager } = createManager(adapter);
  const events: string[] = [];
  manager.on("data", () => events.push("data"));

  manager.spawn("tile-7", "C:/work", opts("bash"), undefined, () => events.push("start"));

  expect(events).toEqual(["start", "data"]);
});

test("PtyManager retires a live PTY when its start callback fails", () => {
  const adapter = new FakePtyAdapter();
  const { manager } = createManager(adapter);
  const failure = new Error("screen setup failed");

  expect(() => manager.spawn("tile-7", "C:/work", opts("bash"), undefined, () => { throw failure; })).toThrow(failure);

  const proc = adapter.calls[0]!.proc;
  expect(manager.isAlive("tile-7")).toBe(false);
  expect(proc.killCalls).toBe(1);
  expect(proc.dataRegistered()).toBe(false);
  expect(proc.exitRegistered()).toBe(true);
});

test("validPtyDimensions rejects NaN and zero", () => {
  expect(validPtyDimensions(Number.NaN, 24)).toBe(false);
  expect(validPtyDimensions(80, Number.NaN)).toBe(false);
  expect(validPtyDimensions(0, 24)).toBe(false);
  expect(validPtyDimensions(80, 0)).toBe(false);
});

test("PtyManager rejects invalid sizes and preserves dimensions when native resize fails", () => {
  const adapter = new FakePtyAdapter();
  const { manager, reports } = createManager(adapter);

  manager.spawn("tile-7", "C:/work", opts("first"));
  const proc = adapter.calls[0]!.proc;
  expect(manager.resize("tile-7", 100, 30)).toBe(true);
  expect(dimensionsOf(manager, "tile-7")).toEqual({ cols: 100, rows: 30 });

  for (const [cols, rows] of [
    [Number.NaN, 30],
    [Number.POSITIVE_INFINITY, 30],
    [80.5, 30],
    [0, 30],
    [-1, 30],
    [80, Number.NaN],
    [80, Number.POSITIVE_INFINITY],
    [80, 30.5],
    [80, 0],
    [80, -1],
    [1025, 1024]
  ]) {
    expect(manager.resize("tile-7", cols!, rows!)).toBe(false);
  }
  expect(proc.resizes).toEqual([[100, 30]]);

  const failure = new Error("resize rejected");
  proc.resizeError = failure;
  expect(manager.resize("tile-7", 120, 40)).toBe(false);
  expect(dimensionsOf(manager, "tile-7")).toEqual({ cols: 100, rows: 30 });
  expect(reports).toEqual([["pty", "failed to resize PTY for tile tile-7", failure]]);
});

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function watch<T>(promise: Promise<T>): { settled: () => boolean; value: () => Promise<T> } {
  let done = false;
  const value = promise.then((v) => {
    done = true;
    return v;
  });
  return { settled: () => done, value: () => reachedWithin(value, "the kill outcome") };
}

test("PtyManager killAndWait retires the live process at once and resolves exited only after that process exits", async () => {
  const adapter = new FakePtyAdapter();
  const { manager } = createManager(adapter);
  manager.spawn("tile-7", "C:/work", opts("first"));
  const first = adapter.calls[0]!.proc;

  const waiting = watch(manager.killAndWait("tile-7"));
  await turn();

  expect(first.killCalls).toBe(1);
  expect(manager.isAlive("tile-7")).toBe(false);
  expect(waiting.settled(), "no outcome before the process exited").toBe(false);
  first.emitExit(0);
  expect(await waiting.value()).toBe("exited");
});

test("PtyManager killAndWait resolves unacknowledged when the kill-ack timer fires, and a late exit changes nothing", async () => {
  const adapter = new FakePtyAdapter();
  const { manager, timers } = createManager(adapter);
  manager.spawn("tile-7", "C:/work", opts("first"));
  const first = adapter.calls[0]!.proc;

  const waiting = watch(manager.killAndWait("tile-7"));
  timers.fire(3_000);
  expect(await waiting.value()).toBe("unacknowledged");
  expect(manager.hasRetired("tile-7")).toBe(true);

  first.emitExit(0);
  expect(manager.hasRetired("tile-7")).toBe(false);
  expect(await waiting.value()).toBe("unacknowledged");
});

test("PtyManager killAndWait after a spawn over a live process waits for both retired processes", async () => {
  const adapter = new FakePtyAdapter();
  const { manager } = createManager(adapter);
  manager.spawn("tile-7", "C:/first", opts("first"));
  manager.spawn("tile-7", "C:/second", opts("second"));
  const [first, second] = [adapter.calls[0]!.proc, adapter.calls[1]!.proc];

  const waiting = watch(manager.killAndWait("tile-7"));
  second.emitExit(0);
  await turn();
  expect(waiting.settled(), "the older retired process is still alive").toBe(false);
  first.emitExit(0);
  expect(await waiting.value()).toBe("exited");
});

test("PtyManager killAndWait of a tile with nothing live or retired resolves exited at once", async () => {
  const { manager } = createManager(new FakePtyAdapter());
  expect(await reachedWithin(manager.killAndWait("tile-7"), "an idle tile's kill outcome")).toBe("exited");
});

test("PtyManager hasRetired follows the retired process of its own tile only", () => {
  const adapter = new FakePtyAdapter();
  const { manager } = createManager(adapter);
  manager.spawn("tile-7", "C:/work", opts("first"));
  manager.spawn("tile-8", "C:/work", opts("other"));
  const first = adapter.calls[0]!.proc;

  expect(manager.hasRetired("tile-7")).toBe(false);
  manager.kill("tile-7");
  expect(manager.hasRetired("tile-7")).toBe(true);
  expect(manager.hasRetired("tile-8")).toBe(false);
  first.emitExit(0);
  expect(manager.hasRetired("tile-7")).toBe(false);
});

test("PtyManager killAndWait after a synchronous kill failure stays pending until the kill-ack timer", async () => {
  const adapter = new FakePtyAdapter();
  const { manager, reports, timers } = createManager(adapter);
  manager.spawn("tile-7", "C:/work", opts("first"));
  adapter.calls[0]!.proc.killError = new Error("access denied");

  const waiting = watch(manager.killAndWait("tile-7"));
  await turn();
  expect(waiting.settled()).toBe(false);
  expect(reports).toHaveLength(1);
  timers.fire(3_000);
  expect(await waiting.value()).toBe("unacknowledged");
});

test("PtyManager killAndWait ignores a retired process of another tile", async () => {
  const adapter = new FakePtyAdapter();
  const { manager } = createManager(adapter);
  manager.spawn("tile-7", "C:/work", opts("first"));
  manager.spawn("tile-8", "C:/work", opts("other"));
  const first = adapter.calls[0]!.proc;
  manager.kill("tile-8");

  const waiting = watch(manager.killAndWait("tile-7"));
  first.emitExit(0);
  expect(await waiting.value()).toBe("exited");
  expect(manager.hasRetired("tile-8")).toBe(true);
});

test("PtyManager reports the geometry of a live terminal as the last resize left it", () => {
  const adapter = new FakePtyAdapter();
  const { manager } = createManager(adapter);
  expect(manager.size("tile-9")).toBeNull();
  manager.spawn("tile-9", "C:/work", opts("first"));
  expect(manager.size("tile-9")).toEqual({ cols: 80, rows: 24 });
  manager.resize("tile-9", 45, 40);
  expect(manager.size("tile-9")).toEqual({ cols: 45, rows: 40 });
  adapter.calls[0]!.proc.emitExit(0);
  expect(manager.size("tile-9")).toBeNull();
});

test("PtyManager two killAndWait calls on one tile issue one kill and share the outcome", async () => {
  const adapter = new FakePtyAdapter();
  const { manager } = createManager(adapter);
  manager.spawn("tile-7", "C:/work", opts("first"));
  const first = adapter.calls[0]!.proc;

  const a = watch(manager.killAndWait("tile-7"));
  const b = watch(manager.killAndWait("tile-7"));
  first.emitExit(0);
  expect([await a.value(), await b.value()]).toEqual(["exited", "exited"]);
  expect(first.killCalls).toBe(1);
});
