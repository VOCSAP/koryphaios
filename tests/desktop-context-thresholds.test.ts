import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CONTEXT_THRESHOLD_MAX,
  CONTEXT_THRESHOLD_MIN,
  CONTEXT_THRESHOLD_STEP,
  DEFAULT_CONTEXT_THRESHOLDS,
  bandOf,
  contextThresholdsFromStored,
  effectiveThresholds,
  parseContextThresholds,
  sanitizeContextThresholds,
} from "../desktop/src/shared/context-thresholds.ts";
import { extractBracedBody } from "./_braced-body.ts";

const set = (warn: unknown, high: unknown, critical: unknown) => ({ warn, high, critical });

test("the default thresholds are themselves a valid setting a slider can hold", () => {
  expect(parseContextThresholds(DEFAULT_CONTEXT_THRESHOLDS)).toEqual({ ...DEFAULT_CONTEXT_THRESHOLDS });
  for (const value of Object.values(DEFAULT_CONTEXT_THRESHOLDS)) {
    expect((value - CONTEXT_THRESHOLD_MIN) % CONTEXT_THRESHOLD_STEP, `${value} is on a step`).toBe(0);
  }
});

test("a rising setting within the bounds is kept, other keys left behind", () => {
  expect(parseContextThresholds({ ...set(100_000, 200_000, 300_000), extra: 1 })).toStrictEqual(set(100_000, 200_000, 300_000) as never);
  const edges = set(CONTEXT_THRESHOLD_MIN, CONTEXT_THRESHOLD_MIN + 1, CONTEXT_THRESHOLD_MAX);
  expect(parseContextThresholds(edges), "both bounds, off a step").toEqual(edges as never);
});

test.each<[string, unknown]>([
  ["nothing", null],
  ["a number", 400_000],
  ["a list", [400_000, 700_000, 850_000]],
  ["a missing key", { warn: 400_000, high: 700_000 }],
  ["NaN", set(Number.NaN, 700_000, 850_000)],
  ["a textual value", set("400000", 700_000, 850_000)],
  ["a fraction", set(400_000.5, 700_000, 850_000)],
  ["a value under the floor", set(CONTEXT_THRESHOLD_MIN - 1, 700_000, 850_000)],
  ["a value over the ceiling", set(400_000, 700_000, CONTEXT_THRESHOLD_MAX + 1)],
  ["a warning equal to the high threshold", set(700_000, 700_000, 850_000)],
  ["a high threshold equal to the critical one", set(400_000, 850_000, 850_000)],
  ["a reversed order", set(850_000, 700_000, 400_000)],
])("a setting holding %s loads as the whole default", (_name, value) => {
  expect(parseContextThresholds(value)).toBeNull();
  expect(sanitizeContextThresholds(value)).toEqual({ ...DEFAULT_CONTEXT_THRESHOLDS });
});

test("the default handed out is a copy no caller can alter", () => {
  const handed = sanitizeContextThresholds(undefined);
  handed.warn = 1;
  expect(sanitizeContextThresholds(undefined).warn).toBe(DEFAULT_CONTEXT_THRESHOLDS.warn);
});

test.each<[number | null, ReturnType<typeof set>]>([
  [null, set(400_000, 700_000, 850_000)],
  [1_000_000, set(400_000, 700_000, 850_000)],
  [872_000, set(348_800, 610_400, 741_200)],
  [200_000, set(80_000, 140_000, 170_000)],
])("a window of %p caps each threshold at its share of it", (window, expected) => {
  expect(effectiveThresholds({ ...DEFAULT_CONTEXT_THRESHOLDS }, window)).toEqual(expected as never);
});

test.each([0, -200_000, 200_000.5, Number.NaN, 2, 5])("a window of %p, unusable or too small to keep the thresholds apart, leaves the setting", (window) => {
  expect(effectiveThresholds({ ...DEFAULT_CONTEXT_THRESHOLDS }, window)).toEqual({ ...DEFAULT_CONTEXT_THRESHOLDS });
});

test("a threshold under its share of the window stands", () => {
  const low = { warn: 60_000, high: 100_000, critical: 150_000 };
  expect(effectiveThresholds(low, 1_000_000)).toEqual(low);
});

test.each<[number | null, string | null]>([
  [null, null],
  [399_999, null],
  [400_000, "warn"],
  [699_999, "warn"],
  [700_000, "high"],
  [849_999, "high"],
  [850_000, "critical"],
  [999_999, "critical"],
])("a context of %p tokens has reached %p, equality included", (tokens, band) => {
  expect(bandOf(tokens, { ...DEFAULT_CONTEXT_THRESHOLDS })).toBe(band as never);
});

test.each<[string, Record<string, unknown>, ReturnType<typeof set>, number]>([
  ["without the key", {}, set(400_000, 700_000, 850_000), 0],
  ["holding part of it", { contextAlertThresholds: { warn: 300_000 } }, set(400_000, 700_000, 850_000), 1],
  ["holding a corrupt one", { contextAlertThresholds: "400000" }, set(400_000, 700_000, 850_000), 1],
  ["holding a valid one", { contextAlertThresholds: set(100_000, 200_000, 300_000) }, set(100_000, 200_000, 300_000), 0],
])("a stored config %s loads the thresholds it can use, reporting one it cannot", (_name, raw, expected, reports) => {
  const reported: Error[] = [];
  expect(contextThresholdsFromStored(raw, (error) => reported.push(error))).toEqual(expected as never);
  expect(reported).toHaveLength(reports);
});

test("loadConfig calls the stored thresholds helper", () => {
  const src = readFileSync(join(import.meta.dir, "..", "desktop", "src", "main", "store.ts"), "utf8");
  const anchor = src.indexOf("export function loadConfig(");
  expect(anchor, "loadConfig not found in store.ts").toBeGreaterThan(-1);
  const body = extractBracedBody(src, src.indexOf("{", anchor));
  expect(body).toContain("cfg.contextAlertThresholds = contextThresholdsFromStored(raw,");
});
