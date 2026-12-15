// The viewer's font fit against a stand-in terminal whose host cells scale with
// the font, as xterm's measured cells do: about 0.55 x the size wide, 1.17 x tall.
import { expect, test } from "bun:test";
import {
  WHOLE_GRID_MIN_FONT_SIZE,
  fitWholeGrid,
  shrinkToGrid,
} from "../desktop/src/renderer/src/terminal-grid-fit.ts";
import { isWholeGrid, onWholeGridChange, setWholeGrid } from "../desktop/src/renderer/src/terminal-registry.ts";

const HOST = { width: 370, height: 600 };

function standIn(cols: number, rows: number, cellWidth = (size: number): number => 0.55 * size) {
  const term = { cols, rows, options: { fontSize: 13 } };
  const at = (size: number) => ({
    cols: Math.floor(HOST.width / cellWidth(size)),
    rows: Math.floor(HOST.height / (1.17 * size)),
  });
  const fit = { proposeDimensions: () => at(term.options.fontSize) };
  const holds = (size: number): boolean => at(size).cols >= cols && at(size).rows >= rows;
  return { term, fit, holds, size: () => term.options.fontSize };
}

type StandIn = ReturnType<typeof standIn>;
const whole = (s: StandIn, wanted = 13): number => {
  fitWholeGrid(s.term as never, s.fit as never, wanted);
  return s.size();
};

test("the viewer floor stays at 6 px for a grid too wide to hold", () => {
  const s = standIn(200, 50);
  shrinkToGrid(s.term as never, s.fit as never, 13);
  expect(s.size()).toBe(6);
  expect(s.holds(6), "the 200-column grid is still clipped at the floor").toBe(false);
});

test("whole-grid mode picks the largest quarter-pixel size holding every column", () => {
  const s = standIn(200, 50);
  const size = whole(s);
  expect(size).toBe(3.25);
  expect(s.holds(size), "the chosen size clips the grid").toBe(true);
  expect(s.holds(size + 0.25), "a quarter pixel more would still hold the grid").toBe(false);
});

test("whole-grid mode climbs back up when the host proportions underestimate the size", () => {
  // A cell narrower than proportional at small sizes: at 13 px the host holds
  // 50 of 200 columns, which predicts 3.25 px, while 3.75 px still holds them.
  const s = standIn(200, 10, (size) => 0.6 * size - 0.5);
  const predicted = Math.floor((13 * (Math.floor(HOST.width / 7.3) / 200)) / 0.25) * 0.25;
  expect(predicted, "the stand-in no longer underestimates").toBe(3.25);
  const size = whole(s);
  expect(size).toBe(3.75);
  expect(s.holds(size)).toBe(true);
  expect(s.holds(size + 0.25)).toBe(false);
});

test("whole-grid mode also holds every row of a tall grid", () => {
  const s = standIn(80, 200);
  const size = whole(s);
  expect(size).toBe(2.5);
  expect(s.holds(size)).toBe(true);
  expect(s.holds(size + 0.25)).toBe(false);
});

test("whole-grid mode keeps the wanted size for a grid that already fits", () => {
  expect(whole(standIn(40, 20))).toBe(13);
});

test("whole-grid mode stops at its absolute floor, even if the grid stays clipped", () => {
  const s = standIn(1000, 50);
  expect(whole(s)).toBe(WHOLE_GRID_MIN_FONT_SIZE);
  expect(WHOLE_GRID_MIN_FONT_SIZE).toBe(2);
});

test("the whole-grid registry notifies only the session's subscribers, and only on a change", () => {
  const seen: string[] = [];
  const offA = onWholeGridChange("grid-a", () => seen.push(`a:${isWholeGrid("grid-a")}`));
  const offB = onWholeGridChange("grid-b", () => seen.push(`b:${isWholeGrid("grid-b")}`));
  try {
    setWholeGrid("grid-a", true);
    setWholeGrid("grid-a", true);
    setWholeGrid("grid-a", false);
    expect(seen).toEqual(["a:true", "a:false"]);
    offA();
    setWholeGrid("grid-a", true);
    expect(seen, "an unsubscribed tile was still notified").toEqual(["a:true", "a:false"]);
    expect(isWholeGrid("grid-a")).toBe(true);
  } finally {
    offA();
    offB();
    setWholeGrid("grid-a", false);
  }
});
