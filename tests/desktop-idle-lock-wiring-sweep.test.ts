// PRESENCE: watchIdleLocks calls ownsIdleLock with the four group-aware
// arguments, in that order. ABSENCE: no bare peerId===locked_by comparison
// exists anywhere under desktop/src/main, swept file-by-file.
// Scoped to desktop/src/main only; renderer's locked_by readers are pure
// display and are out of scope.
// A textual sweep, not data-flow: aliasing either side into a local variable
// before the comparison escapes detection by design.
// Does not strip comments or strings before matching, so a comment quoting this
// exact pattern can false-positive -- accepted as fail-closed.

import { test, expect } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { extractBracedBody } from "./_braced-body";

const MAIN_DIR = join(import.meta.dir, "..", "desktop", "src", "main");
const INDEX_PATH = join(MAIN_DIR, "index.ts");

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

/**
 * PRESENCE: watchIdleLocks (an arrow function assigned to a const, not a
 * `function` declaration -- role-domain-sweep.test.ts's brace-finding trick
 * doesn't apply verbatim since there is no return-type union to dodge here,
 * just `=> {` on the same line) calls ownsIdleLock with the real, group-aware
 * arguments in order.
 */
export function findWatchIdleLocksWiringFailures(src: string): string[] {
  const declMatch = /const\s+watchIdleLocks\s*=\s*async\s*\([^)]*\)\s*:\s*Promise<void>\s*=>\s*\{/.exec(
    src
  );
  if (!declMatch) {
    return [
      "const watchIdleLocks = async (): Promise<void> => { ... } not found in index.ts -- has it been renamed or reshaped?"
    ];
  }
  const openIdx = declMatch.index + declMatch[0].length - 1;
  const body = extractBracedBody(src, openIdx);
  const callRe =
    /ownsIdleLock\(\s*item\.locked_by\s*,\s*item\.locked_group\s*,\s*[\w.]+\s*,\s*activeScope\.groupId\s*\)/;
  if (!callRe.test(body)) {
    return [
      "watchIdleLocks's body does not call ownsIdleLock(item.locked_by, item.locked_group, <candidate>, activeScope.groupId) in that argument order"
    ];
  }
  return [];
}

/**
 * ABSENCE: a TEXTUALLY ADJACENT bare equality between a member expression
 * ending in `.peerId` and one ending in `.locked_by` (either order,
 * `==`/`===`/`!=`/`!==`) -- the exact shape of the pre-fix defect. Matches
 * the WHOLE FILE's text, not a hand-picked function, so a bug reintroduced
 * anywhere in the file (not just back at the original line) is still
 * caught. Does NOT catch a form that aliases either side through a local
 * variable first, or any non-equality check -- see the file header's
 * "HONEST SCOPE LIMIT #2" for the measured list and why this stays a
 * textual sweep rather than growing into a data-flow one.
 */
export function findBarePeerIdLockedByComparisons(src: string): string[] {
  const re =
    /(?:\w+\.)?peerId\s*(===|==|!==|!=)\s*(?:\w+\.)?locked_by|(?:\w+\.)?locked_by\s*(===|==|!==|!=)\s*(?:\w+\.)?peerId/g;
  const failures: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    failures.push(`bare comparison "${m[0]}" at offset ${m.index}`);
  }
  return failures;
}

test("PRESENCE: watchIdleLocks wires ownsIdleLock with the group-aware arguments in order", () => {
  const src = readFileSync(INDEX_PATH, "utf-8");
  expect(findWatchIdleLocksWiringFailures(src)).toEqual([]);
});

test("watchIdleLocks releases through idleSweepRequest and traces its failure", () => {
  const src = readFileSync(INDEX_PATH, "utf-8");
  const declMatch = /const\s+watchIdleLocks\s*=\s*async\s*\([^)]*\)\s*:\s*Promise<void>\s*=>\s*\{/.exec(src);
  expect(declMatch).not.toBeNull();
  const body = extractBracedBody(src, declMatch!.index + declMatch![0].length - 1);
  expect(["release payload comes from idleSweepRequest(item)", /upsertRoadmap\([^)]*idleSweepRequest\(item\)\)/.test(body)]).toEqual([
    "release payload comes from idleSweepRequest(item)",
    true,
  ]);
  expect(["the watcher never builds the operator stop request", /operatorStopRequest/.test(body)]).toEqual([
    "the watcher never builds the operator stop request",
    false,
  ]);
  expect(["no hand-written status:'planned' release", /status:\s*'planned'/.test(body)]).toEqual([
    "no hand-written status:'planned' release",
    false,
  ]);
  expect(["the catch traces through reportError", /catch\s*\(\s*\w+\s*\)\s*\{\s*reportError\(/.test(body)]).toEqual([
    "the catch traces through reportError",
    true,
  ]);
});

function bodyOf(src: string, declaration: RegExp): string {
  const declMatch = declaration.exec(src);
  expect(["declaration found: " + declaration.source, declMatch !== null]).toEqual(["declaration found: " + declaration.source, true]);
  return extractBracedBody(src, declMatch!.index + declMatch![0].length - 1);
}

test("the status-write sites of index.ts call their orchestration and guarded write, never a bare upsertRoadmap", () => {
  const src = readFileSync(INDEX_PATH, "utf-8");
  const dispatcher = /const\s+dispatcher\s*=\s*createDispatcher\(\{/;
  const sites: [string, RegExp, RegExp[]][] = [
    ["dispatcher", dispatcher, [/markDone:\s*async\s*\(item\)\s*=>\s*\(\(await markDirectiveDone\(item,\s*io\)\)\.written\s*\?\s*undefined\s*:\s*'skipped'\)/, /upsert:\s*async\s*\(item\)\s*=>\s*\(\(await unqueueDispatched\(item,\s*io\)\)\.written\s*\?\s*undefined\s*:\s*'skipped'\)/, /warn:\s*warnDispatch\b/, /^ {2}track: \(lotId, members\) => dispatchWatcher\.track\(lotId, members\),\r?$/m, /^ {6}state: \(lotId\) => fetchLotExecutionState\(endpoint, key, lotId\),\r?$/m, /^ {6}lotName: \(lotId\) => readLotName\(endpoint, key, lotId\),\r?$/m, /^ {2}traceError: \(message, error\) => logWarn\('dispatch', message, error\)\r?$/m]],
    ["assignRoadmapItem", /const\s+assignRoadmapItem\s*=\s*createAssigner\(\{/, [/write:\s*\(item\)\s*=>\s*assignInProgress\(item,\s*guardedWriteIo\(endpoint,\s*key\)\)/, /^ {6}state: \(lotId\) => fetchLotExecutionState\(endpoint, key, lotId\),\r?$/m, /^ {6}lotName: \(lotId\) => readLotName\(endpoint, key, lotId\)\r?$/m, /warn:\s*warnDispatch\b/, /^ {2}traceError: \(message, error\) => logWarn\('dispatch', message, error\),\r?$/m]],
    ["stopRoadmapItem", /const\s+stopRoadmapItem\s*=\s*async\s*\([^)]*\)\s*:\s*Promise<StopResult>\s*=>\s*\{/, [/runStop\(id,/, /write:\s*\(item\)\s*=>\s*requestOperatorStop\(item,\s*guardedWriteIo\(endpoint\(\),\s*key\(\)\)\),/]],
    ["warnDispatch", /const\s+warnDispatch\s*=\s*\(line:\s*string\)\s*:\s*void\s*=>\s*\{/, [/logWarn\('dispatch',\s*line\)/, /journal\.add\('dispatch',/]],
  ];
  for (const [site, declaration, calls] of sites) {
    const body = bodyOf(src, declaration);
    for (const call of calls) {
      expect([site + " calls " + call.source, call.test(body)]).toEqual([site + " calls " + call.source, true]);
    }
    expect([site + " has no bare upsertRoadmap", /upsertRoadmap\(/.test(body)]).toEqual([site + " has no bare upsertRoadmap", false]);
  }
});

// index.ts imports electron, so what it lends the watcher (its config, journal and sinks) cannot be executed.
test("index.ts hands the watcher its broker endpoint, project, window, automatic dispatch and its traces", () => {
  const src = readFileSync(INDEX_PATH, "utf-8").replace(/\r\n/g, "\n");
  const body = bodyOf(src, /const dispatchWatcher = createDispatchWatcher\(\n {2}deckWatcherDeps\(\{/);
  expect(body.split("\n").map((l) => l.trim()).filter(Boolean)).toEqual([
    "endpoint: () => resolveBrokerEndpoint(),",
    "projectKey: () => computeDeckProjectKey(config.projectDir),",
    "window: currentWindow,",
    "dispatch: (lotId) => dispatchNext(lotId),",
    "journal,",
    "warn: warnDispatch,",
    "reportError,",
    "traceError: logWarn"
  ]);
  expect(src.match(/^const dispatchNext = .*$/gm)).toEqual([
    "const dispatchNext = (lotId?: string): Promise<DispatchResult> => dispatcher.dispatch(false, lotId)"
  ]);
  expect(bodyOf(src, /const currentWindow = windowSigner\(\{/).split("\n").map((l) => l.trim()).filter(Boolean)).toEqual([
    "run: () => approvals.inboxRun(),",
    "groupId: () => activeScope.groupId,",
    "sign: (payload, gate) => approvals.signAsRun(payload, gate)"
  ]);
});

test("index.ts builds the atomic port from the live scope and the window's published run", () => {
  const src = readFileSync(INDEX_PATH, "utf-8").replace(/\r\n/g, "\n");
  const body = bodyOf(src, /const resolveAtomicPort = async \(endpoint: BrokerEndpoint, key: string\): Promise<AtomicPort \| null> => \{/);
  expect(body.split("\n").map((l) => l.trim()).filter(Boolean)).toEqual([
    "const capability = await fetchAtomicDispatchCapability(endpoint)",
    "if (!capability) return null",
    "return brokerAtomicPort({",
    "endpoint,",
    "capability,",
    "projectKey: key,",
    "groupId: activeScope.groupId,",
    "groupSecretHash: computeGroupSecretHash(activeScope.secret),",
    "run: approvals.inboxRun()",
    "})"
  ]);
});

test("index.ts lends the lot gestures the live scope, the window's run, its lead and the operator's own dispatch", () => {
  const src = readFileSync(INDEX_PATH, "utf-8").replace(/\r\n/g, "\n");
  const body = bodyOf(src, /lotGestures: createLotGestures\(\{/);
  expect(body.split("\n").map((l) => l.trim()).filter(Boolean)).toEqual([
    "open: () => ({",
    "endpoint: resolveBrokerEndpoint(),",
    "projectKey: computeDeckProjectKey(config.projectDir),",
    "groupId: activeScope.groupId,",
    "groupSecretHash: computeGroupSecretHash(activeScope.secret),",
    "run: approvals.inboxRun()",
    "}),",
    "lead: () => resolveLeadTarget()?.peerId ?? null,",
    "dispatch: (lotId) => dispatcher.dispatch(true, lotId),",
    "resumed: (lotId) => void dispatchWatcher.holds(lotId),",
    "trace: (message, error) => logWarn('roadmap', message, error),",
    "reportError: (message) => reportError('roadmap', message)"
  ]);
  const ipc = readFileSync(join(MAIN_DIR, "ipc.ts"), "utf-8");
  expect(ipc.match(/^ {2}registerLotChannels\(regHandle, lotGestures\)\r?$/gm)).toHaveLength(1);
  expect(ipc.match(/^ {2}registerAssignChannel\(regHandle, isLocalIpcEvent, assignRoadmapItem\)\r?$/gm)).toHaveLength(1);
});

test("index.ts reads the barrier at startup without waiting for it, then on the watch interval", () => {
  const src = readFileSync(INDEX_PATH, "utf-8").replace(/\r\n/g, "\n");
  expect(src.match(/^.*dispatchWatcher\.tick\(.*$/gm)?.map((l) => l.trim())).toEqual([
    "void dispatchWatcher.tick()",
    "dispatchTimer = setInterval(() => void dispatchWatcher.tick(), DISPATCH_WATCH_MS)"
  ]);
});

test("stopRoadmapItem writes through requestOperatorStop and never carries the sweep marker", () => {
  const src = readFileSync(INDEX_PATH, "utf-8");
  const declMatch = /const\s+stopRoadmapItem\s*=\s*async\s*\([^)]*\)\s*:\s*Promise<StopResult>\s*=>\s*\{/.exec(src);
  expect(declMatch).not.toBeNull();
  const body = extractBracedBody(src, declMatch!.index + declMatch![0].length - 1);
  expect(["the stop write is requestOperatorStop(item, ...)", /requestOperatorStop\(item,/.test(body)]).toEqual([
    "the stop write is requestOperatorStop(item, ...)",
    true,
  ]);
  expect(["the stop never names the sweep builder or marker", /idleSweepRequest|change_origin|idle_lock_sweep/.test(body)]).toEqual([
    "the stop never names the sweep builder or marker",
    false,
  ]);
});

test("ABSENCE: no TEXTUALLY ADJACENT bare peerId<->locked_by equality survives anywhere under desktop/src/main", () => {
  const files = listTsFiles(MAIN_DIR);
  // Anti-vacuity floor: 86 .ts files measured under desktop/src/main at the
  // time this was written (`find desktop/src/main -name '*.ts' | wc -l`).
  // Review round 2 (point 2): the original floor of 10 left 87% of the real
  // domain free to silently disappear (a bad glob, a moved directory) without
  // reddening. 60 leaves real headroom for the directory to keep growing
  // while still catching any large, silent loss of the domain.
  expect(files.length).toBeGreaterThan(60);

  const failures: string[] = [];
  for (const file of files) {
    const src = readFileSync(file, "utf-8");
    for (const f of findBarePeerIdLockedByComparisons(src)) {
      failures.push(`${file}: ${f}`);
    }
  }
  expect(failures).toEqual([]);
});

// ---------------------------------------------------------------------------
// Detector self-check (review round 2, point 1, BLOQUANT): the ABSENCE test
// above proves the guard holds on TODAY's source. It proves nothing about
// whether the detector itself is capable of catching a regression --
// measured by the reviewer: `findBarePeerIdLockedByComparisons` hollowed out
// to `return [];` still leaves the suite at 2 pass / 0 fail. CLAUDE.md's own
// question, applied to the detector rather than the code it guards: "is that
// probe in the diff?" A negative control (the real, correct call must NOT
// trip the detector) counts as much as the positives: a detector that always
// returns a non-empty array would pass the two positive assertions alone.
// ---------------------------------------------------------------------------

test("detector self-check: findBarePeerIdLockedByComparisons is sensitive to both orders and silent on the real call", () => {
  expect(findBarePeerIdLockedByComparisons("s.peerId === item.locked_by")).toHaveLength(1);
  expect(findBarePeerIdLockedByComparisons("item.locked_by === s.peerId")).toHaveLength(1);
  // Negative control: the actual, correct call site must not trip this.
  expect(
    findBarePeerIdLockedByComparisons(
      "ownsIdleLock(item.locked_by, item.locked_group, s.peerId, activeScope.groupId)"
    )
  ).toEqual([]);
});
