import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acceptsProtection,
  classifyEntryName,
  createOrphanCollector,
  createStartSlotCollector,
  isObservation,
  observationFile,
  readObservation,
  removeObserverFiles,
  resolveConfigRoot,
  type DirReader,
  type ThalposObservationV1,
  type ValidatedConfigRoot,
} from "../desktop/src/main/thalpos-state";
import { fileIdentityMismatch, readBounded } from "../desktop/src/shared/ttsr-fs";
import { deskSessionFileName, startSlotToken } from "../desktop/src/main/desk-session";
import { writeCacheAtomic } from "../shared/peer-cache";

// Copied from the thalpos plugin's state-v1 fixtures.
const STATE_V1_FIXTURES = {
  "expected": { "observerId": "0f8fad5b-d9cb-469f-a165-70867728950e", "sessionId": "1d3048ff-a2c8-4628-b208-435330aefdc9" },
  "readerNowMs": 1797412800000,
  "documents": [
    { "name": "scheduled manual", "valid": true, "protects": true, "doc": { "v": 1, "observerId": "0f8fad5b-d9cb-469f-a165-70867728950e", "sessionId": "1d3048ff-a2c8-4628-b208-435330aefdc9", "observedAtMs": 1797412788103, "phase": "scheduled", "source": "manual", "untilMs": 1797423588103, "nextPingAtMs": 1797415788103 } },
    { "name": "in-flight autostart", "valid": true, "protects": true, "doc": { "v": 1, "observerId": "0f8fad5b-d9cb-469f-a165-70867728950e", "sessionId": "1d3048ff-a2c8-4628-b208-435330aefdc9", "observedAtMs": 1797412790000, "phase": "in-flight", "source": "autostart", "untilMs": 1797419990000, "nextPingAtMs": null } },
    { "name": "waiting never protects", "valid": true, "protects": false, "doc": { "v": 1, "observerId": "0f8fad5b-d9cb-469f-a165-70867728950e", "sessionId": "1d3048ff-a2c8-4628-b208-435330aefdc9", "observedAtMs": 1797412790000, "phase": "waiting", "source": "manual", "untilMs": 1797419990000, "nextPingAtMs": null } },
    { "name": "inactive is readable, never protects", "valid": true, "protects": false, "doc": { "v": 1, "observerId": "0f8fad5b-d9cb-469f-a165-70867728950e", "sessionId": "1d3048ff-a2c8-4628-b208-435330aefdc9", "observedAtMs": 1797412790000, "phase": "inactive", "source": null, "untilMs": null, "nextPingAtMs": null } },
    { "name": "lease over: 45000 ms old", "valid": true, "protects": false, "doc": { "v": 1, "observerId": "0f8fad5b-d9cb-469f-a165-70867728950e", "sessionId": "1d3048ff-a2c8-4628-b208-435330aefdc9", "observedAtMs": 1797412755000, "phase": "scheduled", "source": "manual", "untilMs": 1797423588103, "nextPingAtMs": 1797415788103 } },
    { "name": "from the future beyond 5000 ms", "valid": true, "protects": false, "doc": { "v": 1, "observerId": "0f8fad5b-d9cb-469f-a165-70867728950e", "sessionId": "1d3048ff-a2c8-4628-b208-435330aefdc9", "observedAtMs": 1797412805001, "phase": "scheduled", "source": "manual", "untilMs": 1797423588103, "nextPingAtMs": 1797415788103 } },
    { "name": "deadline passed for the reader", "valid": true, "protects": false, "doc": { "v": 1, "observerId": "0f8fad5b-d9cb-469f-a165-70867728950e", "sessionId": "1d3048ff-a2c8-4628-b208-435330aefdc9", "observedAtMs": 1797412790000, "phase": "in-flight", "source": "manual", "untilMs": 1797412800000, "nextPingAtMs": null } },
    { "name": "extra key", "valid": false, "protects": false, "doc": { "v": 1, "observerId": "0f8fad5b-d9cb-469f-a165-70867728950e", "sessionId": "1d3048ff-a2c8-4628-b208-435330aefdc9", "observedAtMs": 1797412788103, "phase": "scheduled", "source": "manual", "untilMs": 1797423588103, "nextPingAtMs": 1797415788103, "active": true } },
    { "name": "unknown version", "valid": false, "protects": false, "doc": { "v": 2, "observerId": "0f8fad5b-d9cb-469f-a165-70867728950e", "sessionId": "1d3048ff-a2c8-4628-b208-435330aefdc9", "observedAtMs": 1797412788103, "phase": "scheduled", "source": "manual", "untilMs": 1797423588103, "nextPingAtMs": 1797415788103 } },
    { "name": "another session id", "valid": false, "protects": false, "doc": { "v": 1, "observerId": "0f8fad5b-d9cb-469f-a165-70867728950e", "sessionId": "other-session", "observedAtMs": 1797412788103, "phase": "scheduled", "source": "manual", "untilMs": 1797423588103, "nextPingAtMs": 1797415788103 } },
    { "name": "fractional time", "valid": false, "protects": false, "doc": { "v": 1, "observerId": "0f8fad5b-d9cb-469f-a165-70867728950e", "sessionId": "1d3048ff-a2c8-4628-b208-435330aefdc9", "observedAtMs": 1797412788103.5, "phase": "scheduled", "source": "manual", "untilMs": 1797423588103, "nextPingAtMs": 1797415788103 } },
    { "name": "ping at the deadline", "valid": false, "protects": false, "doc": { "v": 1, "observerId": "0f8fad5b-d9cb-469f-a165-70867728950e", "sessionId": "1d3048ff-a2c8-4628-b208-435330aefdc9", "observedAtMs": 1797412788103, "phase": "scheduled", "source": "manual", "untilMs": 1797423588103, "nextPingAtMs": 1797423588103 } },
    { "name": "waiting with a ping time", "valid": false, "protects": false, "doc": { "v": 1, "observerId": "0f8fad5b-d9cb-469f-a165-70867728950e", "sessionId": "1d3048ff-a2c8-4628-b208-435330aefdc9", "observedAtMs": 1797412788103, "phase": "waiting", "source": "manual", "untilMs": 1797423588103, "nextPingAtMs": 1797415788103 } }
  ],
  "names": {
    "final": ["1d3048ff-a2c8-4628-b208-435330aefdc9.json"],
    "temp": ["1d3048ff-a2c8-4628-b208-435330aefdc9.json.tmp-7c9e6679-7425-40de-944b-e07fc1f90ae7"],
    "unknown": ["notes.txt", "1d3048ff-a2c8-4628-b208-435330aefdc9.json.bak", "1d3048ff-a2c8-4628-b208-435330aefdc9.json.tmp-x", "a.b.json", "UPPER.JSON"]
  }
} as const;

const { observerId: OBS, sessionId: SID } = STATE_V1_FIXTURES.expected;
const IDS = { observerId: OBS, sessionId: SID };
const OTHER = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const LAST = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const FINAL = `${SID}.json`;
const TEMP = `${SID}.json.tmp-${OTHER}`;
const NOW = STATE_V1_FIXTURES.readerNowMs;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OLD = DAY + 1_000;
const DOC = STATE_V1_FIXTURES.documents[0].doc;

let root = "" as ValidatedConfigRoot;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "thalpos-state-"))) as ValidatedConfigRoot;
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const stateDir = () => join(root, "thalpos", "state-v1");

function folder(observerId: string): string {
  const path = join(stateDir(), observerId);
  mkdirSync(path, { recursive: true });
  return path;
}

function age(path: string, ageMs: number): void {
  const seconds = (NOW - ageMs) / 1000;
  utimesSync(path, seconds, seconds);
}

function file(observerId: string, name: string, ageMs: number, text = "x"): string {
  const path = join(folder(observerId), name);
  writeFileSync(path, text);
  age(path, ageMs);
  return path;
}

const sid = (n: number) => `s${String(n).padStart(3, "0")}.json`;

/** Sorted, counted directory reads: the entries a pass consumed and the handles it holds. */
function countedDirs() {
  const io = {
    reads: 0,
    open: 0,
    maxOpen: 0,
    openDir: async (path: string): Promise<DirReader> => {
      const names = readdirSync(path).sort();
      let next = 0;
      io.open++;
      io.maxOpen = Math.max(io.maxOpen, io.open);
      return {
        read: async () => {
          if (next >= names.length) return null;
          io.reads++;
          return { name: names[next++]! };
        },
        close: async () => {
          io.open--;
        },
      };
    },
  };
  return io;
}

function collector(extra: Partial<Parameters<typeof createOrphanCollector>[0]> = {}) {
  const io = countedDirs();
  const reports: string[] = [];
  let now: number = NOW;
  const made = createOrphanCollector({
    root,
    now: () => now,
    report: (detail) => reports.push(detail),
    openDir: io.openDir,
    ...extra,
  });
  return { ...made, io, reports, advance: (ms: number) => (now += ms) };
}

test("the producer's state-v1 fixtures are read as the producer intends", () => {
  for (const { name, valid, protects, doc } of STATE_V1_FIXTURES.documents) {
    expect(isObservation(doc, IDS), name).toBe(valid);
    expect(acceptsProtection(doc as ThalposObservationV1, IDS, NOW), name).toBe(protects);
  }
  for (const [kind, names] of Object.entries(STATE_V1_FIXTURES.names)) {
    for (const name of names) expect(classifyEntryName(name).kind, name).toBe(kind as "final" | "temp" | "unknown");
  }
});

test("the lease holds up to 5000 ms ahead of the reader and less than 45000 ms behind", () => {
  const observed = (observedAtMs: number) =>
    acceptsProtection({ ...DOC, observedAtMs } as ThalposObservationV1, IDS, NOW);
  expect(observed(NOW + 5_000)).toBe(true);
  expect(observed(NOW - 44_999)).toBe(true);
  expect(observed(NOW - 45_000)).toBe(false);
  expect(observed(NOW + 5_001)).toBe(false);
});

test("the first non-empty configuration variable decides alone", () => {
  const win = (variables: Parameters<typeof resolveConfigRoot>[0]) => resolveConfigRoot(variables, "win32") as string | undefined;
  expect(win({ claudeConfigDir: "C:\\cfg", userProfile: "C:\\Users\\o" })).toBe("C:\\cfg");
  expect(win({ claudeConfigDir: "  ", userProfile: "C:\\Users\\o\\" })).toBe("C:\\Users\\o/.claude");
  expect(resolveConfigRoot({ home: "/home/o" }, "linux") as string | undefined).toBe("/home/o/.claude");
  expect(win({ claudeConfigDir: "relative", userProfile: "C:\\Users\\o" })).toBeUndefined();
  expect(win({})).toBeUndefined();
});

test("only a local path fully qualified for the host is a configuration folder", () => {
  const on = (platform: NodeJS.Platform, claudeConfigDir: string) =>
    resolveConfigRoot({ claudeConfigDir }, platform) as string | undefined;
  for (const path of ["C:\\cfg", "c:/cfg"]) {
    expect(on("win32", path), path).toBe(path);
    expect(on("linux", path), path).toBeUndefined();
    expect(on("darwin", path), path).toBeUndefined();
  }
  expect(on("linux", "/x")).toBe("/x");
  expect(on("darwin", "/x")).toBe("/x");
  expect(on("win32", "/x")).toBeUndefined();
  const never = ["relative", "C:drive-relative", "\\x", "\\\\server\\share", "//server/share", "\\\\?\\C:\\cfg", "\\\\.\\C:\\cfg", "/a/../b", "C:\\a\\..\\b"];
  for (const platform of ["win32", "linux"] as const) {
    for (const path of never) expect(on(platform, path), `${platform} ${path}`).toBeUndefined();
  }
});

test("the collector refuses an unusable configuration folder before touching the disk", async () => {
  let lookups = 0;
  const run = collector({
    root: "relative/config" as ValidatedConfigRoot,
    lstat: (target): BigIntStats => {
      lookups++;
      return lstatSync(target, { bigint: true });
    },
  });
  expect(run.reports.length).toBe(1);
  await run.pass();
  await run.stop();
  expect([lookups, run.io.reads, run.reports.length]).toEqual([0, 0, 1]);
});

test("a link or junction at the configuration folder or above it is never followed", async () => {
  const config = join(root, "real", "config");
  const observer = join(config, "thalpos", "state-v1", OBS);
  mkdirSync(observer, { recursive: true });
  const path = join(observer, FINAL);
  writeFileSync(path, JSON.stringify(DOC));
  age(path, OLD);
  symlinkSync(config, join(root, "config-link"), "junction");
  symlinkSync(join(root, "real"), join(root, "parent-link"), "junction");
  for (const linked of [join(root, "config-link"), join(root, "parent-link", "config")] as ValidatedConfigRoot[]) {
    expect(readObservation(linked, IDS).kind, linked).toBe("refused");
    const cleanup: string[] = [];
    removeObserverFiles(linked, OBS, (detail) => cleanup.push(detail));
    const run = collector({ root: linked });
    await run.pass();
    expect([existsSync(path), cleanup.length, run.reports.length, run.io.reads], linked).toEqual([true, 1, 1, 0]);
  }
});

test("a configuration folder swapped during a pass keeps its files, whatever stayed below it", async () => {
  const config = join(root, "config") as ValidatedConfigRoot;
  const observer = join(config, "thalpos", "state-v1", OBS);
  mkdirSync(observer, { recursive: true });
  const path = join(observer, FINAL);
  writeFileSync(path, "x");
  age(path, OLD);
  let swapped = false;
  const run = collector({
    root: config,
    lstat: (target): BigIntStats => {
      if (target === path && !swapped) {
        swapped = true;
        renameSync(config, join(root, "previous"));
        mkdirSync(config);
        renameSync(join(root, "previous", "thalpos"), join(config, "thalpos"));
      }
      return lstatSync(target, { bigint: true });
    },
  });
  await run.pass();
  expect([swapped, existsSync(path)]).toEqual([true, true]);
});

test("a configuration folder that resolves to a network share is left alone", async () => {
  const path = file(OBS, FINAL, OLD);
  const run = collector({ canonicalize: () => "\\\\server\\share\\config" });
  await run.pass();
  expect([existsSync(path), run.io.reads, run.reports.length]).toEqual([true, 0, 1]);
});

test("a document of the expected pair is read, and a missing folder or file is absent", () => {
  expect(readObservation(root, IDS)).toEqual({ kind: "absent" });
  folder(OBS);
  expect(readObservation(root, IDS)).toEqual({ kind: "absent" });
  file(OBS, FINAL, 0, JSON.stringify(DOC));
  expect(observationFile(root, IDS)).toBe(join(stateDir(), OBS, FINAL));
  expect(readObservation(root, IDS)).toEqual({ kind: "ok", doc: DOC as ThalposObservationV1 });
});

test("an oversized, truncated, foreign or non-file observation is refused", () => {
  const refused = () => readObservation(root, IDS).kind;
  const path = file(OBS, FINAL, 0, JSON.stringify(DOC).padEnd(4_097, " "));
  expect(refused()).toBe("refused");
  writeFileSync(path, JSON.stringify(DOC).slice(0, 40));
  expect(refused()).toBe("refused");
  writeFileSync(path, JSON.stringify({ ...DOC, sessionId: "other-session" }));
  expect(refused()).toBe("refused");
  rmSync(path);
  mkdirSync(path);
  expect(refused()).toBe("refused");
  expect(readObservation(root, { observerId: OBS, sessionId: "../escape" }).kind).toBe("refused");
});

test("a linked observer folder is never read through", () => {
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, FINAL), JSON.stringify(DOC));
  mkdirSync(stateDir(), { recursive: true });
  symlinkSync(outside, join(stateDir(), OBS), "junction");
  expect(readObservation(root, IDS).kind).toBe("refused");
});

test.skipIf(process.platform === "win32")("a linked observation file is refused (needs file symlinks, not win32)", () => {
  const outside = join(root, "outside.json");
  writeFileSync(outside, JSON.stringify(DOC));
  symlinkSync(outside, join(folder(OBS), FINAL), "file");
  expect(readObservation(root, IDS).kind).toBe("refused");
});

test("a file or a folder swapped while it is read reads as replaced, not as a refusal", () => {
  file(OBS, FINAL, 0, JSON.stringify(DOC));
  const swapped = fileIdentityMismatch({ dev: 0n, ino: 1n }, { dev: 0n, ino: 2n })!;
  expect(readObservation(root, IDS, () => ({ kind: "refused", reason: swapped }))).toEqual({ kind: "replaced" });
  const swapFolder: typeof readBounded = (path, options) => {
    const result = readBounded(path, options);
    renameSync(join(stateDir(), OBS), join(stateDir(), OTHER));
    folder(OBS);
    return result;
  };
  expect(readObservation(root, IDS, swapFolder)).toEqual({ kind: "replaced" });
});

test("exit cleanup removes the protocol files of its observer whatever their age, then the empty folder", () => {
  file(OBS, FINAL, 0);
  file(OBS, TEMP, 0);
  const other = file(OTHER, FINAL, OLD);
  removeObserverFiles(root, OBS, () => {});
  expect(existsSync(join(stateDir(), OBS))).toBe(false);
  expect(existsSync(other)).toBe(true);
  for (let n = 0; n < 70; n++) file(OBS, sid(n), 0);
  removeObserverFiles(root, OBS, () => {});
  expect(readdirSync(join(stateDir(), OBS)).length).toBe(6);
});

test("exit cleanup keeps what is not the protocol's and follows no link", () => {
  const foreign = file(OBS, "notes.txt", OLD);
  const nested = join(folder(OBS), FINAL);
  mkdirSync(nested);
  writeFileSync(join(nested, "kept"), "x");
  removeObserverFiles(root, OBS, () => {});
  expect(existsSync(foreign)).toBe(true);
  expect(existsSync(join(nested, "kept"))).toBe(true);
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, FINAL), "x");
  symlinkSync(outside, join(stateDir(), OTHER), "junction");
  removeObserverFiles(root, OTHER, () => {});
  const refusals: string[] = [];
  removeObserverFiles(root, "..", (detail) => refusals.push(detail));
  expect(refusals.length).toBe(1);
  expect(existsSync(join(outside, FINAL))).toBe(true);
});

test("old finals, temporaries and emptied folders are collected; the 24 h edge and unknown names stay", async () => {
  const final = file(OBS, FINAL, OLD);
  const temp = file(OBS, TEMP, OLD);
  const edge = file(OTHER, FINAL, DAY);
  const foreign = [file(OTHER, "notes.txt", OLD), file(OTHER, "a.b.json", OLD)];
  const future = file(OTHER, TEMP, -HOUR);
  age(folder(OBS), 0);
  const run = collector();
  await run.pass();
  expect([existsSync(final), existsSync(temp), existsSync(join(stateDir(), OBS))]).toEqual([false, false, false]);
  expect([edge, future, ...foreign].map((path) => existsSync(path))).toEqual([true, true, true, true]);
  // One report per kind: the two unknown names share one, the file dated ahead has its own.
  expect(run.reports.length).toBe(2);
});

test("the file's own modification time decides, never what the document says", async () => {
  const lying = file(OBS, FINAL, OLD, JSON.stringify({ ...DOC, observedAtMs: NOW + DAY }));
  const huge = file(OBS, TEMP, OLD, "{".padEnd(10_000, "x"));
  const fresh = file(OTHER, FINAL, HOUR, JSON.stringify({ ...DOC, observedAtMs: 1 }));
  await collector().pass();
  expect([existsSync(lying), existsSync(huge), existsSync(fresh)]).toEqual([false, false, true]);
});

test("an empty folder goes only once it is a day old, and nothing is removed recursively or through a link", async () => {
  const young = folder(OBS);
  age(young, HOUR);
  const old = folder(OTHER);
  age(old, OLD);
  const nested = join(folder(LAST), FINAL);
  mkdirSync(nested);
  writeFileSync(join(nested, "kept"), "x");
  age(nested, OLD);
  // Collecting this one makes the pass try to remove a folder that is not empty.
  const stale = file(LAST, TEMP, OLD);
  age(folder(LAST), OLD);
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, FINAL), "x");
  age(join(outside, FINAL), OLD);
  const link = "00000000-0000-4000-8000-000000000000";
  symlinkSync(outside, join(stateDir(), link), "junction");
  const run = collector();
  await run.pass();
  expect([existsSync(young), existsSync(old), existsSync(stale), existsSync(join(nested, "kept"))]).toEqual([true, false, false, true]);
  expect(existsSync(join(outside, FINAL))).toBe(true);
  expect(lstatSync(join(stateDir(), link)).isSymbolicLink()).toBe(true);
});

test("a tree larger than the entry budget is finished over several passes, rejected entries counted", async () => {
  for (let n = 0; n < 70; n++) file(OBS, sid(n), HOUR);
  const last = file(LAST, FINAL, OLD);
  const run = collector();
  await run.pass();
  expect(run.io.reads).toBe(64);
  expect(existsSync(last)).toBe(true);
  await run.pass();
  expect(existsSync(last)).toBe(false);
  expect(run.io.reads).toBe(73);
  expect(run.io.maxOpen).toBe(2);
  expect(run.io.open).toBe(0);
});

test("a pass attempts at most 16 removals and keeps its place", async () => {
  for (let n = 0; n < 20; n++) file(OBS, sid(n), OLD);
  const run = collector();
  await run.pass();
  expect(readdirSync(join(stateDir(), OBS)).length).toBe(4);
  await run.pass();
  expect(existsSync(join(stateDir(), OBS))).toBe(false);
  expect(run.io.reads).toBe(21);
});

test("a finished traversal starts again an hour later, not before", async () => {
  const run = collector();
  mkdirSync(stateDir(), { recursive: true });
  await run.pass();
  const late = file(OBS, FINAL, OLD);
  run.advance(HOUR - 1);
  await run.pass();
  expect(existsSync(late)).toBe(true);
  run.advance(1);
  await run.pass();
  expect(existsSync(late)).toBe(false);
});

test("a file refreshed between the first check and its removal is kept", async () => {
  const path = file(OBS, FINAL, OLD);
  let checks = 0;
  const run = collector({
    lstat: (target): BigIntStats => {
      if (target === path && ++checks === 2) age(path, 0);
      return lstatSync(target, { bigint: true });
    },
  });
  await run.pass();
  expect(existsSync(path)).toBe(true);
});

test("one pass runs at a time, and stop closes the handles for good", async () => {
  for (let n = 0; n < 100; n++) file(OBS, sid(n), HOUR);
  const run = collector();
  await Promise.all([run.pass(), run.pass()]);
  expect(run.io.reads).toBe(64);
  await run.stop();
  expect(run.io.open).toBe(0);
  await run.pass();
  expect(run.io.reads).toBe(64);
});

test("the default directory reader collects an orphan", async () => {
  const path = file(OBS, FINAL, OLD);
  const made = createOrphanCollector({ root, now: () => NOW, report: () => {} });
  await made.pass();
  await made.stop();
  expect(existsSync(path)).toBe(false);
});

const slotName = (observerId: string) => deskSessionFileName(startSlotToken(observerId));
const observer = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function peersFile(name: string, ageMs: number, dir = join(root, "peers")): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, "x");
  age(path, ageMs);
  return path;
}

function slotCollector(extra: Partial<Parameters<typeof createStartSlotCollector>[0]> = {}) {
  const io = countedDirs();
  const reports: string[] = [];
  let now: number = NOW;
  const made = createStartSlotCollector({
    peersDir: join(root, "peers"),
    now: () => now,
    report: (detail) => reports.push(detail),
    openDir: io.openDir,
    ...extra,
  });
  return { ...made, io, reports, advance: (ms: number) => (now += ms) };
}

/** The name the hook's own writer gives the file it renames into `name`. */
async function temporaryOf(name: string): Promise<string> {
  let written = "";
  await writeCacheAtomic(name, "x", {
    writeFile: async (path: unknown) => void (written = String(path)),
    rename: async () => {},
    unlink: async () => {},
    sleep: async () => {},
  } as unknown as Parameters<typeof writeCacheAtomic>[2]);
  return written;
}

test("only a session-start slot or its write temporary, older than a day, leaves the peers folder", async () => {
  const removed = [peersFile(slotName(OBS), OLD), peersFile(await temporaryOf(slotName(observer(2))), OLD)];
  const kept = [
    peersFile(slotName(OTHER), DAY),
    peersFile(slotName(LAST), HOUR),
    peersFile(await temporaryOf(slotName(observer(3))), HOUR),
    peersFile(deskSessionFileName("tile-1"), OLD),
    peersFile(deskSessionFileName(OBS), OLD),
    peersFile("peer-id-abc-def.txt", OLD),
    // An id of its own: a case-insensitive disk would give the other spelling the same file.
    peersFile(slotName("AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE"), OLD),
    peersFile(slotName("not-an-observer"), OLD),
    peersFile(await temporaryOf(deskSessionFileName("tile-1")), OLD),
    peersFile(await temporaryOf(deskSessionFileName(OBS)), OLD),
    peersFile(await temporaryOf("peer-id-abc-def.txt"), OLD),
    peersFile(`${slotName(OTHER)}.0123456789a.tmp`, OLD),
    peersFile(`${slotName(OTHER)}.0123456789abc.tmp`, OLD),
    peersFile(`${slotName(OTHER)}.ABCDEF012345.tmp`, OLD),
    peersFile(`${slotName(OTHER)}.0123456789ab.tmp.bak`, OLD),
    peersFile(`x${slotName(OTHER)}`, OLD),
  ];
  const folderSlot = join(root, "peers", slotName(observer(1)));
  mkdirSync(folderSlot);
  age(folderSlot, OLD);
  const run = slotCollector();
  await run.pass();
  await run.stop();
  expect(removed.filter((path) => existsSync(path))).toEqual([]);
  expect(kept.filter((path) => !existsSync(path))).toEqual([]);
  expect(existsSync(folderSlot)).toBe(true);
  expect(run.reports).toHaveLength(1);
});

test.each(["peers", "parent"])("a peers folder reached through a link at %s is left alone", async (level) => {
  const real = join(root, "real", "peers");
  const path = peersFile(slotName(OBS), OLD, real);
  const link = join(root, "link");
  symlinkSync(level === "peers" ? real : join(root, "real"), link, "junction");
  const run = slotCollector({ peersDir: level === "peers" ? link : join(link, "peers") });
  await run.pass();
  await run.stop();
  expect(existsSync(path)).toBe(true);
  expect(run.reports).toHaveLength(1);
});

test("an unusable peers folder is refused before the disk is touched, and an absent one is no problem", async () => {
  let lookups = 0;
  const unusable = slotCollector({
    peersDir: "relative/peers",
    lstat: (target): BigIntStats => {
      lookups++;
      return lstatSync(target, { bigint: true });
    },
  });
  await unusable.pass();
  expect([lookups, unusable.io.reads, unusable.reports.length]).toEqual([0, 0, 1]);
  const absent = slotCollector();
  await absent.pass();
  expect([absent.io.reads, absent.reports]).toEqual([0, []]);
});

test("each pass consumes at most 64 entries and attempts at most 16 removals, and the end is reached", async () => {
  // Sorted ahead of the slots, so a traversal restarted at every pass would never get past them.
  for (let n = 0; n < 100; n++) peersFile(`aaa-${String(n).padStart(3, "0")}.txt`, OLD);
  const slots = Array.from({ length: 40 }, (_, n) => peersFile(slotName(observer(n)), OLD));
  const run = slotCollector();
  const passes: number[][] = [];
  let reads = 0;
  let left = slots.length;
  for (let pass = 0; pass < 8; pass++) {
    await run.pass();
    const remaining = slots.filter((path) => existsSync(path)).length;
    passes.push([run.io.reads - reads, left - remaining]);
    reads = run.io.reads;
    left = remaining;
  }
  expect(passes.slice(0, 4)).toEqual([[64, 0], [52, 16], [16, 16], [8, 8]]);
  expect(passes.slice(4)).toEqual([[0, 0], [0, 0], [0, 0], [0, 0]]);
  expect([run.io.maxOpen, run.io.open]).toEqual([1, 0]);
});

test("a finished walk of the peers folder starts again an hour later, not before", async () => {
  peersFile(slotName(LAST), HOUR);
  const run = slotCollector();
  await run.pass();
  const late = peersFile(slotName(OBS), OLD);
  run.advance(HOUR - 1);
  await run.pass();
  expect(existsSync(late)).toBe(true);
  run.advance(1);
  await run.pass();
  expect(existsSync(late)).toBe(false);
});

test("stop closes the peers folder, between passes or under one, and later passes do nothing", async () => {
  for (let n = 0; n < 100; n++) peersFile(`aaa-${String(n).padStart(3, "0")}.txt`, OLD);
  const between = slotCollector();
  await between.pass();
  expect(between.io.open).toBe(1);
  await between.stop();
  await between.pass();
  expect([between.io.open, between.io.reads]).toEqual([0, 64]);

  const under = slotCollector();
  const running = under.pass();
  await under.stop();
  await running;
  expect(under.io.open).toBe(0);
  expect(under.io.reads).toBeLessThan(64);
});

test("the default directory reader collects a slot", async () => {
  const path = peersFile(slotName(OBS), OLD);
  const made = createStartSlotCollector({ peersDir: join(root, "peers"), now: () => NOW, report: () => {} });
  await made.pass();
  await made.stop();
  expect(existsSync(path)).toBe(false);
});
