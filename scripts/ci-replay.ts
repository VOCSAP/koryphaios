// Replays the test steps of the desktop build workflow on the current working tree:
// natively, and with --docker the ubuntu job in a container, both at once. Steps
// are read from the workflow, so a step added there is replayed here.
// Usage: bun scripts/ci-replay.ts [--docker] [--no-native] [--split N] [--all-steps] [--ci-order] [--keep] [--json <file>]
// CI_REPLAY_TMP=<dir> puts every log and temp file in a folder the caller owns and
// removes; unset or empty, the script makes a temp folder and removes it itself.
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  balanceBins,
  classifyStep,
  describeDrift,
  dockerRunArgs,
  expandExpressions,
  failedTests,
  nulList,
  parseFileDurations,
  parseWorkflowSteps,
  planSteps,
  purgeEnv,
  recap,
  stepTimeoutMs,
  treeArchiveArgv,
  type PlannedStep,
  type TrackedState,
  type WorkflowStep,
} from "./ci-replay/steps.ts";
import { parseResult, readBunLog, rebaseChild, ReplayRecord, type CiReplayResultV1, type LogFailure, type LogReading, type ReadOptions, type ReplayStepStatus } from "./ci-replay/result.ts";

const ROOT = resolve(import.meta.dir, "..");
const WORKFLOW = join(ROOT, ".github", "workflows", "desktop-build.yml");
const IS_WIN = process.platform === "win32";
const NATIVE = "native/build";
const DOCKER = "docker/build";
// The log folder as the container names it, under its own CI_REPLAY_TMP.
const CONTAINER_LOGS = "/work/tmp/logs/";

let args: string[] = [];
const flag = (n: string) => args.includes(n);
let SPLIT = 6;
let WANT_DOCKER = false;
let WANT_NATIVE = true;
let ALL_STEPS = false;
// Set by the container only: its tree starts without desktop/node_modules, as a runner's does.
let CI_ORDER = false;
// The temp folder this process made itself: the only one it ever empties.
let ownedTmp: string | undefined;
let TMP = "";
let LOGS = "";

interface Row {
  label: string;
  ok: boolean;
  sec: number;
  note?: string;
  logs: string[];
}

// One process whose log is read for the result document.
interface Leaf {
  id: string;
  cwd: string;
  log: string;
  /** Reporter lines (stderr) in their own file, so a test printing on stdout cannot imitate them. */
  split: boolean;
  read: ReadOptions;
  /** Whether the log holds everything a process that ended by itself had to report. */
  expect?: (reading: LogReading) => boolean;
}

interface JsonRun {
  dest: string;
  record: ReplayRecord;
  /** Folders of the announced logs: all that an owned TMP keeps. */
  keep: string[];
}

let json: JsonRun | undefined;

export interface Child {
  pid: number;
  exited: Promise<number>;
}

const live = new Set<Child>();
const openLeaves = new Map<string, Leaf>();
let dockerName = "";
// Set by the first SIGINT or SIGTERM: nothing starts and no job resumes after it.
let stopping = false;
const never = <T>(): Promise<T> => new Promise<T>(() => {});

const KILL_COMMAND_MS = 5_000;
const STOP_DEADLINE_MS = 10_000;

// A kill command that hangs must not hold the interruption.
export async function boundedCommand(argv: string[], timeoutMs: number, spawn: typeof Bun.spawn = Bun.spawn): Promise<void> {
  try {
    const proc = spawn(argv, { stdout: "pipe", stderr: "pipe" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const code = await Promise.race([proc.exited, new Promise<null>((done) => (timer = setTimeout(() => done(null), timeoutMs)))]);
    clearTimeout(timer);
    if (code === null) {
      proc.kill();
      proc.unref?.();
      console.error(`[ci-replay] ${argv.join(" ")} still running after ${timeoutMs} ms`);
    } else if (code !== 0) {
      const said = await Promise.all([new Response(proc.stdout as ReadableStream).text(), new Response(proc.stderr as ReadableStream).text()]);
      console.error(`[ci-replay] ${argv.join(" ")} exited ${code}: ${said.join(" ").trim()}`);
    }
  } catch (e) {
    console.error(`[ci-replay] ${argv.join(" ")} failed: ${(e as Error).message}`);
  }
}

async function killTree(pid: number): Promise<void> {
  if (IS_WIN) return boundedCommand(["taskkill", "/PID", String(pid), "/T", "/F"], KILL_COMMAND_MS);
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch (e) {
      console.error(`[ci-replay] could not kill pid ${pid}: ${String(e)}`);
    }
  }
}

// Resolves once every child has exited, or at the deadline.
export async function stopChildren(children: readonly Child[], kill: (child: Child) => Promise<void>, deadlineMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = Promise.all(children.flatMap((c) => [kill(c), c.exited]));
  const late = new Promise<"late">((done) => (timer = setTimeout(() => done("late"), deadlineMs)));
  if ((await Promise.race([stopped, late])) === "late") console.error(`[ci-replay] children still running after ${deadlineMs} ms`);
  clearTimeout(timer);
}

async function killAll(): Promise<void> {
  await Promise.all([stopChildren([...live], (c) => killTree(c.pid), STOP_DEADLINE_MS), dockerName ? boundedCommand(["docker", "kill", dockerName], STOP_DEADLINE_MS) : undefined]);
}

// The logs of a child still running are still being written: capture waits for the stop.
export async function finaliseInterruption(stop: () => Promise<void>, capture: () => void): Promise<void> {
  await stop();
  capture();
}

// The first signal finalises once; a second one does not wait for it.
export function oneShot(finalise: () => Promise<void>, exit: (code: number) => void): () => void {
  let started = false;
  return () => {
    if (started) return exit(130);
    started = true;
    void finalise()
      .catch((e) => console.error(`[ci-replay] could not finalise the interruption: ${(e as Error).message}`))
      .finally(() => exit(130));
  };
}

export function findBash(): string {
  if (IS_WIN) {
    for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs")]) {
      const p = base && join(base, "Git", "bin", "bash.exe");
      if (p && existsSync(p)) return p;
    }
    throw new Error("Git Bash not found: the workflow steps are bash scripts and the WSL bash would run them in another file system");
  }
  return Bun.which("bash") ?? "bash";
}

let bashPath = "";
function bash(): string {
  return (bashPath ||= findBash());
}

function jsonDestination(argv: readonly string[]): string | undefined {
  const at = argv.indexOf("--json");
  if (at < 0) return undefined;
  const refuse = (why: string): never => {
    console.error(`[ci-replay] --json ${why}`);
    process.exit(2);
  };
  if (argv.indexOf("--json", at + 1) >= 0) refuse("is given twice");
  const value = argv[at + 1];
  if (value === undefined || value === "-" || value.startsWith("--")) return refuse("needs a file path");
  const dest = resolve(value);
  if (!statSync(dirname(dest), { throwIfNoEntry: false })?.isDirectory()) refuse(`needs an existing folder for ${dest}`);
  if (lstatSync(dest, { throwIfNoEntry: false })) refuse(`refuses an existing destination: ${dest}`);
  return dest;
}

export function setup(argv: string[]): void {
  args = argv;
  const dest = jsonDestination(args);
  const splitIdx = args.indexOf("--split");
  SPLIT = splitIdx >= 0 ? Number(args[splitIdx + 1]) : 6;
  if (!Number.isInteger(SPLIT) || SPLIT < 1) {
    console.error("--split needs a positive integer");
    process.exit(2);
  }
  WANT_DOCKER = flag("--docker");
  WANT_NATIVE = !flag("--no-native");
  ALL_STEPS = flag("--all-steps");
  CI_ORDER = flag("--ci-order");
  // An empty value would resolve to the caller's folder.
  const given = process.env.CI_REPLAY_TMP || undefined;
  const root = resolve(given ?? mkdtempSync(join(tmpdir(), "ci-replay-")));
  ownedTmp = given === undefined ? root : undefined;
  TMP = root.replace(/\\/g, "/");
  stopping = false;
  openLeaves.clear();
  LOGS = join(TMP, "logs");
  mkdirSync(LOGS, { recursive: true });
  mkdirSync(join(TMP, "no-hooks"), { recursive: true });
  writeFileSync(join(TMP, "github_path"), "");
  json = undefined;
  if (dest) {
    // A folder of its own per run: logs are appended to, and an earlier document still points at its own.
    LOGS = mkdtempSync(join(resolve(LOGS), "run-"));
    json = { dest, record: new ReplayRecord(), keep: [LOGS] };
  }
}

// Each of these changes what `bun test` prints: agent mode drops the file headers,
// forced colour replaces the (fail) marker.
const REPORTER_ENV: ReadonlySet<string> = new Set(["AGENT", "REPL_ID", "FORCE_COLOR"]);

// Every child of the replay gets this environment, built from `base` by the purge.
export function childEnv(base: Record<string, string | undefined>, tmp: string, extraPath: readonly string[]): Record<string, string> {
  const env = purgeEnv(base);
  for (const k of Object.keys(env)) if (REPORTER_ENV.has(k.toUpperCase())) delete env[k];
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  env[pathKey] = [...extraPath, env[pathKey] ?? ""].join(delimiter);
  Object.assign(env, {
    CI: "true",
    GITHUB_ACTIONS: "true",
    RUNNER_TEMP: tmp,
    GITHUB_PATH: join(tmp, "github_path"),
    TEMP: tmp,
    TMP: tmp,
    TMPDIR: tmp,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: join(tmp, "no-hooks"),
  });
  return env;
}

let extraPath: string[] = [];

function currentEnv(): Record<string, string> {
  return childEnv(process.env, TMP, extraPath);
}

export async function run(
  argv: string[],
  cwd: string,
  log: string,
  timeoutMs?: number,
  watch: { errLog?: string; onTimeout?: () => void } = {},
  io: { open?: typeof openSync; spawn?: typeof Bun.spawn } = {},
): Promise<number> {
  if (stopping) return never<number>();
  const open = io.open ?? openSync;
  const spawn = io.spawn ?? Bun.spawn;
  // An fd left open blocks the removal of the replay folder on Windows.
  const opened: number[] = [];
  let outcome: number | "overdue";
  try {
    const fd = open(log, "w");
    opened.push(fd);
    const errFd = watch.errLog ? open(watch.errLog, "w") : fd;
    if (errFd !== fd) opened.push(errFd);
    const proc = spawn(argv, { cwd, env: currentEnv(), stdout: fd, stderr: errFd, detached: !IS_WIN });
    live.add(proc);
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let lastWait: ReturnType<typeof setTimeout> | undefined;
    // A kill can be refused and a child can outlive it: a timed out step still ends.
    const overdue = new Promise<"overdue">((done) => {
      if (!timeoutMs) return;
      expiry = setTimeout(() => {
        watch.onTimeout?.();
        void killTree(proc.pid);
        lastWait = setTimeout(() => done("overdue"), STOP_DEADLINE_MS);
      }, timeoutMs);
    });
    outcome = await Promise.race([proc.exited, overdue]);
    clearTimeout(expiry);
    clearTimeout(lastWait);
    if (outcome === "overdue") {
      console.error(`[ci-replay] pid ${proc.pid} still running ${STOP_DEADLINE_MS} ms after its timeout`);
      // It stays in `live` for the last stop, without holding the replay open.
      proc.unref();
    } else live.delete(proc);
  } finally {
    for (const fd of opened) closeSync(fd);
  }
  // The finaliser owns what happens to a child it stopped.
  return stopping ? never<number>() : outcome === "overdue" ? 1 : outcome;
}

const stderrLog = (log: string): string => log.replace(/\.log$/, ".stderr.log");

// Judged from its log with or without a document, so both modes turn the same line red.
function settle(leaf: Leaf, status: ReplayStepStatus): { ok: boolean; whole: boolean } {
  openLeaves.delete(leaf.id);
  const cutShort = status === "timeout" || status === "interrupted";
  const reporter = leaf.split ? stderrLog(leaf.log) : leaf.log;
  let failures: LogFailure[] = [];
  let whole = false;
  try {
    const reading = readBunLog(readFileSync(reporter, "utf8"), { ...leaf.read, cutShort });
    failures = reading.failures;
    whole = reading.complete && (cutShort || !leaf.expect || leaf.expect(reading));
  } catch (e) {
    console.error(`[ci-replay] cannot read the log of ${leaf.id}: ${(e as Error).message}`);
  }
  // A step that exits 0 over failing tests is red: nothing passes with a failure in it.
  const judged = status === "pass" && (!whole || failures.length > 0) ? "fail" : status;
  if (cutShort || !whole) json?.record.incomplete();
  json?.record.finish(leaf.id, judged, failures);
  return { ok: judged === "pass", whole };
}

interface Outcome {
  code: number;
  ok: boolean;
  whole: boolean;
}

// Why a step is red although its process exited 0.
function despiteExit(o: Outcome): string | undefined {
  if (o.ok || o.code !== 0) return undefined;
  return o.whole ? "FAILING TESTS DESPITE EXIT 0" : "LOG INCOMPLETE";
}

async function runLeaf(argv: string[], leaf: Leaf, timeoutMs?: number): Promise<Outcome & { logs: string[] }> {
  if (stopping) return never();
  const errLog = leaf.split ? stderrLog(leaf.log) : undefined;
  const logs = errLog ? [errLog, leaf.log] : [leaf.log];
  json?.record.start(leaf.id, logs);
  openLeaves.set(leaf.id, leaf);
  let timedOut = false;
  const code = await run(argv, leaf.cwd, leaf.log, timeoutMs, { errLog, onTimeout: () => (timedOut = true) });
  const judged = settle(leaf, timedOut ? "timeout" : code === 0 ? "pass" : "fail");
  return { code, ...judged, logs };
}

// partition-pure-tests announces its invocation count on stdout: fewer recaps is a run cut short.
function everyInvocationRecapped(stdoutLog: string, reading: LogReading): boolean {
  const declared = readFileSync(stdoutLog, "utf8").match(/\[partition-pure-tests\] (\d+) invocation\(s\)/);
  return declared !== null && reading.recaps === Number(declared[1]);
}

function absorbGithubPath(): void {
  const added = readFileSync(join(TMP, "github_path"), "utf8").split(/\r?\n/).filter(Boolean);
  writeFileSync(join(TMP, "github_path"), "");
  extraPath = [...added, ...extraPath];
}

async function ensurePinnedBun(): Promise<Row> {
  const start = Date.now();
  const pinned = readFileSync(join(ROOT, ".bun-version"), "utf8").trim();
  const probe = (): string => {
    const env = currentEnv();
    const bun = Bun.which("bun", { PATH: env[Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH"] });
    return bun ? Bun.spawnSync([bun, "--version"]).stdout.toString().trim() : "";
  };
  let note = `bun ${pinned} already on PATH`;
  if (probe() !== pinned) {
    const log = join(LOGS, "00-pinned-bun.log");
    json?.record.start(`${NATIVE}/toolchain`, [log]);
    // The package's own postinstall can exit non-zero while the platform binary is extracted.
    const env = currentEnv();
    const npm = Bun.which("npm", { PATH: env[Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH"] }) ?? "npm";
    await run([npm, "install", "--prefix", join(TMP, "bun"), "--no-audit", "--no-fund", `bun@${pinned}`], ROOT, log);
    const plat = IS_WIN ? "windows" : process.platform;
    const dir = join(TMP, "bun", "node_modules", "@oven", `bun-${plat}-${process.arch}`, "bin");
    extraPath = [dir, ...extraPath];
    if (probe() !== pinned) throw new Error(`could not provide bun ${pinned}: see ${log}`);
    note = `bun ${pinned} installed in the temp folder`;
  }
  return { label: "toolchain", ok: true, sec: (Date.now() - start) / 1000, note, logs: [] };
}

export async function plainStep(step: WorkflowStep, idx: number, pure = false, write: typeof writeFileSync = writeFileSync): Promise<Row> {
  const start = Date.now();
  const log = join(LOGS, `${String(idx).padStart(2, "0")}-${step.name.replace(/[^A-Za-z0-9]+/g, "-").slice(0, 40)}.log`);
  const cwd = join(ROOT, step.workingDirectory ?? ".");
  const leaf: Leaf = {
    id: `${NATIVE}/step/${idx}`,
    cwd,
    log,
    split: pure,
    read: { cwd: step.workingDirectory },
    expect: pure ? (reading) => everyInvocationRecapped(log, reading) : undefined,
  };
  const script = join(TMP, `step-${idx}.sh`);
  try {
    if (step.shell !== undefined && step.shell !== "bash") throw new Error(`step "${step.name}": shell "${step.shell}" is not replayed, only bash is`);
    // GitHub gives Bash a file, so profile startup and -c parsing cannot diverge locally.
    write(script, `${expandExpressions(step.run!, { runnerTemp: TMP }).replace(/\r\n/g, "\n")}\n`);
    // Unset shell runs as `bash -e` on a Linux runner; only an explicit `shell: bash` adds pipefail.
    const flags = step.shell === undefined ? ["-e"] : ["--noprofile", "--norc", "-eo", "pipefail"];
    const ran = await runLeaf([bash(), ...flags, script], leaf, stepTimeoutMs(step));
    absorbGithubPath();
    return { label: step.name, ok: ran.ok, sec: (Date.now() - start) / 1000, note: despiteExit(ran), logs: ran.logs };
  } finally {
    if (existsSync(script)) unlinkSync(script);
  }
}

function weightsCache(): string {
  const r = Bun.spawnSync(["git", "-C", ROOT, "rev-parse", "--git-path", "ci-replay-weights.json"]);
  return resolve(ROOT, r.stdout.toString().trim());
}

async function integrationSplit(step: WorkflowStep, idx: number): Promise<Row> {
  const start = Date.now();
  const parent = `${NATIVE}/step/${idx}`;
  json?.record.start(parent);
  const part = await import(pathToFileURL(join(ROOT, "scripts", "pure-module-partition.ts")).href);
  const files: string[] = part.exemptedFiles(part.listTestFiles(), part.EXEMPTIONS);
  if (files.length === 0) throw new Error("the integration partition is empty");

  let cached: Record<string, number> = {};
  try {
    cached = JSON.parse(readFileSync(weightsCache(), "utf8")) as Record<string, number>;
  } catch (e) {
    console.error(`[ci-replay] no weight cache, balancing by file size (${(e as Error).message.slice(0, 60)})`);
  }
  const useCache = files.every((f) => typeof cached[f] === "number");
  const weight = (f: string) => (useCache ? cached[f]! : lstatSync(join(ROOT, "tests", f)).size);
  const bins = balanceBins(files, weight, SPLIT);

  const env = currentEnv();
  const bunBin = Bun.which("bun", { PATH: env[Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH"] }) ?? "bun";
  const timeoutMs = stepTimeoutMs(step);
  bins.forEach((_, i) => json?.record.add(`${parent}/bin/${i}`, `bin ${i}`, parent));
  const runs = await Promise.all(
    bins.map((b, i) => {
      const argv = part.integrationArgv(b) as string[];
      const leaf: Leaf = {
        id: `${parent}/bin/${i}`,
        cwd: ROOT,
        log: join(LOGS, `${String(idx).padStart(2, "0")}-integration-bin${i}.log`),
        split: true,
        read: { files: argv.filter((a) => a.endsWith(".test.ts")) },
        expect: (reading) => reading.filesRan >= b.length,
      };
      return runLeaf([bunBin, ...argv.slice(1)], leaf, timeoutMs);
    }),
  );

  let tests = 0;
  let filesRan = 0;
  const durations = new Map<string, number>();
  for (const r of runs) {
    const text = r.logs.map((l) => readFileSync(l, "utf8")).join("\n");
    const summary = recap(text);
    if (summary) {
      tests += summary.tests;
      filesRan += summary.files;
    }
    for (const [f, ms] of parseFileDurations(text)) durations.set(f, ms);
  }
  const complete = tests > 0 && filesRan >= files.length;
  if (files.every((f) => durations.has(f))) writeFileSync(weightsCache(), JSON.stringify(Object.fromEntries(files.map((f) => [f, durations.get(f)!]))));
  const reasons = [...new Set(runs.map(despiteExit).filter(Boolean))];
  const note = [`${bins.length} bun processes, ${tests} tests across ${filesRan}/${files.length} files, weights from ${useCache ? "cache" : "file size"}${complete ? "" : ", RECAP INCOMPLETE"}`, ...reasons].join(", ");
  const ok = complete && runs.every((r) => r.ok);
  if (!complete) json?.record.incomplete();
  json?.record.finish(parent, ok ? "pass" : "fail");
  return { label: `${step.name} (split)`, ok, sec: (Date.now() - start) / 1000, note, logs: runs.flatMap((r) => r.logs) };
}

function trackedState(): TrackedState | Error {
  const diff = Bun.spawnSync(["git", "-C", ROOT, "diff", "HEAD", "--binary"]);
  const names = Bun.spawnSync(["git", "-C", ROOT, "diff", "HEAD", "--name-only"]);
  for (const r of [diff, names]) {
    if (r.exitCode !== 0) return new Error(`git diff HEAD exited ${r.exitCode}: ${r.stderr.toString().trim().slice(0, 200)}`);
  }
  return { hash: new Bun.CryptoHasher("sha256").update(diff.stdout).digest("hex"), names: names.stdout.toString().split("\n").filter(Boolean) };
}

// Every node of the plan exists before anything runs: what never starts reads as skipped.
function registerNative(record: ReplayRecord, steps: readonly WorkflowStep[], planned: readonly PlannedStep[], pureIdx: number): void {
  record.add(NATIVE, "build (native)");
  record.start(NATIVE);
  record.add(`${NATIVE}/toolchain`, "toolchain", NATIVE);
  const indices = new Set(planned.flatMap((p) => (p.withPure ? [pureIdx, p.index] : [p.index])));
  for (const i of [...indices].sort((a, b) => a - b)) record.add(`${NATIVE}/step/${i}`, steps[i]!.name, NATIVE);
  record.add(`${NATIVE}/tracked-files`, "tracked files", NATIVE);
}

async function nativeJob(): Promise<Row[]> {
  const steps = parseWorkflowSteps(readFileSync(WORKFLOW, "utf8"));
  const kinds = steps.map((s) => classifyStep(s, { allSteps: ALL_STEPS }));
  const pureIdx = kinds.indexOf("pure");
  const planned = planSteps(kinds, CI_ORDER);
  if (json) registerNative(json.record, steps, planned, pureIdx);
  json?.record.start(`${NATIVE}/toolchain`);
  const rows: Row[] = [await ensurePinnedBun()];
  json?.record.finish(`${NATIVE}/toolchain`, "pass");
  const before = trackedState();
  for (const p of planned) {
    const step = steps[p.index]!;
    let produced: Row[];
    if (p.kind === "integration") {
      produced = await Promise.all([p.withPure ? plainStep(steps[pureIdx]!, pureIdx, true) : undefined, integrationSplit(step, p.index)].filter((q): q is Promise<Row> => q !== undefined));
    } else produced = [await plainStep(step, p.index, p.kind === "pure")];
    rows.push(...produced);
    // A red setup step stops the job as on a runner: the steps after it would measure nothing.
    if (p.kind === "plain" && !produced[0]!.ok) break;
  }
  json?.record.start(`${NATIVE}/tracked-files`);
  const after = trackedState();
  const unreadable = before instanceof Error ? before : after instanceof Error ? after : undefined;
  let clean = false;
  if (unreadable) {
    rows.push({ label: "tracked files", ok: false, sec: 0, note: `could not compare: ${unreadable.message}`, logs: [] });
    json?.record.incomplete();
  } else {
    const drift = describeDrift(before as TrackedState, after as TrackedState);
    if (drift) rows.push({ label: "tracked files", ok: false, sec: 0, note: `a step, or another session, changed tracked files: ${drift}`, logs: [] });
    clean = !drift;
  }
  json?.record.finish(`${NATIVE}/tracked-files`, clean ? "pass" : "fail");
  json?.record.finish(NATIVE, "pass");
  return rows;
}

// The external calls of dockerJob go through `deps`, so a test sees the argv of
// `docker run` without git, tar or a docker daemon.
export interface DockerDeps {
  spawnSync: typeof Bun.spawnSync;
  run: (argv: string[], cwd: string, log: string) => Promise<number>;
}

export async function dockerJob(opts: { tmp: string; split: number; json?: { record: ReplayRecord; logDir: string; keep: string[] } }, deps: DockerDeps = { spawnSync: Bun.spawnSync, run }): Promise<{ ok: boolean; lines: string[] }> {
  const record = opts.json?.record;
  record?.add(DOCKER, "build (docker)");
  record?.start(DOCKER);
  record?.add(`${DOCKER}/prepare`, "prepare", DOCKER);
  record?.start(`${DOCKER}/prepare`);
  const notPrepared = (line: string): { ok: boolean; lines: string[] } => {
    record?.finish(`${DOCKER}/prepare`, "fail");
    record?.finish(DOCKER, "fail");
    record?.incomplete();
    return { ok: false, lines: [line] };
  };

  const pinned = readFileSync(join(ROOT, ".bun-version"), "utf8").trim();
  const dir = join(opts.tmp, "docker");
  const logDir = opts.json?.logDir ?? join(opts.tmp, "logs");
  mkdirSync(dir, { recursive: true });
  // The container refuses an existing result file, and `cp -r` nests into an existing log folder.
  const outDir = opts.json ? mkdtempSync(join(dir, "out-")) : join(dir, "out");
  mkdirSync(outDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  opts.json?.keep.push(resolve(outDir, "logs"));
  const listed = deps.spawnSync(["git", "-C", ROOT, "ls-files", "-z", "--cached", "--others", "--exclude-standard"]).stdout.toString().split("\0");
  const files = listed.filter((f) => f && existsSync(join(ROOT, f)) && !lstatSync(join(ROOT, f)).isDirectory());
  const listFile = join(dir, "files.list");
  writeFileSync(listFile, nulList(files));
  const archive = openSync(join(dir, "tree.tar"), "w");
  const tar = deps.spawnSync(treeArchiveArgv(listFile), { cwd: ROOT, stdout: archive, stderr: "pipe" });
  closeSync(archive);
  if (tar.exitCode !== 0) return notPrepared(`tar of the working tree exited ${tar.exitCode}: ${tar.stderr.toString().trim().slice(0, 300)}`);
  // The container's bash rejects CRLF, which a Windows checkout may hold.
  writeFileSync(join(dir, "in-container.sh"), readFileSync(join(ROOT, "scripts", "ci-replay", "in-container.sh"), "utf8").replace(/\r\n/g, "\n"));
  const image = `kory-ci-replay:${pinned}`;
  const buildLog = join(logDir, "docker-build.log");
  record?.start(`${DOCKER}/prepare`, [buildLog]);
  // Not spawnSync: a signal has to reach its handler while the image builds.
  const built = await deps.run(["docker", "build", "-q", "--build-arg", `BUN_VERSION=${pinned}`, "-t", image, join(ROOT, "scripts", "ci-replay")], ROOT, buildLog);
  if (built !== 0) return notPrepared(`docker build failed, see ${buildLog}`);
  record?.finish(`${DOCKER}/prepare`, "pass");
  dockerName = `kory-ci-replay-${process.pid}`;
  const user = !IS_WIN && process.getuid ? ["--user", `${process.getuid()}:${process.getgid!()}`] : [];
  const log = join(logDir, "docker-run.log");
  record?.add(`${DOCKER}/run`, "run", DOCKER);
  record?.start(`${DOCKER}/run`, [log]);
  const argv = dockerRunArgs({ name: dockerName, image, replayDir: dir, outDir, user, split: Math.max(1, Math.floor(opts.split / 2)) });
  const code = await deps.run(opts.json ? [...argv, "/out/result.json"] : argv, ROOT, log);
  dockerName = "";
  if (record) foldChild(record, code, outDir);
  record?.finish(DOCKER, code === 0 ? "pass" : "fail");
  const text = readFileSync(log, "utf8");
  const at = text.indexOf("== ci-replay verdict ==");
  const lines = (at >= 0 ? text.slice(at) : text.split("\n").slice(-30).join("\n")).split("\n");
  // The container names its own log folder; the one worth reading is on the host.
  if (at >= 0) lines[0] = `${lines[0]!.replace(/ \(logs: [^)]*\)$/, "")} ${logsNote(join(outDir, "logs"))}`;
  return { ok: code === 0, lines };
}

function foldChild(record: ReplayRecord, code: number, outDir: string): void {
  const path = join(outDir, "result.json");
  const child = existsSync(path) ? parseResult(readFileSync(path, "utf8")) : null;
  if (!child) {
    console.error(`[ci-replay] the container left no readable and coherent result at ${path}`);
    record.finish(`${DOCKER}/run`, "fail");
    record.incomplete();
    return;
  }
  const rebased = rebaseChild(child, (l) => (l.startsWith(CONTAINER_LOGS) && !l.split("/").includes("..") ? resolve(outDir, "logs", l.slice(CONTAINER_LOGS.length)) : null));
  record.adopt(DOCKER, rebased.steps, rebased.failures);
  const agrees = (code === 0) === (child.verdict === "pass");
  if (!agrees) console.error(`[ci-replay] the container exited ${code} with a ${child.verdict} result`);
  record.finish(`${DOCKER}/run`, code === 0 && agrees ? "pass" : "fail");
  if (!agrees || !rebased.complete) record.incomplete();
}

function logsNote(logsDir: string): string {
  return `(logs: ${logsDir}${ownedTmp && !flag("--keep") && !json ? ", removed at exit; --keep or CI_REPLAY_TMP keeps them" : ""})`;
}

function report(title: string, rows: Row[]): boolean {
  console.log(`== ci-replay verdict == ${title} ${logsNote(LOGS)}`);
  for (const r of rows) {
    const lost = r.logs.filter((l) => !existsSync(l));
    if (lost.length === 0) continue;
    r.ok = false;
    r.note = [r.note, `LOG LOST: ${lost.join(", ")}`].filter(Boolean).join(", ");
  }
  for (const r of rows) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.label} ${r.sec.toFixed(0)}s${r.note ? ` (${r.note})` : ""}`);
  const failed = new Set<string>();
  for (const r of rows) for (const l of r.logs) if (existsSync(l)) for (const t of failedTests(readFileSync(l, "utf8"))) failed.add(t);
  if (failed.size > 0) {
    console.log(`failing tests (${failed.size}):`);
    for (const t of [...failed].slice(0, 60)) console.log(`  ${t.slice(0, 220)}`);
    if (failed.size > 60) console.log(`  ... ${failed.size - 60} more in ${LOGS}`);
  }
  return rows.every((r) => r.ok);
}

export interface PublishFs {
  writeFileSync: typeof writeFileSync;
  linkSync: typeof linkSync;
  unlinkSync: typeof unlinkSync;
  existsSync: typeof existsSync;
}

// A hard link is atomic and fails on an existing name. No other way in: where the
// file system refuses it, nothing is published.
export function publishResult(dest: string, doc: CiReplayResultV1, fs: PublishFs = { writeFileSync, linkSync, unlinkSync, existsSync }): void {
  const temp = join(dirname(dest), `.${basename(dest)}.${process.pid}-${Date.now().toString(36)}.tmp`);
  try {
    fs.writeFileSync(temp, `${JSON.stringify(doc, null, 2)}\n`, { flag: "wx" });
    try {
      fs.linkSync(temp, dest);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${dest} appeared during the run and is left as it is`);
      throw new Error(`${dest} not published, the hard link was refused: ${(e as Error).message}`);
    }
  } finally {
    try {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    } catch (e) {
      console.error(`[ci-replay] could not remove ${temp}: ${(e as Error).message}`);
    }
  }
}

// True when a pass document is at its destination: the exit code must not contradict it.
function publishDocument(j: JsonRun): boolean {
  try {
    const doc = j.record.document(existsSync);
    publishResult(j.dest, doc);
    return doc.verdict === "pass";
  } catch (e) {
    console.error(`[ci-replay] could not write ${j.dest}: ${(e as Error).message}`);
    return false;
  }
}

function pruneExcept(dir: string, keep: readonly string[]): void {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (keep.includes(path)) continue;
    if (keep.some((k) => k.startsWith(path + sep))) pruneExcept(path, keep);
    else {
      try {
        rmSync(path, { recursive: true, force: true });
      } catch (e) {
        console.error(`[ci-replay] could not remove ${path}: ${(e as Error).message}`);
      }
    }
  }
}

// A caller's CI_REPLAY_TMP is never touched.
function cleanup(): void {
  if (!ownedTmp || flag("--keep")) return;
  if (json) return pruneExcept(ownedTmp, json.keep);
  try {
    rmSync(ownedTmp, { recursive: true, force: true });
  } catch (e) {
    // A child that outlived its kill still holds files: the verdict is printed all the same.
    console.error(`[ci-replay] could not remove ${ownedTmp}: ${(e as Error).message}`);
  }
}

// Without --json an interrupted run leaves its temp folder, logs included, as it is.
function captureInterrupted(): void {
  if (!json) return;
  for (const leaf of [...openLeaves.values()]) settle(leaf, "interrupted");
  json.record.interrupt();
  publishDocument(json);
  cleanup();
}

async function main(): Promise<void> {
  setup(process.argv.slice(2));
  const onSignal = oneShot(
    () => {
      stopping = true;
      return finaliseInterruption(killAll, captureInterrupted);
    },
    (code) => process.exit(code),
  );
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, onSignal);
  let ok = true;
  const t0 = Date.now();
  // Each job settles on its own: one that throws is recorded at once and the other runs to its end.
  const settled = <T>(branch: string, name: string, job: Promise<T>): Promise<T | undefined> =>
    job.catch((e) => {
      console.error(`[ci-replay] ${(e as Error).message}`);
      json?.record.crash(branch, name);
      ok = false;
      return undefined;
    });
  try {
    const [native, docker] = await Promise.all([
      WANT_NATIVE ? settled(NATIVE, "build (native)", nativeJob()) : Promise.resolve(undefined),
      WANT_DOCKER ? settled(DOCKER, "build (docker)", dockerJob({ tmp: TMP, split: SPLIT, json: json && { record: json.record, logDir: LOGS, keep: json.keep } })) : Promise.resolve(undefined),
    ]);
    if (stopping) await never();
    if (native) ok = report(process.platform, native) && ok;
    if (docker) {
      console.log("== linux container ==");
      for (const l of docker.lines) console.log(l);
      ok = docker.ok && ok;
    }
    console.log(`total ${((Date.now() - t0) / 1000).toFixed(0)}s: ${ok ? "PASS" : "FAIL"}`);
  } catch (e) {
    console.error(`[ci-replay] ${(e as Error).message}`);
    json?.record.incomplete();
    ok = false;
  } finally {
    await killAll();
  }
  // A signal taken during any await above leaves the finaliser as the only publisher, and it exits.
  if (stopping) await never();
  cleanup();
  if (json && !publishDocument(json) && ok) {
    console.error("[ci-replay] the result file is not a pass: exit code 1");
    ok = false;
  }
  process.exitCode = ok ? 0 : 1;
}

if (import.meta.main) await main();
