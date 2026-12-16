import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startThalposLifecycle } from "../desktop/src/main/thalpos-lifecycle";
import { reachedWithin } from "./_bounded-await";

const OBSERVER = "0f8fad5b-d9cb-469f-a165-70867728950e";
const DAY = 24 * 3_600_000;

let root = "";
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "thalpos-lifecycle-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function observation(ageMs: number): string {
  const folder = join(root, "thalpos", "state-v1", OBSERVER);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, "s1.json");
  writeFileSync(path, "x");
  const seconds = (Date.now() - ageMs) / 1000;
  utimesSync(path, seconds, seconds);
  return path;
}

type Deps = Parameters<typeof startThalposLifecycle>[0];

function start(extra: Partial<Deps> = {}) {
  const seen = { warnings: [] as string[], reports: [] as string[], remove: null as ((observerId: string) => void) | null };
  const made = startThalposLifecycle({
    env: { CLAUDE_CONFIG_DIR: root },
    sessions: {
      setObserverRemover: (remove) => {
        seen.remove = remove;
      },
    },
    periodMs: 10_000,
    report: (detail) => seen.reports.push(detail),
    warn: (message) => seen.warnings.push(message),
    schedule: () => () => {},
    ...extra,
  });
  return { ...made, seen };
}

test("an observer id inherited by the Deck is dropped from its environment", async () => {
  const env: Record<string, string | undefined> = { CLAUDE_CONFIG_DIR: root, THALPOS_OBSERVER_ID: OBSERVER };
  await start({ env }).stop();
  expect("THALPOS_OBSERVER_ID" in env).toBe(false);
});

test("the folder of an ended process is removed from the configuration folder the variables name", async () => {
  const made = start();
  const path = observation(0);
  made.seen.remove!(OBSERVER);
  expect([existsSync(path), made.seen.reports]).toEqual([false, []]);
  await made.stop();
});

test("orphans are collected as soon as the lifecycle starts, without waiting for a period", async () => {
  const path = observation(DAY + 1_000);
  const made = start();
  let waiting = true;
  try {
    await reachedWithin(
      (async () => {
        while (waiting && existsSync(path)) await new Promise((resolve) => setImmediate(resolve));
      })(),
      "the first pass"
    );
  } finally {
    waiting = false;
  }
  await made.stop();
});

test("one pass runs per period, and stop waits for the one in flight", async () => {
  const collector = { passes: 0, stops: 0, finish: () => {} };
  const timer = { tick: () => {}, periods: [] as number[], cancels: 0 };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const made = start({
    createCollector: () => ({
      pass: () => {
        collector.passes++;
        return new Promise<void>((resolve) => {
          collector.finish = resolve;
        });
      },
      stop: async () => {
        collector.stops++;
      },
    }),
    schedule: (tick, periodMs) => {
      timer.tick = tick;
      timer.periods.push(periodMs);
      return () => timer.cancels++;
    },
  });
  expect([collector.passes, timer.periods]).toEqual([1, [10_000]]);
  timer.tick();
  expect(collector.passes, "a period during a pass starts none").toBe(1);
  collector.finish();
  await settle();
  timer.tick();
  expect(collector.passes).toBe(2);

  let stopped = false;
  const done = made.stop().then(() => {
    stopped = true;
  });
  await settle();
  expect([timer.cancels, collector.stops, stopped]).toEqual([1, 1, false]);
  collector.finish();
  await reachedWithin(done, "the stop");
});

test("a removal asked for while quitting waits until the collector closed its folders and ended its pass", async () => {
  const held = { finishPass: () => {}, finishStop: () => {} };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const made = start({
    createCollector: () => ({
      pass: () => new Promise<void>((resolve) => (held.finishPass = resolve)),
      stop: () => new Promise<void>((resolve) => (held.finishStop = resolve)),
    }),
  });
  const path = observation(0);
  const done = made.stop();
  // What the service's own stop asks for, right after this one was called.
  made.seen.remove!(OBSERVER);
  await settle();
  expect(existsSync(path), "the collector has not stopped").toBe(true);
  held.finishStop();
  await settle();
  expect(existsSync(path), "the pass in flight still holds the folders").toBe(true);
  held.finishPass();
  await reachedWithin(done, "the stop");
  expect(existsSync(path)).toBe(false);
});

test("an unusable configuration folder turns cleanup and collection off, with a trace", async () => {
  const made = start({ env: { CLAUDE_CONFIG_DIR: "relative" } });
  expect([made.seen.warnings.length, made.seen.remove]).toEqual([1, null]);
  await made.stop();
});

test("index hands the stop to the quit sequencer, ahead of the service's own stop", () => {
  const source = readFileSync(join(import.meta.dir, "..", "desktop", "src", "main", "index.ts"), "utf8");
  expect(source).toMatch(
    /^ {4}\{ label: 'thalpos', timeoutMs: 2_000, run: \(\) => thalpos\.stop\(\) \},\r?\n {4}\{ label: 'service', run: \(\) => service\.stop\(\) \},\r?$/m
  );
});
