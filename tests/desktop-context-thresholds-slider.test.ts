import { expect, mock, test } from "bun:test";

const shared = await import("../desktop/src/shared/context-thresholds.ts");
mock.module("@shared/context-thresholds", () => shared);

const { boundsOf, nearestBand, stepThreshold, valueAtRatio, formatThousands } = await import(
  "../desktop/src/renderer/src/context-thresholds-slider.ts"
);
const { CONTEXT_THRESHOLD_MAX, CONTEXT_THRESHOLD_MIN, CONTEXT_THRESHOLD_STEP } = shared;

const DEFAULTS = { warn: 400_000, high: 700_000, critical: 850_000 };

test("a handle pressed against its upper neighbour does not move toward it", () => {
  const touching = { warn: 690_000, high: 700_000, critical: 850_000 };
  expect(stepThreshold(touching, "warn", "ArrowUp"), "warn must stop one STEP under high").toBeNull();
  expect(stepThreshold(touching, "warn", "End"), "End on warn must stop one STEP under high").toBeNull();
  expect(boundsOf(touching, "warn")).toEqual({ min: CONTEXT_THRESHOLD_MIN, max: 690_000 });
});

test("a handle pressed against its lower neighbour does not move toward it", () => {
  const touching = { warn: 400_000, high: 840_000, critical: 850_000 };
  expect(stepThreshold(touching, "critical", "ArrowDown"), "critical must stop one STEP over high").toBeNull();
  expect(stepThreshold(touching, "critical", "PageDown")).toBeNull();
});

test("Home and End go to the bounds set by the neighbours, not to the global ones", () => {
  expect(stepThreshold(DEFAULTS, "critical", "Home")).toEqual({ ...DEFAULTS, critical: 710_000 });
  expect(stepThreshold(DEFAULTS, "high", "End")).toEqual({ ...DEFAULTS, high: 840_000 });
  expect(stepThreshold(DEFAULTS, "warn", "Home")).toEqual({ ...DEFAULTS, warn: CONTEXT_THRESHOLD_MIN });
  expect(stepThreshold(DEFAULTS, "critical", "End")).toEqual({ ...DEFAULTS, critical: CONTEXT_THRESHOLD_MAX });
});

test("an arrow moves one STEP and a page key ten, clamped by the neighbour", () => {
  expect(stepThreshold(DEFAULTS, "warn", "ArrowRight")).toEqual({ ...DEFAULTS, warn: 400_000 + CONTEXT_THRESHOLD_STEP });
  expect(stepThreshold(DEFAULTS, "warn", "ArrowLeft")).toEqual({ ...DEFAULTS, warn: 400_000 - CONTEXT_THRESHOLD_STEP });
  expect(stepThreshold(DEFAULTS, "warn", "PageUp")).toEqual({ ...DEFAULTS, warn: 500_000 });
  expect(stepThreshold({ ...DEFAULTS, high: 780_000 }, "high", "PageUp"), "PageUp on high is clamped under critical").toEqual({ ...DEFAULTS, high: 840_000 });
  expect(stepThreshold(DEFAULTS, "critical", "PageUp")).toEqual({ ...DEFAULTS, critical: 950_000 });
});

test("a stored value off the STEP grid steps onto the next grid line in the key's direction", () => {
  const off = { warn: 405_000, high: 700_000, critical: 850_000 };
  expect(stepThreshold(off, "warn", "ArrowUp")?.warn).toBe(410_000);
  expect(stepThreshold(off, "warn", "ArrowDown")?.warn).toBe(400_000);
});

test("an unknown key changes nothing", () => {
  expect(stepThreshold(DEFAULTS, "warn", "a")).toBeNull();
});

test("a track position maps left to MIN and right to MAX on the STEP grid", () => {
  expect(valueAtRatio(0)).toBe(CONTEXT_THRESHOLD_MIN);
  expect(valueAtRatio(1)).toBe(CONTEXT_THRESHOLD_MAX);
  expect(valueAtRatio(0.25), "a quarter of the track sits near the low end").toBe(290_000);
  expect(valueAtRatio(-3)).toBe(CONTEXT_THRESHOLD_MIN);
  expect(valueAtRatio(Number.NaN)).toBe(CONTEXT_THRESHOLD_MIN);
});

test("a click on the bare track picks the closest handle", () => {
  expect(nearestBand(DEFAULTS, 100_000)).toBe("warn");
  expect(nearestBand(DEFAULTS, 690_000)).toBe("high");
  expect(nearestBand(DEFAULTS, 990_000)).toBe("critical");
});

test("thousands keep one decimal only when the value needs it", () => {
  expect(formatThousands(400_000)).toBe("400");
  expect(formatThousands(405_500)).toBe("405.5");
});
