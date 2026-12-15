import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { boundedCommand, dockerJob, finaliseInterruption, oneShot, publishResult, stopChildren, type Child, type PublishFs } from "../scripts/ci-replay.ts";
import { parseResult, readBunLog, rebaseChild, ReplayRecord, type CiReplayResultV1, type ReplayStep, type ReplayStepStatus } from "../scripts/ci-replay/result.ts";
import { reachedWithin } from "./_bounded-await.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "ci-replay");
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), "utf8");
const work = mkdtempSync(join(tmpdir(), "ci replay json-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const lines = (...l: string[]): string => `${l.join("\n")}\n`;
const summary = (fail: number, files = 1): string[] => [` ${fail} fail`, `Ran ${fail} tests across ${files} files. [1.00ms]`];
const always = (): boolean => true;
const names = (text: string): string[] => readBunLog(text).failures.map((f) => f.name);

describe("reading one bun log", () => {
  test("a real reporter log gives each failure its file, its full name and its own error lines", () => {
    const reading = readBunLog(fixture("bun-1.4.5-reporter.stderr.txt"), { files: ["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts"] });
    const record = new ReplayRecord();
    record.add("native/build", "build (native)");
    record.start("native/build");
    record.add("native/build/step/1", "Bun tests (integration)", "native/build");
    record.finish("native/build/step/1", "fail", reading.failures);
    record.finish("native/build", "pass");
    if (!reading.complete) record.incomplete();
    expect(record.document(always)).toEqual(JSON.parse(fixture("bun-1.4.5-reporter.expected.json")));
  });

  test("63 failures and a 230 character name are all kept, whole", () => {
    const long = "n".repeat(230);
    const log = lines("::group::tests/a.test.ts:", ...Array.from({ length: 63 }, (_, i) => `(fail) case ${i} [1.00ms]`), `(fail) ${long} [1.00ms]`, ...summary(64));
    const reading = readBunLog(log);
    expect([reading.failures.length, reading.failures[63]?.name, reading.complete]).toEqual([64, long, true]);
  });

  test("a log cut before its recap, or under the line being written, is incomplete", () => {
    const whole = lines("::group::tests/a.test.ts:", "(fail) one [1.00ms]");
    expect(readBunLog(whole).complete).toBe(false);
    const killed = readBunLog(`${whole}(fail) half a na`, { cutShort: true });
    expect([killed.failures.map((f) => f.name), killed.complete]).toEqual([["one"], false]);
  });

  test("a file is given only by a header of this log that names a file of this process", () => {
    const log = lines(
      "(fail) before any header [1ms]",
      "::group::tests\\a.test.ts:",
      "(fail) under a header [1ms]",
      "::endgroup::",
      "(fail) after the group closed [1ms]",
      "::group::tests/zzz.test.ts:",
      "(fail) header of no file given [1ms]",
      "::group::../tests/a.test.ts:",
      "(fail) header outside the repository [1ms]",
      "::group::tests/b.test.ts:",
      "(fail) under the next header [1ms]",
      ...summary(6, 2),
    );
    expect(readBunLog(log, { files: ["tests/a.test.ts", "tests/b.test.ts"] }).failures.map((f) => f.file)).toEqual([null, "tests/a.test.ts", null, null, null, "tests/b.test.ts"]);
    expect(readBunLog(log).failures[4]?.file).toBeNull();
    expect(readBunLog(lines("(fail) first line of another log [1ms]", ...summary(1))).failures[0]?.file).toBeNull();
    const twoRuns = lines("::group::tests/a.test.ts:", "(fail) x [1ms]", ...summary(1), "(fail) first of the next invocation [1ms]", ...summary(1));
    expect(readBunLog(twoRuns).failures.map((f) => f.file)).toEqual(["tests/a.test.ts", null]);
  });

  test("a header is rebased from the folder of the step", () => {
    expect(readBunLog(lines("::group::tests\\a.test.ts:", "(fail) x [1ms]", ...summary(1)), { cwd: "desktop" }).failures[0]?.file).toBe("desktop/tests/a.test.ts");
  });

  test("the end-of-run list adds no failure, except one with no primary line, and without a file", () => {
    const log = lines("::group::tests/a.test.ts:", "(fail) same [1ms]", "::endgroup::", "::group::tests/b.test.ts:", "(fail) same [1ms]", "::endgroup::", "3 tests failed:", "(fail) same [1ms]", "(fail) same [1ms]", "(fail) only listed [1ms]", ...summary(3, 2));
    const reading = readBunLog(log);
    expect(reading.failures.map((f) => [f.name, f.file])).toEqual([
      ["same", "tests/a.test.ts"],
      ["same", "tests/b.test.ts"],
      ["only listed", null],
    ]);
    expect(reading.complete).toBe(false);
  });

  test("a result line printed by a test breaks the count, so the log is incomplete", () => {
    expect(readBunLog(lines("(fail) real [1ms]", "(fail) printed by a test [1ms]", ...summary(1))).complete).toBe(false);
    expect(readBunLog(lines("(fail) real [1ms]", " 1 error", ...summary(2))).complete).toBe(true);
  });

  test("error lines are the first five of the only error of that block", () => {
    const [seven, neighbour, two] = readBunLog(lines("error: boom", "l2", "", "l3", "l4", "l5", "l6", "      at x", "(fail) seven [1ms]", "(fail) neighbour [1ms]", "error: one", "TypeError: two", "(fail) two [1ms]", ...summary(3))).failures;
    expect(seven?.error_lines).toEqual(["error: boom", "l2", "l3", "l4", "l5"]);
    expect(neighbour?.error_lines).toEqual([]);
    expect(two?.error_lines).toEqual([]);
  });

  test("a name whose end cannot be found is its first line, and the log is incomplete", () => {
    const reading = readBunLog(lines("(fail) starts here", "and never ends", "(pass) next [1ms]", ...summary(1)));
    expect([reading.failures[0]?.name, reading.complete]).toEqual(["starts here", false]);
    expect(names(lines("(fail) fast test", "(pass) next", ...summary(1)))).toEqual(["fast test"]);
  });
});

function twoSteps(first: "pass" | "fail", second: "pass" | "fail"): CiReplayResultV1 {
  const record = new ReplayRecord();
  record.add("native/build", "build (native)");
  record.start("native/build");
  for (const [i, status] of [first, second].entries()) {
    record.add(`native/build/step/${i}`, "s", "native/build");
    record.finish(`native/build/step/${i}`, status);
  }
  record.finish("native/build", "pass");
  return record.document(always);
}

describe("the step tree", () => {
  test("one red step among green ones makes the run red, wherever it sits, with no invented test", () => {
    expect(twoSteps("pass", "pass").verdict).toBe("pass");
    for (const doc of [twoSteps("fail", "pass"), twoSteps("pass", "fail"), twoSteps("fail", "fail")]) {
      expect([doc.verdict, doc.steps[0]?.status, doc.complete, doc.failures]).toEqual(["fail", "fail", true, []]);
    }
  });

  test("nothing recorded after an interruption changes the document", () => {
    const record = new ReplayRecord();
    record.add("native/build", "build (native)");
    record.start("native/build");
    record.add("native/build/step/0", "s", "native/build");
    record.add("native/build/step/1", "t", "native/build");
    record.start("native/build/step/0");
    record.interrupt();
    record.finish("native/build/step/0", "pass", [{ file: null, name: "late", error_lines: [] }]);
    record.finish("native/build", "pass");
    const doc = record.document(always);
    expect([doc.verdict, doc.complete, doc.failures]).toEqual(["interrupted", false, []]);
    expect([doc.steps[0]?.status, doc.steps[0]?.substeps.map((s) => s.status)]).toEqual(["interrupted", ["interrupted", "skipped"]]);
  });

  test("a job that throws between two steps gets a step of its own", () => {
    const record = new ReplayRecord();
    record.add("native/build", "build (native)");
    record.start("native/build");
    record.crash("native/build", "build (native)");
    const doc = record.document(always);
    expect([doc.verdict, doc.complete, doc.steps[0]?.substeps.map((s) => `${s.id} ${s.status}`)]).toEqual(["fail", false, ["native/build/orchestrator fail"]]);
  });

  test("a log that is gone is not announced and the document is incomplete", () => {
    const record = new ReplayRecord();
    record.add("native/build", "build (native)");
    record.start("native/build", ["/kept", "/lost"]);
    record.finish("native/build", "pass");
    const doc = record.document((p) => p === "/kept");
    expect([doc.steps[0]?.logs, doc.complete, doc.verdict]).toEqual([["/kept"], false, "fail"]);
  });
});

// What a container run by --json would leave in its /out folder.
const CHILD: CiReplayResultV1 = {
  schema_version: 1,
  verdict: "fail",
  complete: true,
  steps: [
    {
      id: "native/build",
      name: "build (native)",
      status: "fail",
      logs: [],
      substeps: [{ id: "native/build/step/2", name: "Bun tests (integration)", status: "fail", logs: ["/work/tmp/logs/run-x/bin0.log"], substeps: [] }],
    },
  ],
  failures: [{ step: "native/build/step/2", file: "tests/a.test.ts", name: "same", error_lines: [] }],
};

async function fakeDocker(name: string, code: number, child: CiReplayResultV1 | null, opts: { copyLogs: boolean } = { copyLogs: true }) {
  const record = new ReplayRecord();
  record.add("native/build", "build (native)");
  record.start("native/build");
  record.add("native/build/step/2", "Bun tests (integration)", "native/build");
  record.finish("native/build/step/2", "fail", [{ file: "tests/a.test.ts", name: "same", error_lines: [] }]);
  record.finish("native/build", "pass");
  const logDir = join(work, name, "logs");
  const keep: string[] = [];
  let runArgv: string[] = [];
  const spawnSync = (() => ({ exitCode: 0, stdout: Buffer.from(""), stderr: Buffer.from("") })) as unknown as typeof Bun.spawnSync;
  await dockerJob(
    { tmp: join(work, name), split: 6, json: { record, logDir, keep } },
    {
      spawnSync,
      run: async (argv, _cwd, log) => {
        writeFileSync(log, "output\n");
        if (argv[1] !== "run") return 0;
        runArgv = argv;
        const out = argv.find((a) => a.endsWith(":/out"))!.slice(0, -":/out".length);
        if (child) writeFileSync(join(out, "result.json"), JSON.stringify(child));
        if (opts.copyLogs) {
          mkdirSync(join(out, "logs", "run-x"), { recursive: true });
          writeFileSync(join(out, "logs", "run-x", "bin0.log"), "x");
        }
        return code;
      },
    },
  );
  const doc = record.document(existsSync);
  return { doc, docker: doc.steps[1]!, keep, runArgv };
}

const statuses = (step: ReplayStep): [string, string][] => step.substeps.map((s) => [s.id, s.status]);

describe("the container's result", () => {
  test("is folded under docker/build with host log paths, without merging the native twin", async () => {
    const { doc, docker, keep, runArgv } = await fakeDocker("docker ok", 1, CHILD);
    expect(statuses(docker)).toEqual([
      ["docker/build/prepare", "pass"],
      ["docker/build/run", "fail"],
      ["docker/build/step/2", "fail"],
    ]);
    expect(doc.failures.map((f) => [f.step, f.name])).toEqual([
      ["native/build/step/2", "same"],
      ["docker/build/step/2", "same"],
    ]);
    const log = docker.substeps[2]!.logs[0]!;
    expect([existsSync(log), log.startsWith(keep[0]!), doc.complete]).toEqual([true, true, true]);
    expect(runArgv.at(-1)).toBe("/out/result.json");
  });

  test("a log that was not copied out of the container makes the document incomplete", async () => {
    const { doc, docker } = await fakeDocker("docker no copy", 1, CHILD, { copyLogs: false });
    expect([doc.complete, docker.substeps[2]?.logs]).toEqual([false, []]);
  });

  test("no child result: the run is red, incomplete, and nothing is attributed from its text", async () => {
    const { doc, docker } = await fakeDocker("docker no json", 0, null);
    expect([doc.verdict, doc.complete, docker.status]).toEqual(["fail", false, "fail"]);
    expect(doc.failures).toHaveLength(1);
    expect(statuses(docker)).toEqual([
      ["docker/build/prepare", "pass"],
      ["docker/build/run", "fail"],
    ]);
  });

  test("an exit code that contradicts the child result is never a pass", async () => {
    const green: CiReplayResultV1 = { schema_version: 1, verdict: "pass", complete: true, steps: [{ id: "native/build", name: "n", status: "pass", logs: [], substeps: [] }], failures: [] };
    const { doc, docker } = await fakeDocker("docker disagrees", 1, green);
    expect([doc.complete, docker.status, docker.substeps.at(-1)?.status]).toEqual([false, "fail", "fail"]);
  });

  test("a result of another version or shape is refused", () => {
    expect(parseResult(JSON.stringify(CHILD))).not.toBeNull();
    for (const bad of ["{", "{}", JSON.stringify({ ...CHILD, schema_version: 2 }), JSON.stringify({ ...CHILD, steps: [{ ...CHILD.steps[0], status: "flaky" }] })]) expect(parseResult(bad)).toBeNull();
  });

  const step = (id: string, status: ReplayStepStatus, substeps: ReplayStep[] = []): ReplayStep => ({ id, name: id, status, logs: [], substeps });
  const BIN = "native/build/step/2/bin/0";
  const child = (change: (doc: CiReplayResultV1, root: ReplayStep, parent: ReplayStep) => void): string => {
    const parent = step("native/build/step/2", "fail", [step(BIN, "fail")]);
    const root = step("native/build", "fail", [step("native/build/toolchain", "pass"), parent]);
    const doc: CiReplayResultV1 = { schema_version: 1, verdict: "fail", complete: true, steps: [root], failures: [{ step: BIN, file: "tests/a.test.ts", name: "x", error_lines: [] }] };
    change(doc, root, parent);
    return JSON.stringify(doc);
  };

  // A red step beside the altered one keeps the root legitimately red.
  const beside = (root: ReplayStep): number => root.substeps.push(step("native/build/step/3", "fail"));

  test("a child document with one incoherence is refused whole", () => {
    expect(parseResult(child(() => {}))).not.toBeNull();
    expect(parseResult(child((_d, root) => beside(root)))).not.toBeNull();
    const incoherent: [string, Parameters<typeof child>[0]][] = [
      ["duplicate ids", (_d, _r, parent) => parent.substeps.push(step(BIN, "fail"))],
      ["an id a host node owns", (_d, root) => root.substeps.push(step("native/build/run", "pass"))],
      ["a child under another parent", (_d, _r, parent) => parent.substeps.push(step("native/build/step/3/bin/0", "fail"))],
      ["another root", (doc, root) => ((root.id = "docker/build"), (root.substeps = []), (doc.failures = []))],
      ["two roots", (doc) => doc.steps.push(step("native/build", "pass"))],
      ["a phantom failure step", (doc) => (doc.failures[0]!.step = "native/build/step/9")],
      ["a failure on a parent", (doc) => (doc.failures[0]!.step = "native/build/step/2")],
      ["a failure on a step that never ran", (_d, _r, parent) => (parent.substeps[0]!.status = "skipped")],
      ["a file above the repository", (doc) => (doc.failures[0]!.file = "../outside")],
      ["an absolute file", (doc) => (doc.failures[0]!.file = "/etc/passwd")],
      ["a drive file", (doc) => (doc.failures[0]!.file = "C:/x.test.ts")],
      ["a backslash file", (doc) => (doc.failures[0]!.file = "tests\\a.test.ts")],
      ["a pass over a red step", (doc) => (doc.verdict = "pass")],
      ["a fail over nothing", (doc, root, parent) => (root.status = parent.status = parent.substeps[0]!.status = "pass") && doc],
      ["an interruption called complete", (doc) => (doc.verdict = "interrupted")],
      ["an interrupted step in a finished run", (_d, _r, parent) => (parent.substeps[0]!.status = "interrupted")],
      ["a green parent over a red child", (_d, root, parent) => (beside(root), (parent.status = "pass"))],
      ["a failure on a green step", (doc) => (doc.failures[0]!.step = "native/build/toolchain")],
      ["a pass carrying a failure", (doc, root, parent) => ((doc.verdict = "pass"), (root.status = parent.status = parent.substeps[0]!.status = "pass"))],
      ["an interrupted root in a finished run", (_d, root) => (root.status = "interrupted")],
      ["a step never run above one that ran", (doc, root, parent) => (beside(root), (parent.status = "skipped"), (parent.substeps[0]!.status = "pass"), (doc.failures = []))],
      ["a complete red parent over green steps only", (doc, _r, parent) => ((parent.substeps[0]!.status = "pass"), (doc.failures = []))],
    ];
    for (const [what, change] of incoherent) expect([what, parseResult(child(change))]).toEqual([what, null]);
    // The one legitimate red parent over green steps: its own check failed, so the run is incomplete.
    expect(parseResult(child((doc, _r, parent) => ((parent.substeps[0]!.status = "pass"), (doc.failures = []), (doc.complete = false))))).not.toBeNull();
  });

  test("an incoherent child gives the host no attribution and leaves the branch incomplete", async () => {
    const twice: CiReplayResultV1 = { ...CHILD, failures: [{ step: "native/build/step/9", file: "tests/a.test.ts", name: "phantom", error_lines: [] }] };
    const { doc, docker } = await fakeDocker("docker incoherent", 1, twice);
    expect([doc.complete, doc.failures.map((f) => f.name), statuses(docker)]).toEqual([
      false,
      ["same"],
      [
        ["docker/build/prepare", "pass"],
        ["docker/build/run", "fail"],
      ],
    ]);
  });

  test("a log path outside the container's log folder is dropped and counted as lost", () => {
    const rebased = rebaseChild(CHILD, () => null);
    expect([rebased.complete, rebased.steps[0]?.logs]).toEqual([false, []]);
  });
});

describe("publication", () => {
  const doc = twoSteps("pass", "pass");
  const real: PublishFs = { writeFileSync, linkSync, unlinkSync, existsSync };
  const dir = (name: string): string => {
    mkdirSync(join(work, name), { recursive: true });
    return join(work, name);
  };

  test("a write cut half way leaves no document and no temporary file", () => {
    const d = dir("cut write");
    const cut = ((path: string, data: string) => {
      writeFileSync(path, data.slice(0, 10));
      throw new Error("disk full");
    }) as unknown as typeof writeFileSync;
    expect(() => publishResult(join(d, "r.json"), doc, { ...real, writeFileSync: cut })).toThrow(/disk full/);
    expect(readdirSync(d)).toEqual([]);
  });

  test("a destination that appeared during the run is left as it is", () => {
    const d = dir("taken");
    writeFileSync(join(d, "r.json"), "older verdict");
    expect(() => publishResult(join(d, "r.json"), doc)).toThrow(/appeared during the run/);
    expect([readFileSync(join(d, "r.json"), "utf8"), readdirSync(d)]).toEqual(["older verdict", ["r.json"]]);
  });

  const refusedLink = (before: (dest: string) => void): typeof linkSync =>
    ((_from: string, dest: string) => {
      before(dest);
      throw Object.assign(new Error("not supported"), { code: "ENOSYS" });
    }) as unknown as typeof linkSync;

  test("a refused hard link publishes nothing, and never over a destination", () => {
    const empty = dir("no links");
    expect(() => publishResult(join(empty, "r.json"), doc, { ...real, linkSync: refusedLink(() => {}) })).toThrow(/hard link was refused/);
    expect(readdirSync(empty)).toEqual([]);
    const raced = dir("no links raced");
    const linkSync = refusedLink((dest) => writeFileSync(dest, "older verdict"));
    expect(() => publishResult(join(raced, "r.json"), doc, { ...real, linkSync })).toThrow(/hard link was refused/);
    expect([readFileSync(join(raced, "r.json"), "utf8"), readdirSync(raced)]).toEqual(["older verdict", ["r.json"]]);
  });
});

describe("an interruption", () => {
  const hung = (): typeof Bun.spawn & { killed: number } => {
    const spawn = (() => ({ exited: new Promise<number>(() => {}), kill: () => (spawn.killed += 1) })) as unknown as typeof Bun.spawn & { killed: number };
    spawn.killed = 0;
    return spawn;
  };

  test("captures after a slow child has exited, although its kill command never returns", async () => {
    let exited = false;
    const slow: Child = { pid: 1, exited: Bun.sleep(150).then(() => ((exited = true), 1)) };
    const spawn = hung();
    const seen: boolean[] = [];
    const stop = () => stopChildren([slow], () => boundedCommand(["taskkill"], 20, spawn), 10_000);
    await reachedWithin(finaliseInterruption(stop, () => seen.push(exited)), "capture", 3000);
    expect([seen, spawn.killed]).toEqual([[true], 1]);
  });

  test("gives up on a child that never exits", async () => {
    const stuck: Child = { pid: 1, exited: new Promise<number>(() => {}) };
    await reachedWithin(stopChildren([stuck], async () => {}, 50), "the deadline", 3000);
  });

  test("is finalised once, and a second signal does not wait", async () => {
    const codes: number[] = [];
    let started = 0;
    const signal = oneShot(() => ((started += 1), new Promise<void>(() => {})), (code) => codes.push(code));
    signal();
    expect([started, codes]).toEqual([1, []]);
    signal();
    expect([started, codes]).toEqual([1, [130]]);
    const done: number[] = [];
    oneShot(async () => {}, (code) => done.push(code))();
    await Bun.sleep(0);
    expect(done).toEqual([130]);
  });
});

// The real script, its real signal handlers and real bun test processes, on a
// repository holding a reduced workflow.
describe("a replay with --json", () => {
  const repo = join(work, "fix repo");
  const caller = join(work, "caller dir");
  const temp = join(work, "temp dir");

  const plain = (name: string): string => `      - name: ${name}\n        run: bun --version\n`;
  const PURE = "      - name: Bun tests (pure modules)\n        run: bun scripts/partition-pure-tests.ts\n";
  const integration = (extra = ""): string => `      - name: Bun tests (integration)\n${extra}        run: bun scripts/partition-integration-tests.ts\n`;
  const failing = (suite: string, got: number, want: number): string => `import { describe, expect, test } from "bun:test";\ndescribe("${suite}", () => {\n  test("parses config", () => { expect(${got}).toBe(${want}); });\n});\n`;
  const GREEN = `import { test } from "bun:test";\ntest("ok", () => {});\n`;
  // Bins are balanced by size: the padded file is bin 0.
  const padded = (body: string): string => `${body}// ${"x".repeat(600)}\n`;
  const HANGS = `import { expect, test } from "bun:test";\ntest("early failure", () => { expect(1).toBe(2); });\ntest("hangs", async () => { await Bun.write(process.env.FIX_TRIGGER!, "1"); await Bun.sleep(60_000); }, 60_000);\n`;

  beforeAll(() => {
    for (const d of [join(repo, "scripts", "ci-replay"), join(repo, ".github", "workflows"), join(repo, "pure"), join(repo, "tests"), caller, temp]) mkdirSync(d, { recursive: true });
    const scripts = join(import.meta.dir, "..", "scripts");
    for (const f of ["ci-replay.ts", "ci-replay/steps.ts", "ci-replay/result.ts", "ci-replay/in-container.sh"]) copyFileSync(join(scripts, f), join(repo, "scripts", f));
    writeFileSync(join(repo, ".bun-version"), Bun.version);
    writeFileSync(
      join(repo, "scripts", "pure-module-partition.ts"),
      lines(
        `import { readdirSync } from "node:fs";`,
        `import { join } from "node:path";`,
        `export const EXEMPTIONS = {};`,
        `export const listTestFiles = () => readdirSync(join(import.meta.dir, "..", "tests")).sort();`,
        `export const exemptedFiles = (f: string[]) => f;`,
        `export const integrationArgv = (f: string[]) => ["bun", "test", ...f.slice(process.env.FIX_DROP ? 1 : 0).map((x) => "tests/" + x)];`,
      ),
    );
    writeFileSync(
      join(repo, "scripts", "partition-pure-tests.ts"),
      lines(
        `const r = Bun.spawnSync([process.execPath, "test", "./pure/p.test.ts"], { stdout: "inherit", stderr: "inherit" });`,
        `console.log("[partition-pure-tests] " + (process.env.FIX_PURE_COUNT ?? 1) + " invocation(s), 1ms total");`,
        `process.exitCode = Number(process.env.FIX_PURE_EXIT ?? r.exitCode);`,
      ),
    );
    writeFileSync(join(repo, "pure", "p.test.ts"), GREEN);
    writeFileSync(
      join(repo, "wipe.ts"),
      lines(`import { readdirSync, rmSync } from "node:fs";`, `const logs = process.env.RUNNER_TEMP + "/logs";`, `for (const f of readdirSync(logs, { recursive: true }) as string[]) if (f.endsWith("Prepare.log")) rmSync(logs + "/" + f);`),
    );
    writeFileSync(join(repo, "masked.test.ts"), failing("masked", 1, 2));
    // A child that never reports its exit and cannot be killed, and the stop deadlines shortened.
    writeFileSync(
      join(work, "stuck.ts"),
      lines(
        `const spawn = Bun.spawn;`,
        `const timer = globalThis.setTimeout;`,
        `globalThis.setTimeout = ((fn: () => void, ms: number) => timer(fn, ms >= 5000 ? 200 : ms)) as typeof setTimeout;`,
        // Its second kill comes from the last stop: FIX_SIGNAL interrupts the replay there.
        `let kills = 0;`,
        `const killed = () => { if (++kills === 2 && process.env.FIX_SIGNAL) setImmediate(() => process.emit("SIGINT")); };`,
        `const kill = process.kill.bind(process);`,
        `process.kill = ((pid: number, signal?: string) => { if (pid === -999_999_999) killed(); return kill(pid, signal); }) as typeof process.kill;`,
        `Bun.spawn = ((argv: string[], options: never) => {`,
        `  if (argv[0] === "taskkill" && argv.includes("999999999")) killed();`,
        `  if (!argv.some((a) => a.includes("stuck.test.ts"))) return spawn(argv, options);`,
        `  const handle = setInterval(() => {}, 1000);`,
        `  return { pid: 999_999_999, exited: new Promise(() => {}), unref: () => clearInterval(handle), kill: () => {} };`,
        `}) as unknown as typeof Bun.spawn;`,
      ),
    );
    // A docker that builds, prints a container's text, then never returns until it is killed.
    writeFileSync(
      join(work, "docker.ts"),
      lines(
        `import { writeSync } from "node:fs";`,
        `const spawn = Bun.spawn;`,
        `let end: (code: number) => void = () => {};`,
        `const child = (exited: Promise<number>) => ({ pid: 999_999_998, exited, kill: () => {}, unref: () => {} });`,
        `Bun.spawn = ((argv: string[], options: { stdout: number }) => {`,
        `  if (argv[0] !== "docker") return spawn(argv, options as never);`,
        `  if (argv[1] === "kill") end(137);`,
        `  if (argv[1] !== "run") return child(Promise.resolve(0));`,
        `  writeSync(options.stdout, "== ci-replay verdict == linux\\n(fail) from the container text [1.00ms]\\n");`,
        `  const exited = new Promise<number>((done) => (end = done));`,
        `  setImmediate(() => process.emit("SIGINT"));`,
        `  return child(exited);`,
        `}) as unknown as typeof Bun.spawn;`,
      ),
    );
    writeFileSync(join(repo, "take.ts"), `if (process.env.FIX_DEST) await Bun.write(process.env.FIX_DEST, "older verdict");\n`);
    writeFileSync(join(work, "interrupt.ts"), lines(
      `import { existsSync, readdirSync, readFileSync } from "node:fs";`,
      `import { join } from "node:path";`,
      `import { tmpdir } from "node:os";`,
      `const poll = setInterval(() => {`,
      `  if (!existsSync(process.env.FIX_TRIGGER!)) return;`,
      `  const logs = join(process.env.CI_REPLAY_TMP ?? join(tmpdir(), readdirSync(tmpdir()).find((n) => n.startsWith("ci-replay-"))!), "logs");`,
      `  const done = (run: string, name: string) => existsSync(join(logs, run, name)) && readFileSync(join(logs, run, name), "utf8").includes("Ran ");`,
      `  const run = readdirSync(logs).find((d) => d.startsWith("run-"))!;`,
      `  if (!done(run, "00-Bun-tests-pure-modules-.stderr.log") || !done(run, "01-integration-bin0.stderr.log")) return;`,
      `  clearInterval(poll);`,
      // The recap is on disk a moment before the process has exited.
      `  setTimeout(() => process.emit("SIGINT"), 750);`,
      `}, 20);`,
      `poll.unref();`,
    ));
    const git = (...a: string[]) => {
      const r = Bun.spawnSync(["git", "-C", repo, "-c", "core.hooksPath=", "-c", "user.name=f", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false", ...a]);
      if (r.exitCode !== 0) throw new Error(`git ${a[0]}: ${r.stderr.toString()}`);
    };
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "fixture");
  });

  function plan(steps: string[], tests: Record<string, string>): void {
    writeFileSync(join(repo, ".github", "workflows", "desktop-build.yml"), `name: x\njobs:\n  build:\n    steps:\n${steps.join("")}`);
    rmSync(join(repo, "tests"), { recursive: true, force: true });
    mkdirSync(join(repo, "tests"));
    for (const [f, body] of Object.entries(tests)) writeFileSync(join(repo, "tests", f), body);
    rmSync(join(repo, ".git", "ci-replay-weights.json"), { force: true });
  }

  function start(argv: string[], env: Record<string, string> = {}, preload?: string, cwd = caller) {
    const base: Record<string, string | undefined> = { ...process.env };
    delete base.CI_REPLAY_TMP;
    const pathKey = Object.keys(base).find((k) => k.toLowerCase() === "path") ?? "PATH";
    base[pathKey] = `${dirname(process.execPath)}${delimiter}${base[pathKey]}`;
    Object.assign(base, { TEMP: temp, TMP: temp, TMPDIR: temp }, env);
    return Bun.spawn([process.execPath, ...(preload ? ["--preload", preload] : []), join(repo, "scripts", "ci-replay.ts"), ...argv], { cwd, env: base, stdout: "pipe", stderr: "pipe" });
  }

  async function finished(proc: ReturnType<typeof start>) {
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, out, err };
  }
  const replay = (argv: string[], env: Record<string, string> = {}, preload?: string, cwd?: string) => finished(start(argv, env, preload, cwd));
  // Every document the script writes must pass the check the host applies to its container's.
  const read = (name: string): CiReplayResultV1 => {
    const doc = parseResult(readFileSync(join(caller, name), "utf8"));
    if (!doc) throw new Error(`${name} is not a coherent document`);
    return doc;
  };
  const flat = (steps: ReplayStep[]): ReplayStep[] => steps.flatMap((s) => [s, ...flat(s.substeps)]);
  const tree = (doc: CiReplayResultV1): string[] => flat(doc.steps).map((s) => `${s.id} ${s.status}`);
  const logsOf = (doc: CiReplayResultV1): string[] => flat(doc.steps).flatMap((s) => s.logs);
  const named = (doc: CiReplayResultV1) => doc.failures.map((f) => [f.step, f.file, f.name]);
  const withBasenames = (steps: ReplayStep[]): ReplayStep[] => steps.map((s) => ({ ...s, logs: s.logs.map((l) => basename(l)), substeps: withBasenames(s.substeps) }));
  const verdictLines = (out: string): string[] => out.split(/\r?\n/).filter((l) => /^(PASS|FAIL|failing|  )/.test(l)).map((l) => l.replace(/ \d+s\b/, ""));

  const twoRedBins = (): void =>
    plan([plain("Prepare"), PURE, integration(), plain("Prepare")], {
      "a.test.ts": padded(`${failing("configuration", 1, 2)}import { test as t } from "bun:test";\nt("noisy", () => { console.log("(fail) printed [1.00ms]"); console.log("::group::tests/b.test.ts:"); });\n`),
      "b.test.ts": failing("configuration", 3, 4),
      "c.test.ts": GREEN,
    });

  test("each red bin owns its failure, the logs outlive the run and the rest of the temp folder does not", async () => {
    twoRedBins();
    const run = await replay(["--split", "3", "--json", "two bins.json"]);
    const doc = read("two bins.json");
    expect([run.code, doc.verdict, doc.complete]).toEqual([1, "fail", true]);
    expect(tree(doc)).toEqual([
      "native/build fail",
      "native/build/toolchain pass",
      "native/build/step/0 pass",
      "native/build/step/1 pass",
      "native/build/step/2 fail",
      "native/build/step/2/bin/0 fail",
      "native/build/step/2/bin/1 fail",
      "native/build/step/2/bin/2 pass",
      "native/build/step/3 pass",
      "native/build/tracked-files pass",
    ]);
    expect(named(doc)).toEqual([
      ["native/build/step/2/bin/0", "tests/a.test.ts", "configuration > parses config"],
      ["native/build/step/2/bin/1", "tests/b.test.ts", "configuration > parses config"],
    ]);
    expect(doc.failures[1]?.error_lines).toEqual(["error: expect(received).toBe(expected)", "Expected: 4", "Received: 3"]);
    const logs = logsOf(doc);
    expect(logs.filter((l) => !existsSync(l))).toEqual([]);
    const owned = dirname(dirname(dirname(logs[0]!)));
    expect([dirname(owned), readdirSync(owned)]).toEqual([temp, ["logs"]]);

    rmSync(join(repo, ".git", "ci-replay-weights.json"), { force: true });
    const without = await replay(["--split", "3"]);
    expect([without.code, verdictLines(without.out)]).toEqual([run.code, verdictLines(run.out)]);
    expect(readdirSync(temp).filter((n) => n.startsWith("ci-replay-"))).toEqual([basename(owned)]);
  }, 30_000);

  test("a reused CI_REPLAY_TMP keeps everything, and a later run reads only its own logs", async () => {
    const own = join(work, "own tmp");
    mkdirSync(own);
    writeFileSync(join(own, "keep.txt"), "caller");
    plan([integration()], { "a.test.ts": failing("s", 1, 2) });
    await replay(["--json", "first.json"], { CI_REPLAY_TMP: own });
    const first = logsOf(read("first.json")).map((l) => [l, readFileSync(l, "utf8")] as const);
    plan([integration()], { "a.test.ts": GREEN });
    const run = await replay(["--json", "second.json"], { CI_REPLAY_TMP: own });
    const doc = read("second.json");
    expect([run.code, doc.verdict, doc.complete, doc.failures]).toEqual([0, "pass", true, []]);
    expect(first.map(([l]) => readFileSync(l, "utf8"))).toEqual(first.map(([, text]) => text));
    expect([existsSync(join(own, "keep.txt")), existsSync(join(own, "github_path"))]).toEqual([true, true]);
  }, 30_000);

  test("a bin without recap and a step that exits red after a green recap are red whatever the other says", async () => {
    plan([PURE, integration()], { "a.test.ts": "process.exit(0);\n" });
    const run = await replay(["--json", "no recap.json"], { FIX_PURE_EXIT: "3" });
    const doc = read("no recap.json");
    expect([run.code, doc.verdict, doc.complete]).toEqual([1, "fail", false]);
    expect(tree(doc).filter((l) => l.includes("/step/"))).toEqual(["native/build/step/0 fail", "native/build/step/1 fail", "native/build/step/1/bin/0 fail"]);
    expect(run.out).toContain("RECAP INCOMPLETE");
  }, 30_000);

  test("an incomplete collection turns the same line red with and without --json, and exits 1", async () => {
    const noisy = `import { test } from "bun:test";\ntest("prints a result line on stderr", () => { console.error("(fail) printed"); });\n`;
    const cases: [string, string[], Record<string, string>, Record<string, string>, string][] = [
      ["noisy bin", [integration()], { "a.test.ts": noisy }, {}, "native/build/step/0/bin/0 fail"],
      ["short pure", [PURE, integration()], { "a.test.ts": GREEN }, { FIX_PURE_COUNT: "2" }, "native/build/step/0 fail"],
      ["lost log", [plain("Prepare"), "      - name: Wipe\n        run: bun wipe.ts\n"], {}, {}, "native/build/step/0 pass"],
    ];
    for (const [name, steps, tests, env, leaf] of cases) {
      plan(steps, tests);
      const json = await replay(["--json", `${name}.json`], env);
      rmSync(join(repo, ".git", "ci-replay-weights.json"), { force: true });
      const text = await replay([], env);
      expect([name, json.code, text.code]).toEqual([name, 1, 1]);
      expect([name, read(`${name}.json`).complete]).toEqual([name, false]);
      expect(tree(read(`${name}.json`))).toContain(leaf);
      // The lost log is named by its path, which carries the run folder under --json.
      const rows = (out: string): string[] => verdictLines(out).map((l) => l.replace(/LOG LOST: .*\)/, "LOG LOST)"));
      expect(rows(text.out)).toEqual(rows(json.out));
    }
  }, 30_000);

  test("a bin that ran fewer files than it was given is red, although its own recap is whole", async () => {
    plan([integration()], { "a.test.ts": padded(GREEN), "b.test.ts": GREEN });
    const run = await replay(["--split", "1", "--json", "short bin.json"], { FIX_DROP: "1" });
    expect([run.code, read("short bin.json").complete]).toEqual([1, false]);
    expect(tree(read("short bin.json"))).toContain("native/build/step/0/bin/0 fail");
  }, 30_000);

  test("a step timeout ends the replay although the child never exits", async () => {
    plan([integration("        timeout-minutes: 0.05\n")], { "a.test.ts": padded(GREEN), "stuck.test.ts": GREEN });
    const proc = start(["--split", "2", "--json", "stuck.json"], {}, join(work, "stuck.ts"));
    try {
      const run = await reachedWithin(finished(proc), "the replay's exit", 20_000);
      const doc = read("stuck.json");
      expect([run.code, doc.verdict, doc.complete]).toEqual([1, "fail", false]);
      expect(tree(doc).filter((l) => l.includes("/bin/"))).toEqual(["native/build/step/0/bin/0 pass", "native/build/step/0/bin/1 timeout"]);
      expect(run.err).toContain("after its timeout");
      // The last stop still holds it.
      expect(run.err).toContain("children still running after");
    } finally {
      proc.kill();
    }
  }, 30_000);

  test("a signal taken during the last stop publishes the interrupted document, never the finished one", async () => {
    plan([integration("        timeout-minutes: 0.05\n")], { "a.test.ts": padded(GREEN), "stuck.test.ts": GREEN });
    const own = join(work, "late temp");
    mkdirSync(own);
    const env = { FIX_SIGNAL: "1", TEMP: own, TMP: own, TMPDIR: own };
    const json = start(["--split", "2", "--json", "late.json"], env, join(work, "stuck.ts"));
    let text: ReturnType<typeof start> | undefined;
    try {
      const run = await reachedWithin(finished(json), "the exit under --json", 20_000);
      const doc = read("late.json");
      expect([run.code, doc.verdict, doc.complete]).toEqual([130, "interrupted", false]);
      expect(tree(doc)).toContain("native/build/step/0/bin/1 timeout");
      expect(run.err).not.toContain("appeared during the run");
      const [first] = readdirSync(own);
      rmSync(join(own, first!), { recursive: true, force: true });
      // Without --json an interrupted run keeps its temp folder.
      text = start(["--split", "2"], env, join(work, "stuck.ts"));
      expect((await reachedWithin(finished(text), "the exit in text mode", 20_000)).code).toBe(130);
      expect(readdirSync(join(own, readdirSync(own)[0]!))).toContain("no-hooks");
    } finally {
      json.kill();
      text?.kill();
    }
  }, 30_000);

  test("a host interrupted during docker run publishes that run as interrupted, with host logs only", async () => {
    plan([plain("Prepare")], {});
    const run = await replay(["--docker", "--no-native", "--json", "docker cut.json"], {}, join(work, "docker.ts"));
    const doc = JSON.parse(readFileSync(join(caller, "docker cut.json"), "utf8")) as CiReplayResultV1;
    expect([run.code, doc.verdict, doc.complete, doc.failures]).toEqual([130, "interrupted", false, []]);
    expect(tree(doc)).toEqual(["docker/build interrupted", "docker/build/prepare pass", "docker/build/run interrupted"]);
    const logs = logsOf(doc);
    expect([logs.map((l) => basename(l)), logs.filter((l) => !existsSync(l))]).toEqual([["docker-build.log", "docker-run.log"], []]);
    // The text names a failing test: it was there to be read, and was not.
    expect(readFileSync(logs[1]!, "utf8")).toContain("(fail) from the container text");
  }, 30_000);

  test("a step that exits 0 over a failing test is red in both modes, and never passes", async () => {
    plan(["      - name: Masked\n        run: bun test ./masked.test.ts || true\n"], {});
    const json = await replay(["--json", "masked.json"]);
    const text = await replay([]);
    const doc = read("masked.json");
    expect([json.code, text.code, doc.verdict, doc.complete]).toEqual([1, 1, "fail", true]);
    expect(named(doc)).toEqual([["native/build/step/0", "masked.test.ts", "masked > parses config"]]);
    expect(verdictLines(text.out)).toContain("FAIL Masked (FAILING TESTS DESPITE EXIT 0)");
  }, 30_000);

  test("a destination written during the run is kept, and the run exits 1", async () => {
    plan(["      - name: Take\n        run: bun take.ts\n"], {});
    const dest = join(caller, "taken.json");
    const run = await replay(["--json", "taken.json"], { FIX_DEST: dest });
    expect([run.code, readFileSync(dest, "utf8")]).toEqual([1, "older verdict"]);
    expect(run.err).toContain("appeared during the run");
  }, 30_000);

  const snapshot = (root: string): string[] => (readdirSync(root, { recursive: true }) as string[]).sort().map((f) => `${f}:${statSync(join(root, f)).isFile() ? readFileSync(join(root, f), "utf8") : "dir"}`);

  test("an empty CI_REPLAY_TMP is an unset one: the caller's folder stays byte identical", async () => {
    const precious = join(work, "precious dir");
    mkdirSync(join(precious, "sub"), { recursive: true });
    writeFileSync(join(precious, "keep.txt"), "mine");
    writeFileSync(join(precious, "sub", "deep.txt"), "also mine");
    const before = snapshot(precious);
    plan([plain("Prepare")], {});
    const json = await replay(["--json", join(work, "empty tmp.json")], { CI_REPLAY_TMP: "" }, undefined, precious);
    const text = await replay([], { CI_REPLAY_TMP: "" }, undefined, precious);
    expect([json.code, text.code, snapshot(precious)]).toEqual([0, 0, before]);
  }, 30_000);

  test("the container is given an LF script, whatever the checkout holds", async () => {
    const copy = (await import(pathToFileURL(join(repo, "scripts", "ci-replay.ts")).href)) as { dockerJob: typeof dockerJob };
    writeFileSync(join(repo, "scripts", "ci-replay", "in-container.sh"), "set -euo pipefail\r\necho done\r\n");
    const spawnSync = (() => ({ exitCode: 0, stdout: Buffer.from(""), stderr: Buffer.from("") })) as unknown as typeof Bun.spawnSync;
    const tmp = join(work, "crlf job");
    await copy.dockerJob({ tmp, split: 2 }, { spawnSync, run: async (_argv, _cwd, log) => (writeFileSync(log, ""), 0) });
    expect(readFileSync(join(tmp, "docker", "in-container.sh"), "utf8")).toBe("set -euo pipefail\necho done\n");
  });

  const interrupted = (doc: CiReplayResultV1): void => {
    expect([doc.verdict, doc.complete]).toEqual(["interrupted", false]);
    expect(tree(doc).filter((l) => l.includes("/step/"))).toEqual([
      "native/build/step/0 pass",
      "native/build/step/1 interrupted",
      "native/build/step/1/bin/0 fail",
      "native/build/step/1/bin/1 interrupted",
      "native/build/step/2 skipped",
    ]);
    expect(named(doc)).toEqual([
      ["native/build/step/1/bin/0", "tests/a.test.ts", "s > parses config"],
      ["native/build/step/1/bin/1", "tests/b.test.ts", "early failure"],
    ]);
    expect(logsOf(doc).filter((l) => !existsSync(l))).toEqual([]);
  };
  const hangingPlan = (timeout = ""): void => plan([PURE, integration(timeout), plain("Package")], { "a.test.ts": padded(failing("s", 1, 2)), "b.test.ts": HANGS });

  test("SIGINT during the second bin publishes what finished and what did not, keeps only the logs of its own temp folder and exits 130", async () => {
    hangingPlan();
    const own = join(work, "sig temp");
    mkdirSync(own);
    const run = await replay(["--split", "2", "--json", "sigint.json"], { TEMP: own, TMP: own, TMPDIR: own, FIX_TRIGGER: join(work, "trigger 1") }, join(work, "interrupt.ts"));
    expect(run.code).toBe(130);
    const doc = read("sigint.json");
    interrupted(doc);
    expect(readdirSync(dirname(dirname(dirname(logsOf(doc)[0]!))))).toEqual(["logs"]);
  }, 30_000);

  test.skipIf(process.platform === "win32")("an operating system SIGINT does the same (POSIX only: Windows kills without running handlers)", async () => {
    hangingPlan();
    const own = join(work, "signal tmp");
    const trigger = join(work, "trigger 2");
    const proc = start(["--split", "2", "--json", "signal.json"], { CI_REPLAY_TMP: own, FIX_TRIGGER: trigger });
    const recapped = (): boolean => {
      const logs = join(own, "logs");
      const run = existsSync(logs) ? readdirSync(logs).find((d) => d.startsWith("run-")) : undefined;
      return run !== undefined && ["00-Bun-tests-pure-modules-.stderr.log", "01-integration-bin0.stderr.log"].every((f) => existsSync(join(logs, run, f)) && readFileSync(join(logs, run, f), "utf8").includes("Ran "));
    };
    while (proc.exitCode === null && !(existsSync(trigger) && recapped())) await Bun.sleep(20);
    await Bun.sleep(750);
    proc.kill("SIGINT");
    expect((await finished(proc)).code).toBe(130);
    interrupted(read("signal.json"));
  }, 30_000);

  test("a step timeout keeps the complete failures of the bin it killed and invents none", async () => {
    hangingPlan("        timeout-minutes: 0.04\n");
    const run = await replay(["--split", "2", "--json", "timeout.json"], { FIX_TRIGGER: join(work, "trigger 3") });
    const doc = read("timeout.json");
    expect([run.code, doc.verdict, doc.complete]).toEqual([1, "fail", false]);
    expect(tree(doc)).toContain("native/build/step/1/bin/1 timeout");
    expect(doc.failures.map((f) => f.name)).toEqual(["s > parses config", "early failure"]);
  }, 30_000);

  test("a job that throws is published as an incomplete failure", async () => {
    plan([plain("Prepare"), integration(), plain("Package")], {});
    const run = await replay(["--json", "throws.json"]);
    const doc = read("throws.json");
    expect([run.code, doc.verdict, doc.complete]).toEqual([1, "fail", false]);
    expect(tree(doc).filter((l) => l.includes("/step/"))).toEqual(["native/build/step/0 pass", "native/build/step/1 fail", "native/build/step/2 skipped"]);
    expect(run.err).toContain("integration partition is empty");
    // A workflow the replay refuses throws before any step is registered.
    plan([`${plain("Prepare")}        if: always()\n`], {});
    const refused = await replay(["--json", "unmodelled.json"]);
    const empty = read("unmodelled.json");
    expect([refused.code, empty.verdict, empty.complete]).toEqual([1, "fail", false]);
    expect(tree(empty)).toEqual(["native/build fail", "native/build/orchestrator fail"]);
  }, 30_000);

  test("red in a group and green alone gives the same file and name, and no causal class", async () => {
    const participant = (own: string, other: string): string =>
      `import { expect, test } from "bun:test";\ntest("expects a clean global", () => { expect((globalThis as Record<string, unknown>).${other}).toBeUndefined(); (globalThis as Record<string, unknown>).${own} = 1; });\n`;
    const grouped = {
      "p1.test.ts": participant("p1Leak", "p2Leak"),
      "p2.test.ts": participant("p2Leak", "p1Leak"),
    };
    plan([integration()], grouped);
    const groupedRun = await replay(["--split", "1", "--json", "grouped.json"]);
    const groupedDoc = read("grouped.json");
    expect(groupedRun.code).toBe(1);
    const observed = [...readFileSync(logsOf(groupedDoc)[0]!, "utf8").matchAll(/^::group::tests[\\/](p\d)/gm)].map((m) => m[1]);
    expect(new Set(observed)).toEqual(new Set(["p1", "p2"]));
    const victim = `${observed.at(-1)}.test.ts` as keyof typeof grouped;
    const groupedExpected = JSON.parse(fixture("order-grouped.expected.json")) as CiReplayResultV1;
    groupedExpected.failures[0]!.file = `tests/${victim}`;
    expect({ ...groupedDoc, steps: withBasenames(groupedDoc.steps) }).toEqual(groupedExpected);

    plan([integration()], { [victim]: grouped[victim] });
    const isolatedRun = await replay(["--split", "1", "--json", "isolated.json"]);
    const isolatedDoc = read("isolated.json");
    expect(isolatedRun.code).toBe(0);
    expect({ ...isolatedDoc, steps: withBasenames(isolatedDoc.steps) }).toEqual(JSON.parse(fixture("order-isolated.expected.json")));
  }, 30_000);

  test("a missing, repeated, unusable or existing destination exits 2 before any step", async () => {
    plan([plain("Prepare")], {});
    writeFileSync(join(caller, "old.json"), "older verdict");
    const before = readdirSync(temp);
    const refused = [["--json"], ["--json", "x.json", "--json", "y.json"], ["--json", "-"], ["--json", "--keep"], ["--json", join("no such folder", "x.json")], ["--json", "old.json"]];
    for (const argv of refused) {
      const run = await replay(argv);
      expect([argv, run.code, run.out]).toEqual([argv, 2, ""]);
    }
    expect([readFileSync(join(caller, "old.json"), "utf8"), readdirSync(temp)]).toEqual(["older verdict", before]);
  }, 30_000);
});
